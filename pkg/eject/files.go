package eject

import (
	"crypto/sha256"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/pulumi/pulumi/sdk/v3/go/common/resource/archive"
)

// The folders SST's parts take, like the code of a Router's edge signing
// function, which is in SST's platform.

// folder is a folder one of an SST app's parts takes, copied beside the
// module, as a checkout doesn't have .sst. The copy has the content the state
// has the hash of, which is what Pulumi compares, so nothing changes.
func (g *generator) folder(value map[string]any, at valueAt) (expr, error) {
	path, _ := value["path"].(string)
	hash, _ := value["hash"].(string)
	if path == "" || hash == "" {
		return nil, fmt.Errorf("%s takes a file at %s, which sst eject doesn't write yet.", at.r.name(), at.where())
	}
	from := g.findFolder(path, hash)
	if from == "" {
		return nil, fmt.Errorf("%s takes the folder %s at %s, which isn't there now, or has changed since the %q stage was deployed. Deploy the stage with this version of SST, then eject.", at.r.name(), path, at.where(), g.plan.Name)
	}
	// Two folders of one name are told apart by their content
	to := FilesFolder + "/" + filepath.Base(from) + "-" + hash[:min(8, len(hash))]
	files, err := filesIn(from)
	if err != nil {
		return nil, err
	}
	for _, rel := range files {
		file := CopiedFile{Path: to + "/" + filepath.ToSlash(rel), From: filepath.Join(from, rel)}
		data, err := os.ReadFile(file.From)
		if err != nil {
			return nil, err
		}
		file.Sum = fmt.Sprintf("%x", sha256.Sum256(data))
		if !slices.ContainsFunc(g.shared.files, func(f CopiedFile) bool { return f.Path == file.Path }) {
			g.shared.files = append(g.shared.files, file)
		}
	}
	return raw("new pulumi.asset.FileArchive(" + g.projectPath(to).ts("") + ")"), nil
}

// findFolder is where the folder the state has at path is here, with the
// content it has the hash of, or "": there, or in this app's copy of SST's
// platform, when another machine, like CI, deployed the stage
func (g *generator) findFolder(path, hash string) string {
	var places []string
	if filepath.IsAbs(path) {
		places = append(places, path)
	}
	const platform = "/.sst/platform/"
	slashed := strings.ReplaceAll(path, `\`, "/")
	if i := strings.LastIndex(slashed, platform); i >= 0 && g.shared.opts.Root != "" {
		places = append(places, filepath.Join(g.shared.opts.Root, filepath.FromSlash(slashed[i:])))
	}
	for _, place := range places {
		if info, err := os.Stat(place); err != nil || !info.IsDir() {
			continue
		}
		if found, err := archive.FromPath(place); err == nil && found.Hash == hash {
			return place
		}
	}
	return ""
}

// filesIn are the files Pulumi puts in an archive of a folder, from it
func filesIn(dir string) ([]string, error) {
	var files []string
	err := filepath.WalkDir(dir, func(path string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if entry.Name() == ".pulumi" {
			if entry.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		// A link to a file is the file, and one to a folder is left out
		if info, err := os.Stat(path); err != nil || info.IsDir() {
			return err
		}
		rel, err := filepath.Rel(dir, path)
		files = append(files, rel)
		return err
	})
	return files, err
}
