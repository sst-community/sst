package golang

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"testing"

	"github.com/sst/sst/v3/pkg/runtime"
)

// A function is built again for a change to what it imports, and not for one to
// another function of its module.
func TestShouldRebuild(t *testing.T) {
	if _, err := exec.LookPath("go"); err != nil {
		t.Skip("go isn't installed")
	}
	dir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	root := filepath.Join(dir, "app")
	write := func(name, content string) {
		path := filepath.Join(root, name)
		if err := os.MkdirAll(filepath.Dir(path), 0755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(content), 0644); err != nil {
			t.Fatal(err)
		}
	}
	write("go.mod", "module example.com/app\n\ngo 1.21\n\nrequire example.com/lib v1.0.0\n\nreplace example.com/lib => ../lib\n")
	write("../lib/go.mod", "module example.com/lib\n\ngo 1.21\n")
	write("../lib/lib.go", "package lib\n\nfunc Name() string { return \"lib\" }\n")
	write("first/main.go", "package main\n\nimport (\n\t\"embed\"\n\n\t\"example.com/app/shared\"\n\t\"example.com/lib\"\n)\n\n//go:embed page.html\nvar page string\n\n//go:embed testdata/sample.go\nvar sample string\n\n//go:embed static all:*.tmpl\nvar static embed.FS\n\nfunc main() { _ = static; println(page, sample, shared.Name(), lib.Name()) }\n")
	write("first/page.html", "<p></p>\n")
	write("first/static/deep/a.txt", "a\n")
	write("first/a.tmpl", "a\n")
	write("first/testdata/sample.go", "package sample\n")
	write("second/main.go", "package main\n\nfunc main() {}\n")
	write("shared/shared.go", "package shared\n\nimport \"example.com/app/shared/inner\"\n\nfunc Name() string { return inner.Name() }\n")
	write("shared/inner/inner.go", "package inner\n\nfunc Name() string { return \"inner\" }\n")
	write("unused/unused.go", "package unused\n")

	r := New()
	for _, name := range []string{"first", "second"} {
		input := &runtime.BuildInput{
			CfgPath:    filepath.Join(root, "sst.config.ts"),
			FunctionID: name,
			Handler:    filepath.Join(root, name),
			Runtime:    "go",
			Dev:        true,
			Properties: json.RawMessage(`{}`),
		}
		if err := os.MkdirAll(input.Out(), 0755); err != nil {
			t.Fatal(err)
		}
		output, err := r.Build(context.Background(), input)
		if err != nil || len(output.Errors) > 0 {
			t.Fatalf("build: %v %v", err, output)
		}
	}

	for _, c := range []struct {
		file          string
		first, second bool
	}{
		{"first/main.go", true, false},
		{"first/page.html", true, false},
		{"first/testdata/sample.go", true, false},
		{"first/static/deep/a.txt", true, false},
		{"first/static/deep/new.txt", true, false},
		{"first/static/new/new.txt", true, false},
		{"first/new.tmpl", true, false},
		{"first/new.txt", false, false},
		{"second/new.txt", false, false},
		{"first/new.go", true, false},
		{"first/main_test.go", false, false},
		{"second/main.go", false, true},
		{"shared/shared.go", true, false},
		{"shared/inner/inner.go", true, false},
		{"../lib/lib.go", true, false},
		{"../lib/go.mod", true, false},
		{"unused/unused.go", false, false},
		{"unused/new.go", false, false},
		{"go.mod", true, true},
		{"go.sum", true, true},
		{"README.md", false, false},
	} {
		t.Run(c.file, func(t *testing.T) {
			path := filepath.Join(root, filepath.FromSlash(c.file))
			if got := r.ShouldRebuild("first", path); got != c.first {
				t.Errorf("first: got %v, want %v", got, c.first)
			}
			if got := r.ShouldRebuild("second", path); got != c.second {
				t.Errorf("second: got %v, want %v", got, c.second)
			}
		})
	}
	if r.ShouldRebuild("neither", filepath.Join(root, "first/main.go")) {
		t.Error("a function that isn't built is built again")
	}
}

// A project can be under a link, like /home on some systems. What go list says
// and what the watcher says have to be the same path.
func TestShouldRebuildUnderALink(t *testing.T) {
	if _, err := exec.LookPath("go"); err != nil {
		t.Skip("go isn't installed")
	}
	real, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(t.TempDir(), "link")
	if err := os.Symlink(real, link); err != nil {
		t.Skip("no links here")
	}
	for name, content := range map[string]string{
		"go.mod":  "module example.com/app\n\ngo 1.21\n",
		"main.go": "package main\n\nfunc main() {}\n",
	} {
		if err := os.WriteFile(filepath.Join(real, name), []byte(content), 0644); err != nil {
			t.Fatal(err)
		}
	}
	r := New()
	input := &runtime.BuildInput{
		CfgPath:    filepath.Join(link, "sst.config.ts"),
		FunctionID: "fn",
		Handler:    link,
		Runtime:    "go",
		Dev:        true,
		Properties: json.RawMessage(`{}`),
	}
	if err := os.MkdirAll(input.Out(), 0755); err != nil {
		t.Fatal(err)
	}
	output, err := r.Build(context.Background(), input)
	if err != nil || len(output.Errors) > 0 {
		t.Fatalf("build: %v %v", err, output)
	}
	if !r.ShouldRebuild("fn", filepath.Join(link, "main.go")) {
		t.Error("a change to main.go doesn't rebuild it")
	}
}

