package python

import (
	"context"
	"crypto/sha256"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"testing"

	"github.com/sst/sst/v3/pkg/runtime"
)

// TestContainerBuildContext runs the container build (buildDeploy) on small uv
// projects and checks the docker build context it writes. Where it matters, it
// then runs the Dockerfile's install step, `uv pip install -r
// requirements.txt --target`, in that context. uv builds the local packages,
// so it needs uv and the build backends from PyPI.
func TestContainerBuildContext(t *testing.T) {
	if _, err := exec.LookPath("uv"); err != nil {
		t.Skip("uv isn't installed")
	}

	hatchling := "\n[build-system]\nrequires = [\"hatchling\"]\nbuild-backend = \"hatchling.build\"\n"
	project := func(name, deps, rest string) string {
		return "[project]\nname = \"" + name + "\"\nversion = \"0.1.0\"\nrequires-python = \">=3.9\"\ndependencies = [" + deps + "]\n" + rest
	}
	workspace := func(member, pkg string) string {
		return "\n[tool.uv.workspace]\nmembers = [\"" + member + "\"]\n\n[tool.uv.sources]\n" + pkg + " = { workspace = true }\n"
	}

	// build writes files under a new project root and builds handler as a
	// container function. It returns the build context.
	build := func(t *testing.T, root string, files map[string]string, handler string) string {
		t.Helper()
		for name, content := range files {
			full := filepath.Join(root, name)
			if err := os.MkdirAll(filepath.Dir(full), 0755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(full, []byte(content), 0644); err != nil {
				t.Fatal(err)
			}
		}
		platform := filepath.Join(root, "platform")
		dockerfile := filepath.Join(platform, "dist", "dockerfiles", "python.Dockerfile")
		if err := os.MkdirAll(filepath.Dir(dockerfile), 0755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(dockerfile, []byte("ARG PYTHON_VERSION=3.11\n"), 0644); err != nil {
			t.Fatal(err)
		}
		input := &runtime.BuildInput{
			CfgPath:     filepath.Join(root, "sst.config.ts"),
			PlatformDir: platform,
			FunctionID:  "Fn",
			Handler:     handler,
			Runtime:     "python3.12",
			IsContainer: true,
			Properties:  []byte(`{}`),
		}
		if _, err := buildDeploy(context.Background(), input, filepath.Join(root, ".sst", "cache", "deploy"), root); err != nil {
			t.Fatalf("buildDeploy: %v", err)
		}
		return input.Out()
	}

	// install runs the default Dockerfile's install step in the build context.
	install := func(t *testing.T, buildContext string) string {
		t.Helper()
		target := filepath.Join(t.TempDir(), "task")
		cmd := exec.Command("uv", "pip", "install", "-r", "requirements.txt", "--target", target)
		cmd.Dir = buildContext
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("uv pip install -r requirements.txt failed in the build context: %v\n%s", err, out)
		}
		return target
	}

	exists := func(t *testing.T, path string) {
		t.Helper()
		if _, err := os.Stat(path); err != nil {
			t.Errorf("%s should exist: %v", path, err)
		}
	}

	t.Run("member whose directory has its package's name, src layout", func(t *testing.T) {
		root := t.TempDir()
		out := build(t, root, map[string]string{
			"app/pyproject.toml":                project("app", `"shared"`, workspace("./shared", "shared")),
			"app/handler.py":                    "import shared\n",
			"app/shared/pyproject.toml":         project("shared", "", hatchling),
			"app/shared/src/shared/__init__.py": "VALUE = 'shared'\n",
		}, "app/handler.handler")

		exists(t, filepath.Join(out, "shared", "pyproject.toml"))
		exists(t, filepath.Join(out, "shared", "src", "shared", "__init__.py"))
		target := install(t, out)
		exists(t, filepath.Join(target, "shared", "__init__.py"))
	})

	t.Run("the same member above the workspace root", func(t *testing.T) {
		root := t.TempDir()
		out := build(t, root, map[string]string{
			"app/pyproject.toml":            project("app", `"shared"`, workspace("../shared", "shared")),
			"app/handler.py":                "import shared\n",
			"shared/pyproject.toml":         project("shared", "", hatchling),
			"shared/src/shared/__init__.py": "VALUE = 'shared'\n",
		}, "app/handler.handler")

		requirements, err := os.ReadFile(filepath.Join(out, "requirements.txt"))
		if err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(string(requirements), "\n./shared\n") {
			t.Errorf("requirements.txt should list ./shared, got:\n%s", requirements)
		}
		target := install(t, out)
		exists(t, filepath.Join(target, "shared", "__init__.py"))
	})

	t.Run("buildable root project with a member above the root", func(t *testing.T) {
		root := t.TempDir()
		rootProject := project("app", `"common"`, hatchling+"\n[tool.hatch.build.targets.wheel]\npackages = [\".\"]\n"+workspace("../lib", "common"))
		out := build(t, root, map[string]string{
			"app/pyproject.toml":         rootProject,
			"app/handler.py":             "import common\n",
			"lib/pyproject.toml":         project("common", "", hatchling),
			"lib/src/common/__init__.py": "VALUE = 'common'\n",
		}, "app/handler.handler")

		pyproject, err := os.ReadFile(filepath.Join(out, "pyproject.toml"))
		if err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(string(pyproject), `members = ["./lib"]`) {
			t.Errorf("the context's pyproject.toml should list ./lib, got:\n%s", pyproject)
		}
		requirements, err := os.ReadFile(filepath.Join(out, "requirements.txt"))
		if err != nil {
			t.Fatal(err)
		}
		for _, line := range []string{"\n.\n", "\n./lib\n"} {
			if !strings.Contains(string(requirements), line) {
				t.Errorf("requirements.txt should have the line %q, got:\n%s", strings.TrimSpace(line), requirements)
			}
		}
		target := install(t, out)
		exists(t, filepath.Join(target, "common", "__init__.py"))
	})

	t.Run("setuptools member builds the same context twice", func(t *testing.T) {
		root := t.TempDir()
		files := map[string]string{
			"app/pyproject.toml":                         project("app", `"common"`, "\n[tool.uv.workspace]\nmembers = [\"packages/common\"]\n\n[tool.uv.sources]\ncommon = { workspace = true }\n"),
			"app/handler.py":                             "import common\n",
			"app/packages/common/pyproject.toml":         project("common", "", "\n[build-system]\nrequires = [\"setuptools>=61\"]\nbuild-backend = \"setuptools.build_meta\"\n"),
			"app/packages/common/src/common/__init__.py": "VALUE = 'common'\n",
		}
		first := contextDigest(t, build(t, root, files, "app/handler.handler"))
		second := contextDigest(t, build(t, root, files, "app/handler.handler"))
		if first != second {
			t.Errorf("the second build changed the build context:\nfirst:\n%s\nsecond:\n%s", first, second)
		}
	})

	t.Run("function with no local packages", func(t *testing.T) {
		root := t.TempDir()
		out := build(t, root, map[string]string{
			"app/pyproject.toml": project("app", "", ""),
			"app/handler.py":     "def handler(event, context):\n    return 'ok'\n",
		}, "app/handler.handler")

		var names []string
		entries, err := os.ReadDir(out)
		if err != nil {
			t.Fatal(err)
		}
		for _, entry := range entries {
			names = append(names, entry.Name())
		}
		want := "Dockerfile handler.py pyproject.toml requirements.txt"
		if got := strings.Join(names, " "); got != want {
			t.Errorf("build context holds %q, want %q", got, want)
		}
	})
}

// contextDigest lists every file of a build context with its mode and the
// sha256 of its content, one per line, in path order.
func contextDigest(t *testing.T, dir string) string {
	t.Helper()
	var lines []string
	err := filepath.Walk(dir, func(p string, info os.FileInfo, err error) error {
		if err != nil || info.IsDir() {
			return err
		}
		content, err := os.ReadFile(p)
		if err != nil {
			return err
		}
		rel, _ := filepath.Rel(dir, p)
		lines = append(lines, fmt.Sprintf("%s %v %x", filepath.ToSlash(rel), info.Mode(), sha256.Sum256(content)))
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	sort.Strings(lines)
	return strings.Join(lines, "\n")
}
