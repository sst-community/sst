package node

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"

	esbuild "github.com/evanw/esbuild/pkg/api"
	"github.com/sst/sst/v3/pkg/flag"
	"github.com/sst/sst/v3/pkg/process"
	"github.com/sst/sst/v3/pkg/project/path"
	"github.com/sst/sst/v3/pkg/runtime"
	"golang.org/x/sync/semaphore"
)

var LoaderMap = map[string]esbuild.Loader{
	"js":      esbuild.LoaderJS,
	"jsx":     esbuild.LoaderJSX,
	"ts":      esbuild.LoaderTS,
	"tsx":     esbuild.LoaderTSX,
	"css":     esbuild.LoaderCSS,
	"json":    esbuild.LoaderJSON,
	"text":    esbuild.LoaderText,
	"base64":  esbuild.LoaderBase64,
	"file":    esbuild.LoaderFile,
	"dataurl": esbuild.LoaderDataURL,
	"binary":  esbuild.LoaderBinary,
}

var LoaderToString = []string{
	"none",
	"base64",
	"binary",
	"copy",
	"css",
	"dataurl",
	"default",
	"empty",
	"file",
	"global-css",
	"js",
	"json",
	"json",
	"jsx",
	"local-css",
	"text",
	"ts",
	"ts",
	"tsx",
}

// DefaultContextCap is the default number of esbuild build contexts kept
// alive in dev mode. Each context caches the parsed dependency graph of one
// function, which can retain hundreds of MB for large graphs, so keeping one
// per function grows memory without bound as functions are built.
const DefaultContextCap = 4

type buildContextEntry struct {
	context esbuild.BuildContext
	// what the context's options were made from; a build from anything else,
	// as after the function's config changed, needs a context of its own
	key      string
	lastUsed int64
	building int
}

type Runtime struct {
	version      string
	concurrency  *semaphore.Weighted
	contextCap   int
	contextsLock sync.Mutex
	contexts     map[string]*buildContextEntry
	contextClock int64
	inputs       map[string]map[string]bool
}

func New(version string) *Runtime {
	weight := int64(4)
	if flag.SST_BUILD_CONCURRENCY_FUNCTION != "" {
		weight, _ = strconv.ParseInt(flag.SST_BUILD_CONCURRENCY_FUNCTION, 10, 64)
	} else if flag.SST_BUILD_CONCURRENCY != "" {
		weight, _ = strconv.ParseInt(flag.SST_BUILD_CONCURRENCY, 10, 64)
	}

	contextCap := DefaultContextCap
	if flag.SST_BUILD_CONTEXT_CACHE != "" {
		if parsed, err := strconv.Atoi(flag.SST_BUILD_CONTEXT_CACHE); err == nil && parsed >= 0 {
			contextCap = parsed
		} else {
			slog.Warn("ignoring SST_BUILD_CONTEXT_CACHE, it has to be a number of 0 or more", "value", flag.SST_BUILD_CONTEXT_CACHE, "using", contextCap)
		}
	}

	slog.Debug("esbuild build context cache", "cap", contextCap)

	return &Runtime{
		version:     version,
		concurrency: semaphore.NewWeighted(weight),
		contextCap:  contextCap,
		contexts:    map[string]*buildContextEntry{},
		inputs:      map[string]map[string]bool{},
	}
}

