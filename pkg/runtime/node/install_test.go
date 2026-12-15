package node

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/sst/sst/v3/pkg/runtime"
)

func write(t *testing.T, file string, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(file), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(file, []byte(content), 0644); err != nil {
		t.Fatal(err)
	}
}

func read(t *testing.T, file string) string {
	t.Helper()
	content, err := os.ReadFile(file)
	if err != nil {
		t.Fatal(err)
	}
	return string(content)
}

// A bundle as Nitro 2 writes it: a package.json of its own and the packages it
// traced into node_modules
func nitro2Bundle(t *testing.T) string {
	bundle := t.TempDir()
	write(t, filepath.Join(bundle, "index.mjs"), "export const handler = () => {}")
	write(t, filepath.Join(bundle, "package.json"), `{"name":"app-prod","type":"module","dependencies":{"vinxi":"0.5.11"}}`)
	write(t, filepath.Join(bundle, "node_modules", "vinxi", "package.json"), `{"name":"vinxi","version":"0.5.11"}`)
	write(t, filepath.Join(bundle, "node_modules", "semver", "package.json"), `{"name":"semver","version":"6.3.1"}`)
	write(t, filepath.Join(bundle, "node_modules", "sharp", "package.json"), `{"name":"sharp","version":"0.32.0"}`)
	return bundle
}

func TestMergeNodeModules(t *testing.T) {
	bundle := nitro2Bundle(t)
	installed := filepath.Join(t.TempDir(), "node_modules")
	// what npm's nested strategy installs: each package with its dependencies
	// under it
	write(t, filepath.Join(installed, "sharp", "package.json"), `{"name":"sharp","version":"0.33.5"}`)
	write(t, filepath.Join(installed, "sharp", "node_modules", "semver", "package.json"), `{"name":"semver","version":"7.6.3"}`)
	write(t, filepath.Join(installed, "@img", "colour", "package.json"), `{"name":"@img/colour","version":"1.0.0"}`)

	if err := mergeNodeModules(installed, filepath.Join(bundle, "node_modules"), []string{"sharp", "@img/colour"}); err != nil {
		t.Fatal(err)
	}

	// the bundle's own files stay as they are
	if got := read(t, filepath.Join(bundle, "package.json")); got != `{"name":"app-prod","type":"module","dependencies":{"vinxi":"0.5.11"}}` {
		t.Errorf("the bundle's package.json changed: %s", got)
	}
	if got := read(t, filepath.Join(bundle, "node_modules", "vinxi", "package.json")); got != `{"name":"vinxi","version":"0.5.11"}` {
		t.Errorf("a traced package changed: %s", got)
	}
	// a dependency of the installed package doesn't replace the bundle's own
	if got := read(t, filepath.Join(bundle, "node_modules", "semver", "package.json")); got != `{"name":"semver","version":"6.3.1"}` {
		t.Errorf("the bundle's semver changed: %s", got)
	}
	// the installed packages replace the ones of the same name, with their
	// dependencies under them
	if got := read(t, filepath.Join(bundle, "node_modules", "sharp", "package.json")); got != `{"name":"sharp","version":"0.33.5"}` {
		t.Errorf("sharp wasn't replaced: %s", got)
	}
	if got := read(t, filepath.Join(bundle, "node_modules", "sharp", "node_modules", "semver", "package.json")); got != `{"name":"semver","version":"7.6.3"}` {
		t.Errorf("sharp's own semver is missing: %s", got)
	}
	if got := read(t, filepath.Join(bundle, "node_modules", "@img", "colour", "package.json")); got != `{"name":"@img/colour","version":"1.0.0"}` {
		t.Errorf("a scoped package is missing: %s", got)
	}
}

func TestMergeNodeModulesFailsForAPackageNpmDidNotInstall(t *testing.T) {
	bundle := nitro2Bundle(t)
	if err := mergeNodeModules(filepath.Join(t.TempDir(), "node_modules"), filepath.Join(bundle, "node_modules"), []string{"sharp"}); err == nil {
		t.Error("want an error")
	}
}

