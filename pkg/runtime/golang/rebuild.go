package golang

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"path"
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
	// patterns of what each of those packages embeds, by its folder
	embeds map[string][]string
	// go.mod of the module and of the ones it replaces with a folder, and the
	// workspace's go.work and go.work.sum
	gomods map[string]bool
}

// uses is whether a change to the file can change the function.
func (s *sources) uses(file string) bool {
	if s.gomods[file] || file == filepath.Join(s.root, "go.mod") || file == filepath.Join(s.root, "go.sum") {
		return true
	}
	for dir, patterns := range s.embeds {
		if embeds(dir, patterns, file) {
			return true
		}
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

// embeds is whether a package in dir embeds the file, new ones included. A
// folder that matches a pattern is embedded with what's in it.
func embeds(dir string, patterns []string, file string) bool {
	rel, err := filepath.Rel(dir, file)
	if err != nil || !filepath.IsLocal(rel) {
		return false
	}
	for _, pattern := range patterns {
		pattern = strings.TrimPrefix(pattern, "all:")
		for name := filepath.ToSlash(rel); name != "."; name = path.Dir(name) {
			if ok, _ := path.Match(pattern, name); ok {
				return true
			}
		}
	}
	return false
}

// findSources asks `go list` what the package at src, from root, imports. It's
// what Node.js gets from esbuild's metafile. Packages of other modules are left
// out, as the module cache doesn't change, but not those replaced by a folder.
func findSources(ctx context.Context, root string, src string, env []string) (*sources, error) {
	cmd := process.CommandContext(ctx, "go", "list", "-deps", "-json=Dir,Standard,Module,EmbedPatterns", src)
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
	// a workspace changes what's built too
	work := process.CommandContext(ctx, "go", "env", "GOWORK")
	work.Dir = root
	work.Env = cmd.Env
	if out, err := work.Output(); err == nil {
		if path := strings.TrimSpace(string(out)); path != "" && path != "off" {
			result.gomods[path] = true
			result.gomods[path+".sum"] = true
		}
	}
	return result, nil
}

func readSources(r io.Reader, root string) (*sources, error) {
	result := &sources{root: root, dirs: map[string]bool{}, embeds: map[string][]string{}, gomods: map[string]bool{}}
	for dec := json.NewDecoder(r); ; {
		var pkg struct {
			Dir      string
			Standard bool
			Module   *struct {
				Version, GoMod string
				Replace        *struct{ Version string }
			}
			EmbedPatterns []string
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
		if len(pkg.EmbedPatterns) > 0 {
			result.embeds[pkg.Dir] = pkg.EmbedPatterns
		}
		if pkg.Module != nil && pkg.Module.GoMod != "" {
			result.gomods[pkg.Module.GoMod] = true
		}
	}
}

// remember keeps what a build for sst dev was built from. When it isn't known,
// as after a build that failed, a change to any Go file of the module builds the
// function again.
func (r *Runtime) remember(ctx context.Context, functionID string, root string, src string, env []string, built bool) {
	found := &sources{root: root}
	if built {
		var err error
		if found, err = findSources(ctx, root, src, env); err != nil {
			slog.Warn("couldn't find what the function imports", "functionID", functionID, "err", err)
			found = &sources{root: root}
		}
	}
	r.sourcesMut.Lock()
	r.sources[functionID] = found
	r.sourcesMut.Unlock()
}
