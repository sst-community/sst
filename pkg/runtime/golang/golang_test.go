package golang

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"

	"github.com/sst/sst/v3/pkg/flag"
	"github.com/sst/sst/v3/pkg/runtime"
)

func git(t *testing.T, dir string, args ...string) {
	t.Helper()
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
	// no global or system git config, so a signing key or a template dir can't get in the way
	cmd.Env = append(os.Environ(),
		"GIT_CONFIG_GLOBAL=/dev/null", "GIT_CONFIG_NOSYSTEM=1",
		"GIT_AUTHOR_NAME=test", "GIT_AUTHOR_EMAIL=test@example.com",
		"GIT_COMMITTER_NAME=test", "GIT_COMMITTER_EMAIL=test@example.com",
	)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("git %v: %v\n%s", args, err, out)
	}
}

// A Go function built at two different commits must be the same binary, or the
// zip changes and the next deploy uploads new code for a function nobody touched.
func TestBuildDoesNotDependOnTheCommit(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git is not installed")
	}
	// an ambient GOFLAGS=-buildvcs=false would make this pass without the fix
	t.Setenv("GOFLAGS", "")
	dir := t.TempDir()
	write := func(name, content string) {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(content), 0644); err != nil {
			t.Fatal(err)
		}
	}
	write("go.mod", "module example.com/fn\n\ngo 1.21\n")
	write("main.go", "package main\n\nfunc main() { println(\"hello\") }\n")
	git(t, dir, "init", "-q")
	git(t, dir, "add", ".")
	git(t, dir, "commit", "-q", "-m", "first")

	input := &runtime.BuildInput{
		CfgPath:    filepath.Join(dir, "sst.config.ts"),
		FunctionID: "fn",
		Handler:    dir,
		Runtime:    "go",
		Properties: json.RawMessage(`{}`),
	}
	build := func() [32]byte {
		t.Helper()
		if err := os.MkdirAll(input.Out(), 0755); err != nil {
			t.Fatal(err)
		}
		output, err := New().Build(context.Background(), input)
		if err != nil {
			t.Fatal(err)
		}
		if len(output.Errors) > 0 {
			t.Fatal(output.Errors)
		}
		data, err := os.ReadFile(filepath.Join(input.Out(), "bootstrap"))
		if err != nil {
			t.Fatal(err)
		}
		return sha256.Sum256(data)
	}

	first := build()
	git(t, dir, "commit", "-q", "--allow-empty", "-m", "second")
	second := build()
	if first != second {
		t.Fatal("the binary changed with the commit, want the same bytes")
	}
}

// A handler is a path in its module or a package of it, and `go build` takes a
// path that doesn't start with a dot for a package.
func TestBuildFindsTheHandler(t *testing.T) {
	dir := t.TempDir()
	write := func(name, content string) {
		path := filepath.Join(dir, name)
		if err := os.MkdirAll(filepath.Dir(path), 0755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(content), 0644); err != nil {
			t.Fatal(err)
		}
	}
	write("go.mod", "module example.com/fn\n\ngo 1.21\n")
	write("main.go", "package main\n\nfunc main() {}\n")
	write("functions/api/main.go", "package main\n\nfunc main() {}\n")
	// as the docs have it: the go.mod's folder, then the module's name
	write("nested/go.mod", "module some_module\n\ngo 1.21\n")
	write("nested/main.go", "package main\n\nfunc main() {}\n")
	t.Chdir(dir)

	for _, handler := range []string{
		".",
		"main.go",
		"functions/api",
		"functions/api/main.go",
		filepath.Join(dir, "functions/api"),
		"example.com/fn/functions/api",
		"nested/some_module",
	} {
		t.Run(handler, func(t *testing.T) {
			input := &runtime.BuildInput{
				CfgPath:    filepath.Join(dir, "sst.config.ts"),
				FunctionID: "fn",
				Handler:    handler,
				Runtime:    "go",
				Properties: json.RawMessage(`{}`),
			}
			if err := os.MkdirAll(input.Out(), 0755); err != nil {
				t.Fatal(err)
			}
			output, err := New().Build(context.Background(), input)
			if err != nil {
				t.Fatal(err)
			}
			if len(output.Errors) > 0 {
				t.Fatal(output.Errors)
			}
		})
	}
}