func TestMergeNodeModulesKeepsPeerDependencies(t *testing.T) {
	bundle := nitro2Bundle(t)
	installed := filepath.Join(t.TempDir(), "node_modules")
	// npm's nested strategy doesn't nest peer dependencies: react-dom's react,
	// and a scoped one, stay at the top
	write(t, filepath.Join(installed, "react-dom", "package.json"), `{"name":"react-dom","version":"19.0.0"}`)
	write(t, filepath.Join(installed, "react", "package.json"), `{"name":"react","version":"19.0.0"}`)
	write(t, filepath.Join(installed, "@opentelemetry", "api", "package.json"), `{"name":"@opentelemetry/api","version":"1.9.0"}`)
	write(t, filepath.Join(installed, "semver", "package.json"), `{"name":"semver","version":"7.6.3"}`)
	write(t, filepath.Join(installed, ".package-lock.json"), `{}`)

	if err := mergeNodeModules(installed, filepath.Join(bundle, "node_modules"), []string{"react-dom"}); err != nil {
		t.Fatal(err)
	}
	for file, want := range map[string]string{
		"react-dom/package.json":          `{"name":"react-dom","version":"19.0.0"}`,
		"react/package.json":              `{"name":"react","version":"19.0.0"}`,
		"@opentelemetry/api/package.json": `{"name":"@opentelemetry/api","version":"1.9.0"}`,
		// one the bundle has stays the bundle's
		"semver/package.json": `{"name":"semver","version":"6.3.1"}`,
	} {
		if got := read(t, filepath.Join(bundle, "node_modules", filepath.FromSlash(file))); got != want {
			t.Errorf("%s: %s, want %s", file, got, want)
		}
	}
	if _, err := os.Stat(filepath.Join(bundle, "node_modules", ".package-lock.json")); err == nil {
		t.Error("npm's .package-lock.json was moved in")
	}
}

