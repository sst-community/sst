package golang

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"

	"github.com/sst/sst/v3/internal/fs"
	"github.com/sst/sst/v3/pkg/flag"
	"github.com/sst/sst/v3/pkg/process"
	"github.com/sst/sst/v3/pkg/runtime"
	"golang.org/x/mod/modfile"
	"golang.org/x/sync/semaphore"
)

type Runtime struct {
	concurrency *semaphore.Weighted
	limit       int64
	first       sync.Once
	// each function's folder, which ShouldRebuild reads while a build runs
	dirMut      sync.Mutex
	directories map[string]string
}

func New() *Runtime {
	weight := int64(4)
	if flag.SST_BUILD_CONCURRENCY_FUNCTION != "" {
		weight, _ = strconv.ParseInt(flag.SST_BUILD_CONCURRENCY_FUNCTION, 10, 64)
	} else if flag.SST_BUILD_CONCURRENCY != "" {
		weight, _ = strconv.ParseInt(flag.SST_BUILD_CONCURRENCY, 10, 64)
	}
	// with none, a build would wait forever
	weight = max(weight, 1)
	return &Runtime{
		concurrency: semaphore.NewWeighted(weight),
		limit:       weight,
		directories: map[string]string{},
	}
}

func (r *Runtime) Match(runtime string) bool {
	return runtime == "go"
}

type Properties struct {
	Architecture string `json:"architecture"`
}

// namesPackage reports whether src, a path from the go.mod's folder, is also the
// import path of a package of the module, which is the documented handler.
func namesPackage(gomod string, src string) bool {
	data, err := os.ReadFile(gomod)
	if err != nil {
		return false
	}
	dir, ok := strings.CutPrefix(filepath.ToSlash(src)+"/", modfile.ModulePath(data)+"/")
	if !ok {
		return false
	}
	files, _ := filepath.Glob(filepath.Join(filepath.Dir(gomod), dir, "*.go"))
	return len(files) > 0
}

func (r *Runtime) Build(ctx context.Context, input *runtime.BuildInput) (*runtime.BuildOutput, error) {
	// Builds that start together on an empty cache each compile the packages
	// they share, so the first one takes every slot and fills it for the rest.
	slots := int64(0)
	r.first.Do(func() {
		// nothing else has a slot yet
		if r.concurrency.TryAcquire(r.limit) {
			slots = r.limit
		}
	})
	if slots == 0 {
		slots = 1
		if err := r.concurrency.Acquire(ctx, slots); err != nil {
			return nil, err
		}
	}
	defer r.concurrency.Release(slots)
	var properties Properties
	json.Unmarshal(input.Properties, &properties)

	gomod, err := fs.FindUp(input.Handler, "go.mod")
	if err != nil {
		return nil, err
	}
	// root of go project
	root := filepath.Dir(gomod)
	src, _ := filepath.Rel(root, input.Handler)
	// `go build` takes a path that doesn't start with a dot for a package. A
	// handler that isn't on disk is one, such as the module's name.
	if fs.Exists(input.Handler) && !namesPackage(gomod, src) {
		src = "." + string(filepath.Separator) + src
	}
	out := filepath.Join(input.Out(), "bootstrap")
	args := []string{"build"}
	env := os.Environ()
	if !input.Dev {
		// no Go build ID in the binary, as it hashes every source file that fed
		// the build, or a change to code the linker drops changes it
		args = append(args, "-ldflags", "-s -w -buildid=")
		// no revision or commit time in the binary, or every commit changes it
		args = append(args, "-buildvcs=false")
		// no paths of the source files in the binary, or another folder changes it
		args = append(args, "-trimpath")
		env = append(env, "CGO_ENABLED=0")
		env = append(env, "GOOS=linux")
		env = append(env, "GOARCH=amd64")
		if properties.Architecture == "arm64" {
			env = append(env, "GOARCH=arm64")
		}
	}
	args = append(args, "-o", out, src)
	cmd := process.Command("go", args...)
	cmd.Dir = root
	cmd.Env = env
	slog.Info("running go build", "cmd", cmd.Args)
	output, err := cmd.CombinedOutput()
	if err != nil {
		return &runtime.BuildOutput{
			Errors: []string{string(output)},
		}, nil
	}
	r.dirMut.Lock()
	r.directories[input.FunctionID], _ = filepath.Abs(root)
	r.dirMut.Unlock()
	return &runtime.BuildOutput{
		Handler:    "bootstrap",
		Sourcemaps: []string{},
		Errors:     []string{},
		Out:        root,
	}, nil
}

func (r *Runtime) Run(ctx context.Context, input *runtime.RunInput) (runtime.Worker, error) {
	cmd := process.Command(
		filepath.Join(input.Build.Out, input.Build.Handler),
	)
	slog.Info("running go run", "workerID", input.WorkerID)
	cmd.Env = input.Env
	cmd.Env = append(cmd.Env, "AWS_LAMBDA_RUNTIME_API="+input.Server)
	cmd.Dir = input.Build.Out
	worker, err := process.StartWorker(cmd)
	if err != nil {
		return nil, err
	}
	return worker, nil
}

func (r *Runtime) ValidateHandler(input *runtime.BuildInput) error {
	// A custom bundle is a prebuilt artifact directory. The go handler is a
	// module path that Build resolves directly (never relative to the bundle),
	// so there is nothing bundle-relative to validate here.
	if input.Bundle != "" {
		return nil
	}
	// Mirror Build's handler resolution exactly: it finds go.mod above the
	// handler and does not require the handler itself to be a directory, so a
	// module-name or single-file handler that Build accepts isn't rejected here.
	_, err := fs.FindUp(input.Handler, "go.mod")
	if err != nil {
		return fmt.Errorf("handler not found: could not find go.mod for handler %v", input.Handler)
	}
	return nil
}

func (r *Runtime) ShouldRebuild(functionID string, file string) bool {
	if !strings.HasSuffix(file, ".go") {
		return false
	}
	r.dirMut.Lock()
	match, ok := r.directories[functionID]
	r.dirMut.Unlock()
	if !ok {
		return false
	}
	slog.Info("checking if file needs to be rebuilt", "file", file, "match", match)
	rel, err := filepath.Rel(match, file)
	if err != nil {
		return false
	}
	return !strings.HasPrefix(rel, "..")
}
