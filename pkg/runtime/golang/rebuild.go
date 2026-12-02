package golang

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"path/filepath"
	"strings"

	"github.com/sst/sst/v3/pkg/process"
)

// sources are what a function is built from, for ShouldRebuild.
type sources struct {
	// the go.mod's folder
	root string
	// folders of the packages it imports, nil when they aren't known
	dirs map[string]bool
	// files they embed
	files map[string]bool
}

// uses is whether a change to the file can change the function.
func (s *sources) uses(file string) bool {
	if s.files[file] || file == filepath.Join(s.root, "go.mod") || file == filepath.Join(s.root, "go.sum") {
		return true
	}
	if !strings.HasSuffix(file, ".go") {
		return false
	}
	if s.dirs == nil {
		rel, err := filepath.Rel(s.root, file)
		return err == nil && !strings.HasPrefix(rel, "..")
	}
	return s.dirs[filepath.Dir(file)] && !strings.HasSuffix(file, "_test.go")
}

// findSources asks `go list` what the package at src, from root, imports. It's
// what Node.js gets from esbuild's metafile. Packages of other modules are left
// out, as the module cache doesn't change, but not those replaced by a folder.
func findSources(ctx context.Context, root string, src string, env []string) (*sources, error) {
	cmd := process.CommandContext(ctx, "go", "list", "-deps", "-json=Dir,Standard,Module,EmbedFiles", src)
	cmd.Dir = root
	// Go uses PWD for its paths when it's the folder it runs in. The watcher
	// reports the paths below the project's, which can be a link.
	cmd.Env = append(env, "PWD="+root)
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	result, err := readSources(stdout, root)
	if err != nil {
		// nothing reads the rest
		_ = process.Kill(cmd.Process)
		_ = cmd.Wait()
		return nil, err
	}
	if err := cmd.Wait(); err != nil {
		return nil, err
	}
	return result, nil
}

func readSources(r io.Reader, root string) (*sources, error) {
	result := &sources{root: root, dirs: map[string]bool{}, files: map[string]bool{}}
	for dec := json.NewDecoder(r); ; {
		var pkg struct {
			Dir      string
			Standard bool
			Module   *struct {
				Version string
				Replace *struct{ Version string }
			}
			EmbedFiles []string
		}
		if err := dec.Decode(&pkg); err == io.EOF {
			return result, nil
		} else if err != nil {
			return nil, err
		}
		if pkg.Standard {
			continue
		}
		versioned := pkg.Module != nil && pkg.Module.Version != ""
		if versioned && pkg.Module.Replace != nil {
			versioned = pkg.Module.Replace.Version != ""
		}
		// vendored packages have a version too, and are in the project
		if rel, err := filepath.Rel(root, pkg.Dir); versioned && (err != nil || strings.HasPrefix(rel, "..")) {
			continue
		}
		result.dirs[pkg.Dir] = true
		for _, name := range pkg.EmbedFiles {
			result.files[filepath.Join(pkg.Dir, name)] = true
		}
	}
}

// remember keeps what a build for sst dev was built from. When it isn't known,
// a change to any Go file of the module builds the function again.
func (r *Runtime) remember(ctx context.Context, functionID string, root string, src string, env []string) {
	found, err := findSources(ctx, root, src, env)
	if err != nil {
		slog.Warn("couldn't find what the function imports", "functionID", functionID, "err", err)
		found = &sources{root: root}
	}
	r.sourcesMut.Lock()
	r.sources[functionID] = found
	r.sourcesMut.Unlock()
}