// A folder can have the name of its module. The documented form, the go.mod's
// folder and then the module's name, is still the package.
func TestBuildTellsAPackageFromAFolder(t *testing.T) {
	dir := t.TempDir()
	write := func(name, content string) {
		path := filepath.Join(dir, name)
		if err := os.MkdirAll(filepath.Dir(path), 0755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(content), 0644); err != nil {
			t.Fatal(err)
		}
	}
	program := func(says string) string {
		return "package main\n\nimport \"fmt\"\n\nfunc main() { fmt.Print(\"" + says + "\") }\n"
	}
	write("root/go.mod", "module api\n\ngo 1.21\n")
	write("root/main.go", program("module"))
	write("root/api/main.go", program("folder"))
	write("folder/go.mod", "module api\n\ngo 1.21\n")
	write("folder/api/main.go", program("folder"))
	write("deep/go.mod", "module functions\n\ngo 1.21\n")
	write("deep/main.go", program("module"))
	write("deep/functions/api/main.go", program("folder"))
	t.Chdir(dir)

	for handler, want := range map[string]string{
		"root/api":           "module",
		"folder/api":         "folder",
		"deep/functions/api": "folder",
	} {
		t.Run(handler, func(t *testing.T) {
			input := &runtime.BuildInput{
				CfgPath:    filepath.Join(dir, "sst.config.ts"),
				FunctionID: "fn",
				Handler:    handler,
				Runtime:    "go",
				Dev:        true,
				Properties: json.RawMessage(`{}`),
			}
			if err := os.MkdirAll(input.Out(), 0755); err != nil {
				t.Fatal(err)
			}
			output, err := New().Build(context.Background(), input)
			if err != nil {
				t.Fatal(err)
			}
			if len(output.Errors) > 0 {
				t.Fatal(output.Errors)
			}
			got, err := exec.Command(filepath.Join(input.Out(), "bootstrap")).Output()
			if err != nil {
				t.Fatal(err)
			}
			if string(got) != want {
				t.Fatalf("built the %s, want the %s", got, want)
			}
		})
	}
}

// The Go build ID hashes every source file that fed the build, the code the
// linker drops included. A change to a package that many functions import must
// only change the binaries of those that use what changed.
func TestBuildDoesNotDependOnUnreachableCode(t *testing.T) {
	// an ambient GOFLAGS=-ldflags=-buildid= would make this pass without the fix
	t.Setenv("GOFLAGS", "")
	dir := t.TempDir()
	write := func(name, content string) {
		path := filepath.Join(dir, name)
		if err := os.MkdirAll(filepath.Dir(path), 0755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(content), 0644); err != nil {
			t.Fatal(err)
		}
	}
	write("go.mod", "module example.com/fn\n\ngo 1.21\n")
	write("main.go", "package main\n\nimport \"example.com/fn/lib\"\n\nfunc main() { println(lib.Used()) }\n")
	write("lib/used.go", "package lib\n\nfunc Used() string { return \"used\" }\n")
	write("lib/unused.go", "package lib\n\nfunc Unused() string { return \"before\" }\n")

	input := &runtime.BuildInput{
		CfgPath:    filepath.Join(dir, "sst.config.ts"),
		FunctionID: "fn",
		Handler:    dir,
		Runtime:    "go",
		Properties: json.RawMessage(`{}`),
	}
	if err := os.MkdirAll(input.Out(), 0755); err != nil {
		t.Fatal(err)
	}
	build := func() [32]byte {
		t.Helper()
		output, err := New().Build(context.Background(), input)
		if err != nil {
			t.Fatal(err)
		}
		if len(output.Errors) > 0 {
			t.Fatal(output.Errors)
		}
		data, err := os.ReadFile(filepath.Join(input.Out(), "bootstrap"))
		if err != nil {
			t.Fatal(err)
		}
		return sha256.Sum256(data)
	}

	first := build()
	write("lib/unused.go", "package lib\n\nfunc Unused() string { return \"after\" }\n")
	if build() != first {
		t.Error("the binary changed with code it doesn't reach, want the same bytes")
	}
	write("lib/used.go", "package lib\n\nfunc Used() string { return \"changed\" }\n")
	if build() == first {
		t.Error("the binary didn't change with code it reaches")
	}
}