// acquireContext returns the cached build context for a function, creating
// one if needed, and what to call once the build is done. The entry is pinned
// until then so it cannot be evicted mid-build. A context made from another
// key, as before the function's config changed, is replaced.
func (r *Runtime) acquireContext(functionID string, key string, options esbuild.BuildOptions) (esbuild.BuildContext, func(), error) {
	release := func() { r.releaseContext(functionID) }
	var stale esbuild.BuildContext
	r.contextsLock.Lock()
	if entry, ok := r.contexts[functionID]; ok {
		if entry.key == key {
			entry.building++
			r.contextClock++
			entry.lastUsed = r.contextClock
			r.contextsLock.Unlock()
			return entry.context, release, nil
		}
		if entry.building > 0 {
			// a build from the old options is still running, so this one
			// gets a context to itself
			r.contextsLock.Unlock()
			created, ctxErr := esbuild.Context(options)
			if ctxErr != nil {
				return nil, nil, ctxErr
			}
			return created, created.Dispose, nil
		}
		delete(r.contexts, functionID)
		stale = entry.context
	}
	r.contextsLock.Unlock()
	if stale != nil {
		stale.Dispose()
	}

	// create outside the lock; plugin setup can spawn subprocesses
	created, ctxErr := esbuild.Context(options)
	if ctxErr != nil {
		return nil, nil, ctxErr
	}

	r.contextsLock.Lock()
	if entry, ok := r.contexts[functionID]; ok {
		if entry.key != key {
			// lost a race with a concurrent build from other options
			r.contextsLock.Unlock()
			return created, created.Dispose, nil
		}
		// lost a race with a concurrent build of the same function
		entry.building++
		r.contextClock++
		entry.lastUsed = r.contextClock
		r.contextsLock.Unlock()
		created.Dispose()
		return entry.context, release, nil
	}
	r.contextClock++
	r.contexts[functionID] = &buildContextEntry{
		context:  created,
		key:      key,
		lastUsed: r.contextClock,
		building: 1,
	}
	r.contextsLock.Unlock()
	return created, release, nil
}

// releaseContext unpins a function's build context and evicts the least
// recently used contexts beyond the configured cap.
func (r *Runtime) releaseContext(functionID string) {
	var evicted []esbuild.BuildContext
	r.contextsLock.Lock()
	if entry, ok := r.contexts[functionID]; ok {
		entry.building--
		// the build that just finished counts as the latest use
		r.contextClock++
		entry.lastUsed = r.contextClock
	}
	for len(r.contexts) > r.contextCap {
		oldestID := ""
		var oldest *buildContextEntry
		for id, entry := range r.contexts {
			if entry.building > 0 {
				continue
			}
			if oldest == nil || entry.lastUsed < oldest.lastUsed {
				oldestID = id
				oldest = entry
			}
		}
		if oldest == nil {
			break
		}
		delete(r.contexts, oldestID)
		evicted = append(evicted, oldest.context)
	}
	r.contextsLock.Unlock()
	for _, context := range evicted {
		context.Dispose()
	}
}

// storeInputs records the absolute paths of a build's inputs so ShouldRebuild
// can match changed files without retaining the full build result.
func (r *Runtime) storeInputs(functionID string, metafile string) {
	var meta struct {
		Inputs map[string]struct{} `json:"inputs"`
	}
	if err := json.Unmarshal([]byte(metafile), &meta); err != nil {
		return
	}
	paths := make(map[string]bool, len(meta.Inputs))
	for key := range meta.Inputs {
		absPath, err := filepath.Abs(key)
		if err != nil {
			continue
		}
		paths[absPath] = true
	}
	r.contextsLock.Lock()
	r.inputs[functionID] = paths
	r.contextsLock.Unlock()
}

type Worker struct {
	*process.Worker
	cmd *exec.Cmd
}

type NodeProperties struct {
	Loader       map[string]string `json:"loader"`
	Install      map[string]string `json:"install"`
	Banner       string            `json:"banner"`
	ESBuild      ESBuildOptions    `json:"esbuild"`
	Minify       bool              `json:"minify"`
	Format       string            `json:"format"`
	Target       string            `json:"target"`
	SourceMap    *bool             `json:"sourceMap"`
	Splitting    bool              `json:"splitting"`
	Plugins      string            `json:"plugins"`
	Architecture string            `json:"architecture"`
}

type ESBuildOptions struct {
	Target     string            `json:"target"`
	Sourcemap  json.RawMessage   `json:"sourcemap"`
	KeepNames  *bool             `json:"keepNames"`
	Define     map[string]string `json:"define"`
	Banner     map[string]string `json:"banner"`
	External   []string          `json:"external"`
	NodePaths  []string          `json:"nodePaths"`
	MainFields []string          `json:"mainFields"`
	Conditions []string          `json:"conditions"`
}

