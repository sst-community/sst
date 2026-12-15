package runtime_test

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/sst/sst/v3/pkg/runtime"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

type mockRuntime struct {
	matchFn func(string) bool
}

func (m *mockRuntime) Match(r string) bool {
	return m.matchFn(r)
}
func (m *mockRuntime) Build(ctx context.Context, input *runtime.BuildInput) (*runtime.BuildOutput, error) {
	return nil, nil
}
func (m *mockRuntime) Run(ctx context.Context, input *runtime.RunInput) (runtime.Worker, error) {
	return nil, nil
}
func (m *mockRuntime) ShouldRebuild(functionID string, path string) bool {
	return false
}
func (m *mockRuntime) ValidateHandler(input *runtime.BuildInput) error {
	return nil
}
func (m *mockRuntime) Install(ctx context.Context, input *runtime.BuildInput) (string, error) {
	return "", nil
}

// outputRuntime returns a build output, like a real runtime does
type outputRuntime struct{ mockRuntime }

func (m *outputRuntime) Build(ctx context.Context, input *runtime.BuildInput) (*runtime.BuildOutput, error) {
	return &runtime.BuildOutput{Out: input.Out(), Handler: input.Handler}, nil
}

func TestBuildInputOut(t *testing.T) {
	cfgPath := filepath.Join("/project", "sst.config.ts")
	workingDir := filepath.Join("/project", ".sst")

	t.Run("dev mode", func(t *testing.T) {
		input := &runtime.BuildInput{
			CfgPath:    cfgPath,
			Dev:        true,
			FunctionID: "myFunc",
		}
		expected := filepath.Join(workingDir, "artifacts", "myFunc-dev")
		assert.Equal(t, expected, input.Out())
	})

	t.Run("prod mode", func(t *testing.T) {
		input := &runtime.BuildInput{
			CfgPath:    cfgPath,
			Dev:        false,
			FunctionID: "myFunc",
		}
		expected := filepath.Join(workingDir, "artifacts", "myFunc-src")
		assert.Equal(t, expected, input.Out())
	})
}

func TestCollectionBuildCustomBundle(t *testing.T) {
	projectDir := t.TempDir()
	absoluteBundle := filepath.Join(t.TempDir(), "dist")
	tests := []struct {
		name   string
		bundle string
		want   string
	}{
		{
			name:   "relative path",
			bundle: "./dist",
			want:   filepath.Join(projectDir, "dist"),
		},
		{
			name:   "absolute path",
			bundle: absoluteBundle,
			want:   absoluteBundle,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			input := &runtime.BuildInput{
				CfgPath: filepath.Join(projectDir, "sst.config.ts"),
				Bundle:  tt.bundle,
				Handler: "lambda.handler",
				Runtime: "nodejs",
			}

			mr := &mockRuntime{matchFn: func(r string) bool { return r == "nodejs" }}
			result, err := runtime.NewCollection(input.CfgPath, mr).Build(context.Background(), input)
			require.NoError(t, err)
			assert.Equal(t, tt.want, result.Out)
			assert.True(t, filepath.IsAbs(result.Out))
			assert.Equal(t, filepath.Join(tt.want, "lambda.handler"), filepath.Join(result.Out, result.Handler))
		})
	}
}

// refusingRuntime finds no handler
type refusingRuntime struct{ mockRuntime }

func (m *refusingRuntime) ValidateHandler(input *runtime.BuildInput) error {
	return errors.New("no handler")
}

// A function with its own bundle is checked as the runtime that builds it
// checks it: as Node.js for a Node.js function, and not at all for one its
// commands build, whose handler only they know
func TestCollectionBuildBundleChecksAsItsBuilder(t *testing.T) {
	cfgPath := filepath.Join(t.TempDir(), "sst.config.ts")
	node := &refusingRuntime{mockRuntime{matchFn: func(r string) bool { return r == "nodejs24.x" }}}
	collection := runtime.NewCollection(cfgPath, node)

	_, err := collection.Build(context.Background(), &runtime.BuildInput{CfgPath: cfgPath, FunctionID: "Api", Bundle: "./dist", Handler: "index.handler", Runtime: "nodejs24.x"})
	assert.ErrorContains(t, err, "no handler")

	commands := &runtime.CommandSettings{}
	commands.Dev.Command = "node index.mjs"
	_, err = collection.Build(context.Background(), &runtime.BuildInput{CfgPath: cfgPath, FunctionID: "Own", Bundle: "./dist", Handler: "index.handler", Runtime: "nodejs24.x", Commands: commands})
	assert.NoError(t, err)
}

