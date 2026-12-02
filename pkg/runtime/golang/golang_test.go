package golang

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"testing"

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
