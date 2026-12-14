package python

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/sst/sst/v3/pkg/runtime"
)

// The built-in Dockerfile, as the platform build copies it
func readDefaultDockerfile(t *testing.T) []byte {
	t.Helper()
	content, err := os.ReadFile(filepath.Join("..", "..", "..", "platform", "functions", "docker", "python.Dockerfile"))
	if err != nil {
		t.Fatal(err)
	}
	return content
}

func TestWithPythonVersion(t *testing.T) {
	dockerfile := readDefaultDockerfile(t)
	if !strings.Contains(string(dockerfile), "\nARG PYTHON_VERSION=3.11\n") {
		t.Fatal("the built-in Dockerfile no longer sets PYTHON_VERSION=3.11 on its own line")
	}
	for _, c := range []struct {
		runtime string
		want    string
	}{
		// the regression: every runtime built on 3.11
		{"python3.13", "ARG PYTHON_VERSION=3.13"},
		{"python3.12", "ARG PYTHON_VERSION=3.12"},
		{"python3.15", "ARG PYTHON_VERSION=3.15"},
		// 3.11 and before build on 3.11, as before, byte for byte
		{"python3.11", "ARG PYTHON_VERSION=3.11"},
		{"python3.10", "ARG PYTHON_VERSION=3.11"},
		{"python3.9", "ARG PYTHON_VERSION=3.11"},
		// anything that isn't a Python runtime leaves 3.11
		{"", "ARG PYTHON_VERSION=3.11"},
		{"nodejs24.x", "ARG PYTHON_VERSION=3.11"},
		{"python3", "ARG PYTHON_VERSION=3.11"},
		{"python3.13 ", "ARG PYTHON_VERSION=3.11"},
	} {
		got := string(withPythonVersion(dockerfile, c.runtime))
		if !strings.Contains(got, "\n"+c.want+"\n") {
			t.Errorf("%q: want %q in the Dockerfile", c.runtime, c.want)
		}
		if strings.Count(got, "ARG PYTHON_VERSION=") != 1 {
			t.Errorf("%q: want PYTHON_VERSION set once", c.runtime)
		}
		// nothing else changes
		if want := strings.Replace(string(dockerfile), "ARG PYTHON_VERSION=3.11", c.want, 1); got != want {
			t.Errorf("%q: the rest of the Dockerfile changed", c.runtime)
		}
	}
	for _, r := range []string{"python3.9", "python3.10", "python3.11", ""} {
		if got := withPythonVersion(dockerfile, r); string(got) != string(dockerfile) {
			t.Errorf("%q should leave the Dockerfile exactly as it is", r)
		}
	}
}

func TestEnsureDockerfile(t *testing.T) {
	dockerfile := readDefaultDockerfile(t)
	setup := func(t *testing.T, runtimeName string) (*runtime.BuildInput, *projectInfo) {
		root := t.TempDir()
		platform := filepath.Join(root, "platform")
		if err := os.MkdirAll(filepath.Join(platform, "dist", "dockerfiles"), 0755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(platform, "dist", "dockerfiles", "python.Dockerfile"), dockerfile, 0644); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(root, "sst.config.ts"), nil, 0644); err != nil {
			t.Fatal(err)
		}
		input := &runtime.BuildInput{
			CfgPath:     filepath.Join(root, "sst.config.ts"),
			PlatformDir: platform,
			FunctionID:  "Fn",
			Runtime:     runtimeName,
			IsContainer: true,
		}
		if err := os.MkdirAll(input.Out(), 0755); err != nil {
			t.Fatal(err)
		}
		return input, &projectInfo{ProjectRoot: root}
	}
	read := func(t *testing.T, input *runtime.BuildInput) string {
		t.Helper()
		content, err := os.ReadFile(filepath.Join(input.Out(), "Dockerfile"))
		if err != nil {
			t.Fatal(err)
		}
		return string(content)
	}

	t.Run("the built-in Dockerfile builds on the runtime's Python", func(t *testing.T) {
		input, info := setup(t, "python3.13")
		if err := ensureDockerfile(input, info); err != nil {
			t.Fatal(err)
		}
		if got := read(t, input); !strings.Contains(got, "\nARG PYTHON_VERSION=3.13\n") {
			t.Errorf("want PYTHON_VERSION=3.13, got:\n%s", got)
		}
	})

	t.Run("python3.11 gets the built-in Dockerfile unchanged", func(t *testing.T) {
		input, info := setup(t, "python3.11")
		if err := ensureDockerfile(input, info); err != nil {
			t.Fatal(err)
		}
		if got := read(t, input); got != string(dockerfile) {
			t.Error("the Dockerfile for python3.11 differs from the built-in one")
		}
		// COPY . puts the Dockerfile in the image, so its mode has to be the
		// one copyFile gave it before, or every image changes once
		copied := filepath.Join(t.TempDir(), "Dockerfile")
		if err := copyFile(filepath.Join(input.Platform(), "dist", "dockerfiles", "python.Dockerfile"), copied); err != nil {
			t.Fatal(err)
		}
		want, _ := os.Stat(copied)
		got, _ := os.Stat(filepath.Join(input.Out(), "Dockerfile"))
		if got.Mode() != want.Mode() {
			t.Errorf("mode %v, want %v as copyFile gives it", got.Mode(), want.Mode())
		}
	})

	t.Run("a custom Dockerfile is copied as it is", func(t *testing.T) {
		input, info := setup(t, "python3.13")
		custom := "ARG PYTHON_VERSION=3.11\nFROM public.ecr.aws/lambda/python:${PYTHON_VERSION}\n"
		if err := os.WriteFile(filepath.Join(info.ProjectRoot, "Dockerfile"), []byte(custom), 0644); err != nil {
			t.Fatal(err)
		}
		if err := ensureDockerfile(input, info); err != nil {
			t.Fatal(err)
		}
		if got := read(t, input); got != custom {
			t.Errorf("want the custom Dockerfile unchanged, got:\n%s", got)
		}
	})
}
