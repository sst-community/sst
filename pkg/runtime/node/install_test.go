package node

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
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

func TestInstallLeavesABundleAloneInDev(t *testing.T) {
	bundle := nitro2Bundle(t)
	root := t.TempDir()
	write(t, filepath.Join(root, "sst.config.ts"), "")
	properties, _ := json.Marshal(map[string]any{"install": map[string]string{"sharp": "*"}})
	err := New("dev").Install(context.Background(), &runtime.BuildInput{
		CfgPath:    filepath.Join(root, "sst.config.ts"),
		FunctionID: "Fn",
		Bundle:     bundle,
		Dev:        true,
		Properties: properties,
	})
	if err != nil {
		t.Fatal(err)
	}
	if got := read(t, filepath.Join(bundle, "node_modules", "sharp", "package.json")); got != `{"name":"sharp","version":"0.32.0"}` {
		t.Errorf("sst dev installed into the bundle: %s", got)
	}
}
