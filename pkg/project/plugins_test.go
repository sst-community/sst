package project

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestPluginsIn(t *testing.T) {
	dir := t.TempDir()
	write := func(name, pkg string) {
		require.NoError(t, os.MkdirAll(filepath.Join(dir, name), 0755))
		require.NoError(t, os.WriteFile(filepath.Join(dir, name, "package.json"), []byte(pkg), 0644))
	}
	write("@pulumi/aws", `{"name": "@pulumi/aws", "version": "7.48.0", "pulumi": {"resource": true, "name": "aws", "version": "7.48.0"}}`)
	write("@pulumiverse/vercel", `{"name": "@pulumiverse/vercel", "version": "4.6.0", "pulumi": {"resource": true, "name": "vercel", "version": "4.6.0", "server": "github://api.github.com/pulumiverse"}}`)
	// Its name and version from the package's when its pulumi field has none
	write("@pulumi/random", `{"name": "@pulumi/random", "version": "4.21.2", "pulumi": {"resource": true}}`)
	write("plain-provider", `{"name": "plain-provider", "version": "1.0.0", "pulumi": {"resource": true, "name": "plain"}}`)
	// Not providers
	write("@pulumi/pulumi", `{"name": "@pulumi/pulumi", "version": "3.267.0", "pulumi": {"comment": "deployment-time only"}}`)
	write("esbuild", `{"name": "esbuild", "version": "0.21.5"}`)
	require.NoError(t, os.MkdirAll(filepath.Join(dir, ".bin"), 0755))

	assert.ElementsMatch(t, []plugin{
		{Name: "aws", Version: "7.48.0"},
		{Name: "vercel", Version: "4.6.0", Server: "github://api.github.com/pulumiverse"},
		{Name: "random", Version: "4.21.2"},
		{Name: "plain", Version: "1.0.0"},
	}, pluginsIn(dir))
	assert.Empty(t, pluginsIn(filepath.Join(dir, "missing")))
}

func TestPluginInstalled(t *testing.T) {
	home := t.TempDir()
	require.NoError(t, os.MkdirAll(filepath.Join(home, "plugins", "resource-aws-v7.48.0"), 0755))
	assert.True(t, plugin{Name: "aws", Version: "7.48.0"}.installed(home))
	assert.True(t, plugin{Name: "aws", Version: "v7.48.0"}.installed(home))
	assert.False(t, plugin{Name: "aws", Version: "7.49.0"}.installed(home))
	assert.False(t, plugin{Name: "random", Version: "4.21.2"}.installed(home))

	// An install stopped partway
	require.NoError(t, os.MkdirAll(filepath.Join(home, "plugins", "resource-tls-v5.6.1"), 0755))
	require.NoError(t, os.WriteFile(filepath.Join(home, "plugins", "resource-tls-v5.6.1.partial"), nil, 0644))
	assert.False(t, plugin{Name: "tls", Version: "5.6.1"}.installed(home))
}

// pulumiHomeWant is Pulumi's home, where it keeps its plugins: SST's folder in
// the user's cache folder, as the OS gives it.
func pulumiHomeWant(t *testing.T) string {
	cache, err := os.UserCacheDir()
	require.NoError(t, err)
	return filepath.Join(cache, "sst")
}

// The program's Pulumi and the install of the plugins before it use the same
// home, the cache folder, so the plugins the CLI installs are the ones the
// engine finds.
func TestPulumiHomeIsCacheDir(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("the fake pulumi is a shell script")
	}
	want := pulumiHomeWant(t)

	p := sst5(&Project{app: &App{Name: "my-app", Stage: "dev"}})
	env := p.programEnv(nil, "p", "w", nil, nil, "")
	assert.Equal(t, want, lookupEnv(env, "PULUMI_HOME"), "the program's PULUMI_HOME")

	// A fake pulumi that writes down the home it was given
	root := t.TempDir()
	write := func(path, text string, mode os.FileMode) {
		require.NoError(t, os.MkdirAll(filepath.Dir(path), 0755))
		require.NoError(t, os.WriteFile(path, []byte(text), mode))
	}
	got := filepath.Join(root, "home.txt")
	pulumi := filepath.Join(root, "pulumi")
	write(pulumi, "#!/bin/sh\nprintf %s \"$PULUMI_HOME\" > '"+got+"'\n", 0755)
	write(filepath.Join(root, ".sst", "platform", "node_modules", "@test", "never-installed", "package.json"),
		`{"name": "@test/never-installed", "version": "0.0.1", "pulumi": {"resource": true, "name": "sst-never-installed"}}`, 0644)

	(&Project{root: root}).installPlugins(context.Background(), pulumi)
	home, err := os.ReadFile(got)
	require.NoError(t, err)
	assert.Equal(t, want, string(home), "the plugin install's PULUMI_HOME")
}

// The cache folder is $XDG_CACHE_HOME's when it is set
func TestPulumiHomeFollowsXDGCacheHome(t *testing.T) {
	if runtime.GOOS == "windows" || runtime.GOOS == "darwin" {
		t.Skip("XDG_CACHE_HOME is read on Linux and the other Unix systems")
	}
	if os.Getenv("SST_TEST_XDG_CHILD") != "" {
		t.Skip("in the child")
	}
	cache := t.TempDir()
	cmd := exec.Command(os.Args[0], "-test.run=^TestPulumiHomeIsCacheDir$", "-test.count=1")
	cmd.Env = append(os.Environ(), "XDG_CACHE_HOME="+cache, "SST_TEST_XDG_CHILD=1")
	out, err := cmd.CombinedOutput()
	require.NoError(t, err, string(out))
	info, err := os.Stat(filepath.Join(cache, "sst"))
	require.NoError(t, err, "the folder is made in XDG_CACHE_HOME")
	assert.True(t, info.IsDir())
}