// What a function imports isn't always known. Any Go file of its module counts
// then, as before.
func TestShouldRebuildWhenImportsAreNotKnown(t *testing.T) {
	s := &sources{root: filepath.Join(t.TempDir(), "app")}
	for file, want := range map[string]bool{
		"any/file.go": true,
		"go.mod":      true,
		"README.md":   false,
		"../other.go": false,
	} {
		if got := s.uses(filepath.Join(s.root, filepath.FromSlash(file))); got != want {
			t.Errorf("%s: got %v, want %v", file, got, want)
		}
	}
}

// A build that fails doesn't say what the function imports, and the fix can be
// in a package it didn't import before. Any Go file of its module counts then,
// until it builds again.
func TestShouldRebuildAfterAFailedBuild(t *testing.T) {
	if _, err := exec.LookPath("go"); err != nil {
		t.Skip("go isn't installed")
	}
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	write := func(name, content string) string {
		path := filepath.Join(root, name)
		if err := os.MkdirAll(filepath.Dir(path), 0755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(content), 0644); err != nil {
			t.Fatal(err)
		}
		return path
	}
	write("go.mod", "module example.com/app\n\ngo 1.21\n")
	write("one/one.go", "package one\n\nfunc Name() string { return \"one\" }\n")
	unused := write("unused/unused.go", "package unused\n")
	main := write("main.go", "package main\n\nimport \"example.com/app/one\"\n\nfunc main() { println(one.Name()) }\n")

	r := New()
	input := &runtime.BuildInput{
		CfgPath:    filepath.Join(root, "sst.config.ts"),
		FunctionID: "fn",
		Handler:    root,
		Runtime:    "go",
		Dev:        true,
		Properties: json.RawMessage(`{}`),
	}
	if err := os.MkdirAll(input.Out(), 0755); err != nil {
		t.Fatal(err)
	}
	build := func(fails bool) {
		t.Helper()
		output, err := r.Build(context.Background(), input)
		if err != nil {
			t.Fatal(err)
		}
		if failed := len(output.Errors) > 0; failed != fails {
			t.Fatalf("the build failed: %v, want %v: %v", failed, fails, output.Errors)
		}
	}
	build(false)

	// it imports a new package, which doesn't compile
	two := write("two/two.go", "package two\n\nfunc Name() string { return 2 }\n")
	write("main.go", "package main\n\nimport (\n\t\"example.com/app/one\"\n\t\"example.com/app/two\"\n)\n\nfunc main() { println(one.Name(), two.Name()) }\n")
	if !r.ShouldRebuild("fn", main) {
		t.Fatal("a change to main.go doesn't rebuild it")
	}
	build(true)

	// the fix
	write("two/two.go", "package two\n\nfunc Name() string { return \"two\" }\n")
	if !r.ShouldRebuild("fn", two) {
		t.Fatal("after the build failed, fixing two/two.go doesn't rebuild it")
	}
	build(false)
	if r.ShouldRebuild("fn", unused) {
		t.Error("once it builds again, a package it doesn't import rebuilds it")
	}
}

// In a workspace, go.work and go.work.sum change what's built, as go.mod and
// go.sum do.
func TestShouldRebuildInAWorkspace(t *testing.T) {
	if _, err := exec.LookPath("go"); err != nil {
		t.Skip("go isn't installed")
	}
	// Go finds the workspace from where it runs
	t.Setenv("GOWORK", "")
	dir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	root := filepath.Join(dir, "app")
	for name, content := range map[string]string{
		"go.work":     "go 1.21\n\nuse ./app\n",
		"app/go.mod":  "module example.com/app\n\ngo 1.21\n",
		"app/main.go": "package main\n\nfunc main() {}\n",
	} {
		path := filepath.Join(dir, filepath.FromSlash(name))
		if err := os.MkdirAll(filepath.Dir(path), 0755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(content), 0644); err != nil {
			t.Fatal(err)
		}
	}
	r := New()
	input := &runtime.BuildInput{
		CfgPath:    filepath.Join(root, "sst.config.ts"),
		FunctionID: "fn",
		Handler:    root,
		Runtime:    "go",
		Dev:        true,
		Properties: json.RawMessage(`{}`),
	}
	if err := os.MkdirAll(input.Out(), 0755); err != nil {
		t.Fatal(err)
	}
	output, err := r.Build(context.Background(), input)
	if err != nil || len(output.Errors) > 0 {
		t.Fatalf("build: %v %v", err, output)
	}
	for file, want := range map[string]bool{
		"go.work":     true,
		"go.work.sum": true,
		"app/main.go": true,
		"README.md":   false,
	} {
		if got := r.ShouldRebuild("fn", filepath.Join(dir, filepath.FromSlash(file))); got != want {
			t.Errorf("%s: got %v, want %v", file, got, want)
		}
	}
}