// fakeNpm puts an npm on PATH that writes what `npm install` would, from the
// package.json in its folder, and records its arguments and that package.json:
// each dependency with a dependency nested under it, and react at the top as a
// peer dependency.
func fakeNpm(t *testing.T) (args string, pkg string) {
	t.Helper()
	bin := t.TempDir()
	log := t.TempDir()
	args = filepath.Join(log, "args")
	pkg = filepath.Join(log, "package.json")
	write(t, filepath.Join(bin, "npm"), `#!/bin/sh
echo "$@" > "`+args+`"
cp package.json "`+pkg+`"
for dep in $(sed -e 's/.*"dependencies":{//' -e 's/}.*//' -e 's/"\([^"]*\)":"[^"]*"/\1/g' -e 's/,/ /g' package.json); do
  mkdir -p "node_modules/$dep/node_modules/dep-of-$dep"
  echo '{"name":"'$dep'"}' > "node_modules/$dep/package.json"
  echo '{"name":"dep-of-'$dep'"}' > "node_modules/$dep/node_modules/dep-of-$dep/package.json"
done
mkdir -p node_modules/react
echo '{"name":"react"}' > node_modules/react/package.json
`)
	if err := os.Chmod(filepath.Join(bin, "npm"), 0755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
	return args, pkg
}

// A site in a monorepo: the project root pins one version, the site another,
// and the site's build output is the bundle
func site(t *testing.T) (root string, bundle string) {
	root = t.TempDir()
	write(t, filepath.Join(root, "sst.config.ts"), "")
	write(t, filepath.Join(root, "package.json"), `{"dependencies":{"react-dom":"18.0.0"}}`)
	write(t, filepath.Join(root, "packages", "web", "package.json"), `{"dependencies":{"react-dom":"19.0.0"}}`)
	bundle = filepath.Join(root, "packages", "web", ".output", "server")
	write(t, filepath.Join(bundle, "index.mjs"), "export const handler = () => {}")
	write(t, filepath.Join(bundle, "package.json"), `{"name":"web-prod","dependencies":{"vinxi":"0.5.11"}}`)
	write(t, filepath.Join(bundle, "node_modules", "vinxi", "package.json"), `{"name":"vinxi"}`)
	if err := os.Symlink("vinxi", filepath.Join(bundle, "node_modules", "vinxi-link")); err != nil {
		t.Fatal(err)
	}
	return root, bundle
}

func TestInstallIntoACopyOfTheBundle(t *testing.T) {
	args, pkg := fakeNpm(t)
	root, bundle := site(t)
	properties, _ := json.Marshal(map[string]any{"install": map[string]string{"react-dom": "*"}, "architecture": "arm64"})
	input := &runtime.BuildInput{
		CfgPath:    filepath.Join(root, "sst.config.ts"),
		FunctionID: "WebServerUseast1",
		Bundle:     bundle,
		Properties: properties,
	}
	out, err := New("dev").Install(context.Background(), input)
	if err != nil {
		t.Fatal(err)
	}
	if out != input.Out() || out == bundle {
		t.Fatalf("packaged %v, want the function's own folder %v", out, input.Out())
	}

	// npm ran with the nested strategy, for the function's architecture, and
	// the version came from the site's package.json, not the project root's
	got := read(t, args)
	for _, want := range []string{"install", "--install-strategy=nested", "--os=linux", "--cpu=arm64"} {
		if !strings.Contains(got, want) {
			t.Errorf("npm args %q don't have %q", got, want)
		}
	}
	if got := read(t, pkg); !strings.Contains(got, `"react-dom":"19.0.0"`) {
		t.Errorf("npm installed from %s, want react-dom 19.0.0 from the site's package.json", got)
	}

	// the copy has the bundle, the installed package with its own dependency,
	// and the peer dependency
	for _, file := range []string{
		"index.mjs",
		"node_modules/vinxi/package.json",
		"node_modules/react-dom/package.json",
		"node_modules/react-dom/node_modules/dep-of-react-dom/package.json",
		"node_modules/react/package.json",
	} {
		if _, err := os.Stat(filepath.Join(out, filepath.FromSlash(file))); err != nil {
			t.Errorf("the copy is missing %s", file)
		}
	}
	if got := read(t, filepath.Join(out, "package.json")); got != `{"name":"web-prod","dependencies":{"vinxi":"0.5.11"}}` {
		t.Errorf("the copy's package.json changed: %s", got)
	}
	if target, err := os.Readlink(filepath.Join(out, "node_modules", "vinxi-link")); err != nil || target != "vinxi" {
		t.Errorf("a symlink wasn't kept: %v %v", target, err)
	}

	// the bundle itself is as it was
	for _, file := range []string{"node_modules/react-dom", "node_modules/react"} {
		if _, err := os.Stat(filepath.Join(bundle, filepath.FromSlash(file))); err == nil {
			t.Errorf("the bundle got %s", file)
		}
	}
}

func TestInstallReportsNpmsOutput(t *testing.T) {
	bin := t.TempDir()
	write(t, filepath.Join(bin, "npm"), "#!/bin/sh\necho 'npm error 404 Not Found - GET https://registry.npmjs.org/no-such-package' >&2\nexit 1\n")
	if err := os.Chmod(filepath.Join(bin, "npm"), 0755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
	root, bundle := site(t)
	properties, _ := json.Marshal(map[string]any{"install": map[string]string{"no-such-package": "*"}})
	_, err := New("dev").Install(context.Background(), &runtime.BuildInput{
		CfgPath:    filepath.Join(root, "sst.config.ts"),
		FunctionID: "Web",
		Bundle:     bundle,
		Properties: properties,
	})
	if err == nil || !strings.Contains(err.Error(), "404 Not Found") {
		t.Errorf("want npm's output in the error, got %v", err)
	}
}

func TestInstallLeavesABundleAloneInDev(t *testing.T) {
	bundle := nitro2Bundle(t)
	root := t.TempDir()
	write(t, filepath.Join(root, "sst.config.ts"), "")
	properties, _ := json.Marshal(map[string]any{"install": map[string]string{"sharp": "*"}})
	out, err := New("dev").Install(context.Background(), &runtime.BuildInput{
		CfgPath:    filepath.Join(root, "sst.config.ts"),
		FunctionID: "Fn",
		Bundle:     bundle,
		Dev:        true,
		Properties: properties,
	})
	if err != nil {
		t.Fatal(err)
	}
	if out != "" {
		t.Errorf("sst dev packaged %v, want the bundle as it is", out)
	}
	if got := read(t, filepath.Join(bundle, "node_modules", "sharp", "package.json")); got != `{"name":"sharp","version":"0.32.0"}` {
		t.Errorf("sst dev installed into the bundle: %s", got)
	}
}