// recordingRuntime records whether Install ran, so a test can assert the prebuilt-bundle
// path installs a runtime's extra packages (nodejs.install) where Build would have.
type recordingRuntime struct {
	outputRuntime
	installed bool
	// the folder Install says to package, "" for the bundle itself
	copy string
}

func (m *recordingRuntime) Install(ctx context.Context, input *runtime.BuildInput) (string, error) {
	m.installed = true
	return m.copy, nil
}

func TestCollectionBuildBundleInstalls(t *testing.T) {
	cfgPath := filepath.Join(t.TempDir(), "sst.config.ts")
	newRecorder := func() *recordingRuntime {
		return &recordingRuntime{
			outputRuntime: outputRuntime{
				mockRuntime: mockRuntime{matchFn: func(r string) bool { return r == "nodejs24.x" }},
			},
		}
	}

	t.Run("prebuilt bundle installs", func(t *testing.T) {
		rr := newRecorder()
		c := runtime.NewCollection(cfgPath, rr)

		_, err := c.Build(context.Background(), &runtime.BuildInput{CfgPath: cfgPath, FunctionID: "Api", Bundle: "./dist", Handler: "index.handler", Runtime: "nodejs24.x"})
		require.NoError(t, err)
		assert.True(t, rr.installed, "Install should run for a prebuilt bundle")
	})

	t.Run("prebuilt bundle is packaged from the copy Install made", func(t *testing.T) {
		rr := newRecorder()
		rr.copy = filepath.Join(t.TempDir(), "Api-src")
		c := runtime.NewCollection(cfgPath, rr)

		out, err := c.Build(context.Background(), &runtime.BuildInput{CfgPath: cfgPath, FunctionID: "Api", Bundle: "./dist", Handler: "index.handler", Runtime: "nodejs24.x"})
		require.NoError(t, err)
		assert.Equal(t, rr.copy, out.Out)
	})

	t.Run("prebuilt bundle with nothing to install is packaged as it is", func(t *testing.T) {
		rr := newRecorder()
		c := runtime.NewCollection(cfgPath, rr)

		out, err := c.Build(context.Background(), &runtime.BuildInput{CfgPath: cfgPath, FunctionID: "Api", Bundle: "./dist", Handler: "index.handler", Runtime: "nodejs24.x"})
		require.NoError(t, err)
		assert.Equal(t, filepath.Join(filepath.Dir(cfgPath), "dist"), out.Out)
	})

	t.Run("source build does not install separately", func(t *testing.T) {
		rr := newRecorder()
		c := runtime.NewCollection(cfgPath, rr)

		_, err := c.Build(context.Background(), &runtime.BuildInput{CfgPath: cfgPath, FunctionID: "Api", Handler: "index.handler", Runtime: "nodejs24.x"})
		require.NoError(t, err)
		assert.False(t, rr.installed, "Install should not run for a source build; Build handles it")
	})
}

func TestCollectionRuntime(t *testing.T) {
	t.Run("matching runtime found", func(t *testing.T) {
		mr := &mockRuntime{matchFn: func(r string) bool { return r == "nodejs" }}
		c := runtime.NewCollection("cfg", mr)

		rt, ok := c.Runtime("nodejs")
		require.True(t, ok)
		assert.Equal(t, mr, rt)
	})

	t.Run("no match", func(t *testing.T) {
		mr := &mockRuntime{matchFn: func(r string) bool { return false }}
		c := runtime.NewCollection("cfg", mr)

		_, ok := c.Runtime("python")
		assert.False(t, ok)
	})

	t.Run("empty collection", func(t *testing.T) {
		c := runtime.NewCollection("cfg")

		_, ok := c.Runtime("anything")
		assert.False(t, ok)
	})
}