func (o *ESBuildOptions) ResolveTarget(fallback esbuild.Target) esbuild.Target {
	if t, ok := esTargetMap[strings.ToLower(o.Target)]; ok {
		return t
	}
	return fallback
}

func (o *ESBuildOptions) ResolveSourcemap(fallback esbuild.SourceMap) esbuild.SourceMap {
	if len(o.Sourcemap) == 0 {
		return fallback
	}
	var str string
	if json.Unmarshal(o.Sourcemap, &str) == nil {
		if s, ok := esSourcemapMap[strings.ToLower(str)]; ok {
			return s
		}
		return fallback
	}
	var b bool
	if json.Unmarshal(o.Sourcemap, &b) == nil {
		if b {
			return esbuild.SourceMapLinked
		}
		return esbuild.SourceMapNone
	}
	return fallback
}

func (o *ESBuildOptions) ResolveKeepNames(fallback bool) bool {
	if o.KeepNames != nil {
		return *o.KeepNames
	}
	return fallback
}

func (o *ESBuildOptions) ResolveMainFields(fallback []string) []string {
	if len(o.MainFields) > 0 {
		return o.MainFields
	}
	return fallback
}

func (o *ESBuildOptions) ResolveConditions(fallback []string) []string {
	if len(o.Conditions) > 0 {
		return o.Conditions
	}
	return fallback
}

var esTargetMap = map[string]esbuild.Target{
	"esnext": esbuild.ESNext,
	"es5":    esbuild.ES5,
	"es6":    esbuild.ES2015,
	"es2015": esbuild.ES2015,
	"es2016": esbuild.ES2016,
	"es2017": esbuild.ES2017,
	"es2018": esbuild.ES2018,
	"es2019": esbuild.ES2019,
	"es2020": esbuild.ES2020,
	"es2021": esbuild.ES2021,
	"es2022": esbuild.ES2022,
	"es2023": esbuild.ES2023,
}

var esSourcemapMap = map[string]esbuild.SourceMap{
	"inline":   esbuild.SourceMapInline,
	"linked":   esbuild.SourceMapLinked,
	"external": esbuild.SourceMapExternal,
	"both":     esbuild.SourceMapInlineAndExternal,
}

var NODE_EXTENSIONS = []string{".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"}

var EDITOR_ENV = []string{
	"VSCODE_INSPECTOR_OPTIONS",
	"JB_IDE_HOST",
	"JB_IDE_PORT",
	"JB_INTERPRETER",
	"JB_NODE_DEBUG_CONNECTION_GATEWAY_HOST",
	"JB_NODE_DEBUG_CONNECTION_GATEWAY_PORT",
	"JETBRAINS_NODE_BIND_HOST",
	"JETBRAINS_NODE_DEBUGGER_ATTACH_TO_HELPERS",
	"JETBRAINS_NODE_DEBUGGER_VERBOSE_LOGGING",
}

func (r *Runtime) Run(ctx context.Context, input *runtime.RunInput) (runtime.Worker, error) {
	cmd := process.Command(
		"node",
		"--enable-source-maps",
		"--no-warnings",
		filepath.Join(
			path.ResolvePlatformDir(input.CfgPath),
			"/dist/nodejs-runtime/index.js",
		),
		filepath.Join(input.Build.Out, input.Build.Handler),
		input.WorkerID,
	)
	cmd.Env = input.Env
	cmd.Env = append(cmd.Env, "NODE_OPTIONS="+os.Getenv("NODE_OPTIONS"))
	for _, key := range EDITOR_ENV {
		if value := os.Getenv(key); value != "" {
			cmd.Env = append(cmd.Env, key+"="+value)
		}
	}
	cmd.Env = append(cmd.Env, "AWS_LAMBDA_RUNTIME_API="+input.Server)
	slog.Info("starting worker", "workerID", input.WorkerID)
	cmd.Dir = input.Build.Out
	worker, err := process.StartWorker(cmd)
	if err != nil {
		return nil, err
	}
	return &Worker{worker, cmd}, nil
}