func TestBuildConcurrency(t *testing.T) {
	function, all := flag.SST_BUILD_CONCURRENCY_FUNCTION, flag.SST_BUILD_CONCURRENCY
	t.Cleanup(func() {
		flag.SST_BUILD_CONCURRENCY_FUNCTION, flag.SST_BUILD_CONCURRENCY = function, all
	})
	for _, c := range []struct {
		name, function, all string
		want                int
	}{
		{"the default", "", "", 4},
		{"set for functions", "8", "2", 8},
		{"set the deprecated way", "", "3", 3},
		{"zero", "0", "", 1},
		{"not a number", "many", "", 1},
	} {
		t.Run(c.name, func(t *testing.T) {
			flag.SST_BUILD_CONCURRENCY_FUNCTION, flag.SST_BUILD_CONCURRENCY = c.function, c.all
			r := New()
			got := 0
			for got < 100 && r.concurrency.TryAcquire(1) {
				got++
			}
			if got != c.want {
				t.Errorf("got %d builds at once, want %d", got, c.want)
			}
		})
	}
}

// Builds that start together on an empty cache each compile the packages they
// share. The first one runs alone, so it fills the cache for the others.
func TestFirstBuildRunsAlone(t *testing.T) {
	// a `go` that records when it starts and ends
	bin, log := t.TempDir(), filepath.Join(t.TempDir(), "log")
	script := "#!/bin/sh\necho start >> " + log + "\nsleep 0.3\necho end >> " + log + "\n"
	if err := os.WriteFile(filepath.Join(bin, "go"), []byte(script), 0755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "go.mod"), []byte("module example.com/fn\n\ngo 1.21\n"), 0644); err != nil {
		t.Fatal(err)
	}

	function, all := flag.SST_BUILD_CONCURRENCY_FUNCTION, flag.SST_BUILD_CONCURRENCY
	t.Cleanup(func() {
		flag.SST_BUILD_CONCURRENCY_FUNCTION, flag.SST_BUILD_CONCURRENCY = function, all
	})
	flag.SST_BUILD_CONCURRENCY_FUNCTION, flag.SST_BUILD_CONCURRENCY = "4", ""

	r := New()
	var wg sync.WaitGroup
	for i := range 4 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			output, err := r.Build(context.Background(), &runtime.BuildInput{
				CfgPath:    filepath.Join(dir, "sst.config.ts"),
				FunctionID: "fn" + strconv.Itoa(i),
				Handler:    dir,
				Runtime:    "go",
				Properties: json.RawMessage(`{}`),
			})
			if err != nil || len(output.Errors) > 0 {
				t.Errorf("build: %v %v", err, output)
			}
		}()
	}
	wg.Wait()

	data, err := os.ReadFile(log)
	if err != nil {
		t.Fatal(err)
	}
	lines := strings.Fields(string(data))
	if len(lines) != 8 {
		t.Fatalf("got %d lines, want a start and an end for each of 4 builds: %v", len(lines), lines)
	}
	if lines[0] != "start" || lines[1] != "end" {
		t.Errorf("the first build didn't run alone: %v", lines)
	}
	if lines[2] != "start" || lines[3] != "start" {
		t.Errorf("the rest didn't run at once: %v", lines)
	}
}

// The binary holds the paths of its source files. The same code in another
// folder, as in CI, a worktree or someone else's clone, must build the same.
func TestBuildDoesNotDependOnTheFolder(t *testing.T) {
	// an ambient GOFLAGS=-trimpath would make this pass without the fix
	t.Setenv("GOFLAGS", "")
	build := func() [32]byte {
		t.Helper()
		dir := t.TempDir()
		for name, content := range map[string]string{
			"go.mod":     "module example.com/fn\n\ngo 1.21\n",
			"main.go":    "package main\n\nimport \"example.com/fn/lib\"\n\nfunc main() { println(lib.Name()) }\n",
			"lib/lib.go": "package lib\n\nfunc Name() string { return \"lib\" }\n",
		} {
			path := filepath.Join(dir, name)
			if err := os.MkdirAll(filepath.Dir(path), 0755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(path, []byte(content), 0644); err != nil {
				t.Fatal(err)
			}
		}
		input := &runtime.BuildInput{
			CfgPath:    filepath.Join(dir, "sst.config.ts"),
			FunctionID: "fn",
			Handler:    dir,
			Runtime:    "go",
			Properties: json.RawMessage(`{}`),
		}
		if err := os.MkdirAll(input.Out(), 0755); err != nil {
			t.Fatal(err)
		}
		output, err := New().Build(context.Background(), input)
		if err != nil {
			t.Fatal(err)
		}
		if len(output.Errors) > 0 {
			t.Fatal(output.Errors)
		}
		data, err := os.ReadFile(filepath.Join(input.Out(), "bootstrap"))
		if err != nil {
			t.Fatal(err)
		}
		return sha256.Sum256(data)
	}
	first, second := build(), build()
	if first != second {
		t.Error("the binary changed with the folder it's built in, want the same bytes")
	}
}