func TestCollectionBuildEncryptedResourceFileWithBundle(t *testing.T) {
	// A 32-byte AES-256 key (all zeroes is fine for testing purposes).
	encryptionKey := base64.StdEncoding.EncodeToString(make([]byte, 32))

	t.Run("writes per-function subdirectory when bundle is set", func(t *testing.T) {
		bundleDir := t.TempDir()

		mr := &mockRuntime{matchFn: func(r string) bool { return r == "nodejs" }}
		c := runtime.NewCollection("cfg", mr)

		input := &runtime.BuildInput{
			FunctionID:    "my-function",
			Handler:       "index.handler",
			Bundle:        bundleDir,
			Runtime:       "nodejs",
			EncryptionKey: encryptionKey,
			Links:         map[string]json.RawMessage{},
		}

		_, err := c.Build(context.Background(), input)
		require.NoError(t, err)

		// Per-function file lives under .sst/<FunctionID>/ so concurrent
		// Build calls sharing the same bundle directory don't race, and the
		// uploaded zip for each function can exclude every sibling's subtree.
		perFunctionPath := filepath.Join(bundleDir, ".sst", "my-function", "resource.enc")
		_, err = os.Stat(perFunctionPath)
		assert.NoError(t, err, "expected %s to exist", perFunctionPath)

		// Default top-level filename is reserved for the non-bundle
		// (per-function artifact directory) path.
		defaultPath := filepath.Join(bundleDir, "resource.enc")
		_, err = os.Stat(defaultPath)
		assert.True(t, os.IsNotExist(err), "default resource.enc should not exist when bundle is set")
	})

	t.Run("distinct functions sharing a bundle write to distinct subdirs", func(t *testing.T) {
		bundleDir := t.TempDir()

		mr := &mockRuntime{matchFn: func(r string) bool { return r == "nodejs" }}
		c := runtime.NewCollection("cfg", mr)

		for _, id := range []string{"fn-a", "fn-b"} {
			input := &runtime.BuildInput{
				FunctionID:    id,
				Handler:       "index.handler",
				Bundle:        bundleDir,
				Runtime:       "nodejs",
				EncryptionKey: encryptionKey,
				Links:         map[string]json.RawMessage{},
			}
			_, err := c.Build(context.Background(), input)
			require.NoError(t, err)
		}

		for _, id := range []string{"fn-a", "fn-b"} {
			p := filepath.Join(bundleDir, ".sst", id, "resource.enc")
			_, err := os.Stat(p)
			assert.NoError(t, err, "expected %s to exist", p)
		}
	})

	t.Run("writes resource.enc at the root of the output when there is no bundle", func(t *testing.T) {
		projectDir := t.TempDir()
		mr := &outputRuntime{mockRuntime{matchFn: func(r string) bool { return r == "nodejs" }}}
		c := runtime.NewCollection(filepath.Join(projectDir, "sst.config.ts"), mr)

		input := &runtime.BuildInput{
			CfgPath:       filepath.Join(projectDir, "sst.config.ts"),
			FunctionID:    "my-function",
			Handler:       "index.handler",
			Runtime:       "nodejs",
			EncryptionKey: encryptionKey,
			Links:         map[string]json.RawMessage{},
		}
		out := input.Out()
		_, err := c.Build(context.Background(), input)
		require.NoError(t, err)
		_, err = os.Stat(filepath.Join(out, "resource.enc"))
		assert.NoError(t, err)
	})
}

func TestCollectionBuildKeepsOutputInDev(t *testing.T) {
	projectDir := t.TempDir()
	cfg := filepath.Join(projectDir, "sst.config.ts")
	mr := &outputRuntime{mockRuntime{matchFn: func(r string) bool { return r == "nodejs" }}}
	c := runtime.NewCollection(cfg, mr)

	input := func(dev bool) *runtime.BuildInput {
		return &runtime.BuildInput{
			CfgPath:    cfg,
			Dev:        dev,
			FunctionID: "my-function",
			Handler:    "index.handler",
			Runtime:    "nodejs",
		}
	}

	// a file a running worker still needs
	out := input(true).Out()
	require.NoError(t, os.MkdirAll(out, 0755))
	bundle := filepath.Join(out, "bundle.mjs")
	require.NoError(t, os.WriteFile(bundle, []byte("// bundle"), 0644))

	_, err := c.Build(context.Background(), input(true))
	require.NoError(t, err)
	_, err = os.Stat(bundle)
	assert.NoError(t, err, "a dev rebuild should leave the output folder alone")

	// a deploy build still starts from an empty folder
	deploy := input(false).Out()
	require.NoError(t, os.MkdirAll(deploy, 0755))
	stale := filepath.Join(deploy, "stale.mjs")
	require.NoError(t, os.WriteFile(stale, []byte("// stale"), 0644))
	_, err = c.Build(context.Background(), input(false))
	require.NoError(t, err)
	_, err = os.Stat(stale)
	assert.True(t, os.IsNotExist(err), "a deploy build should clear the output folder")
}