func (r *Runtime) Match(runtime string) bool {
	return strings.HasPrefix(runtime, "node")
}

func findHandlerFile(rootDir string, handler string) (string, bool) {
	dir := filepath.Dir(handler)
	fileSplit := strings.Split(filepath.Base(handler), ".")
	base := strings.Join(fileSplit[:len(fileSplit)-1], ".")
	for _, ext := range NODE_EXTENSIONS {
		file := filepath.Join(dir, base+ext)
		if !filepath.IsAbs(file) {
			file = filepath.Join(rootDir, file)
		}
		if _, err := os.Stat(file); err == nil {
			return file, true
		}
	}
	return "", false
}

func (r *Runtime) getFile(input *runtime.BuildInput) (string, bool) {
	return findHandlerFile(path.ResolveRootDir(input.CfgPath), input.Handler)
}

func (r *Runtime) ValidateHandler(input *runtime.BuildInput) error {
	rootDir := path.ResolveRootDir(input.CfgPath)
	if input.Bundle != "" {
		rootDir = input.Bundle
		if !filepath.IsAbs(rootDir) {
			rootDir = filepath.Join(path.ResolveRootDir(input.CfgPath), rootDir)
		}
	}
	_, ok := findHandlerFile(rootDir, input.Handler)
	if !ok {
		return fmt.Errorf("handler not found: %v", input.Handler)
	}
	return nil
}

// Install installs the nodejs.install packages for a prebuilt bundle (Bundle
// set), which never reaches Build. It copies the bundle into the function's own
// build folder and installs there, and that copy is what's packaged. The bundle
// itself stays as it is: sst dev runs it where it is, so it mustn't get Linux
// binaries, and a site's functions in other regions share it, each with its own
// architecture.
//
// The packages are installed in a folder of their own and then moved into the
// copy's node_modules, so what the bundle already has, as the package.json and
// the node_modules that Nitro 2 traces, stays: an npm install in the bundle's
// folder would replace its package.json and remove every package that isn't in
// the new one. The versions come from the package.json above the bundle, the
// site's, as a source build's come from the one above its handler. In sst dev,
// packages resolve from the project's node_modules, as a source build's do.
func (r *Runtime) Install(ctx context.Context, input *runtime.BuildInput) (string, error) {
	var properties NodeProperties
	json.Unmarshal(input.Properties, &properties)
	if len(properties.Install) == 0 || input.Dev {
		return "", nil
	}
	log := slog.Default().With("service", "runtime.node").With("functionID", input.FunctionID)
	bundle := input.Bundle
	if !filepath.IsAbs(bundle) {
		bundle = filepath.Join(path.ResolveRootDir(input.CfgPath), bundle)
	}
	out := input.Out()
	if err := os.RemoveAll(out); err != nil {
		return "", err
	}
	if err := copyDir(bundle, out); err != nil {
		return "", fmt.Errorf("failed to copy the bundle to install into it: %w", err)
	}
	tmp, err := os.MkdirTemp(filepath.Dir(out), input.FunctionID+"-install-")
	if err != nil {
		return "", err
	}
	defer os.RemoveAll(tmp)
	packages := resolveInstallPackages(properties.Install)
	if err := installNodeModules(log, tmp, filepath.Dir(bundle), packages, properties, "--install-strategy=nested"); err != nil {
		return "", err
	}
	if err := mergeNodeModules(filepath.Join(tmp, "node_modules"), filepath.Join(out, "node_modules"), packages); err != nil {
		return "", err
	}
	return out, nil
}

func (r *Runtime) ShouldRebuild(functionID string, file string) bool {
	r.contextsLock.Lock()
	defer r.contextsLock.Unlock()
	paths, ok := r.inputs[functionID]
	if !ok {
		return false
	}
	return paths[file]
}