func TestCollectionBuildDevRelinksCopyFiles(t *testing.T) {
	projectDir := t.TempDir()
	cfg := filepath.Join(projectDir, "sst.config.ts")
	first := filepath.Join(projectDir, "first.txt")
	second := filepath.Join(projectDir, "second.txt")
	require.NoError(t, os.WriteFile(first, []byte("1"), 0644))
	require.NoError(t, os.WriteFile(second, []byte("2"), 0644))

	mr := &outputRuntime{mockRuntime{matchFn: func(r string) bool { return r == "nodejs" }}}
	c := runtime.NewCollection(cfg, mr)
	build := func(from string) *runtime.BuildInput {
		return &runtime.BuildInput{
			CfgPath:    cfg,
			Dev:        true,
			FunctionID: "my-function",
			Handler:    "index.handler",
			Runtime:    "nodejs",
			CopyFiles: []struct {
				From string `json:"from"`
				To   string `json:"to"`
			}{{From: from, To: "data.txt"}},
		}
	}

	input := build(first)
	_, err := c.Build(context.Background(), input)
	require.NoError(t, err)
	link := filepath.Join(input.Out(), "data.txt")
	target, err := os.Readlink(link)
	require.NoError(t, err)
	assert.Equal(t, first, target)

	// the same file again leaves the link alone, a different one replaces it
	_, err = c.Build(context.Background(), build(first))
	require.NoError(t, err)
	_, err = c.Build(context.Background(), build(second))
	require.NoError(t, err)
	target, err = os.Readlink(link)
	require.NoError(t, err)
	assert.Equal(t, second, target)
}

// envRuntime keeps the environment it's asked to run a worker with
type envRuntime struct {
	mockRuntime
	env []string
}

func (m *envRuntime) Run(ctx context.Context, input *runtime.RunInput) (runtime.Worker, error) {
	m.env = input.Env
	return nil, nil
}

// The stub sends no PATH and Lambda sets no HOME, so a worker gets this
// machine's. A HOME set in the function's environment reaches the worker and
// stays.
func TestCollectionRunGivesTheLocalPath(t *testing.T) {
	t.Setenv("PATH", "/local/bin:/usr/bin")
	t.Setenv("HOME", "/local/home")

	t.Run("the function's environment has none", func(t *testing.T) {
		r := &envRuntime{mockRuntime: mockRuntime{matchFn: func(string) bool { return true }}}
		c := runtime.NewCollection("cfg", r)
		_, err := c.Run(context.Background(), &runtime.RunInput{Runtime: "nodejs22.x", FunctionID: "Fn", Env: []string{"AWS_REGION=us-east-1"}})
		require.NoError(t, err)
		assert.Contains(t, r.env, "PATH=/local/bin:/usr/bin")
		assert.Contains(t, r.env, "HOME=/local/home")
		assert.Contains(t, r.env, "AWS_REGION=us-east-1")
		assert.Contains(t, r.env, "SST_DEV=true")
	})

	t.Run("the environment it's given sets them", func(t *testing.T) {
		r := &envRuntime{mockRuntime: mockRuntime{matchFn: func(string) bool { return true }}}
		c := runtime.NewCollection("cfg", r)
		_, err := c.Run(context.Background(), &runtime.RunInput{Runtime: "python3.12", FunctionID: "Fn", Env: []string{"PATH=/opt/tools", "HOME=/tmp"}})
		require.NoError(t, err)
		assert.Contains(t, r.env, "PATH=/opt/tools")
		assert.Contains(t, r.env, "HOME=/tmp")
		assert.NotContains(t, r.env, "PATH=/local/bin:/usr/bin")
		assert.NotContains(t, r.env, "HOME=/local/home")
	})
}
