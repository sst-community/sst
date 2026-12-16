package node

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	esbuild "github.com/evanw/esbuild/pkg/api"
	"github.com/sst/sst/v3/internal/fs"
	"github.com/sst/sst/v3/pkg/js"
	"github.com/sst/sst/v3/pkg/process"
	"github.com/sst/sst/v3/pkg/runtime"
	"gopkg.in/yaml.v3"
)

var forceExternal = []string{
	"sharp", "pg-native",
}

var targetMap = map[string]esbuild.Target{
	"nodejs26.x": esbuild.ES2024,
	"nodejs24.x": esbuild.ES2024,
	"nodejs22.x": esbuild.ES2023,
	"nodejs20.x": esbuild.ES2023,
	"nodejs18.x": esbuild.ES2022,
	"nodejs16.x": esbuild.ES2021,
	"nodejs14.x": esbuild.ES2020,
	"nodejs12.x": esbuild.ES2019,
}

func (r *Runtime) Build(ctx context.Context, input *runtime.BuildInput) (*runtime.BuildOutput, error) {
	log := slog.Default().With("service", "runtime.node").With("functionID", input.FunctionID)

	r.concurrency.Acquire(ctx, 1)
	defer r.concurrency.Release(1)
	start := time.Now()
	var properties NodeProperties
	json.Unmarshal(input.Properties, &properties)

	file, ok := r.getFile(input)
	if !ok {
		return nil, fmt.Errorf("handler not found: %v", input.Handler)
	}

	isESM := true
	extension := ".mjs"

	if properties.Format == "cjs" {
		isESM = false
		extension = ".cjs"
	}

	handler := "bundle" + filepath.Ext(input.Handler)
	target := filepath.Join(input.Out(), "bundle"+extension)
	log.Info("loader info", "loader", properties.Loader)

	loader := map[string]esbuild.Loader{}
	for key, value := range properties.Loader {
		mapped, ok := LoaderMap[value]
		if !ok {
			continue
		}
		loader[key] = mapped
	}

	plugins := []esbuild.Plugin{
		{
			Name: "sst-version-check",
			Setup: func(build esbuild.PluginBuild) {
				skipResolve := struct{}{}
				build.OnResolve(esbuild.OnResolveOptions{Filter: `^sst$`}, func(args esbuild.OnResolveArgs) (esbuild.OnResolveResult, error) {
					// avoid recursion
					if args.PluginData == skipResolve {
						return esbuild.OnResolveResult{}, nil
					}
					pkg := build.Resolve("sst", esbuild.ResolveOptions{
						ResolveDir: args.ResolveDir,
						Importer:   args.Importer,
						Kind:       args.Kind,
						With:       args.With,
						PluginName: "sst-version-check",
						PluginData: skipResolve,
						Namespace:  args.Namespace,
					})
					if pkg.Path != "" {
						path, err := fs.FindUp(pkg.Path, "package.json")
						if err != nil {
							return esbuild.OnResolveResult{}, err
						}
						var pkgjson js.PackageJson
						data, err := os.Open(path)
						if err != nil {
							return esbuild.OnResolveResult{}, err
						}
						err = json.NewDecoder(data).Decode(&pkgjson)
						if err != nil {
							return esbuild.OnResolveResult{}, err
						}
						if r.version != "dev" && pkgjson.Version != r.version {
							return esbuild.OnResolveResult{}, fmt.Errorf("The sst package your application is importing (%v) does not match the sst cli version (%v). Make sure the version of sst in package.json is correct across your entire repo.", pkgjson.Version, r.version)
						}
					}
					return esbuild.OnResolveResult{Path: pkg.Path}, nil
				})
			},
		},
	}
	if properties.Plugins != "" {
		// The script that runs them is in the platform's files, which a Pulumi
		// program has in the sst package
		plugins = append(plugins, plugin(properties.Plugins, filepath.Join(input.Platform(), "functions", "nodejs-runtime", "plugin.mjs")))
	}
	external := append(forceExternal, resolveInstallPackages(properties.Install)...)
	external = append(external, properties.ESBuild.External...)
	slog.Debug("esbuild options",
		"target", properties.ESBuild.Target,
		"sourcemap", strings.Trim(string(properties.ESBuild.Sourcemap), "\""),
		"keepNames", properties.ESBuild.KeepNames != nil && *properties.ESBuild.KeepNames,
		"define", properties.ESBuild.Define,
		"banner", properties.ESBuild.Banner,
		"external", properties.ESBuild.External,
		"mainFields", properties.ESBuild.MainFields,
		"conditions", properties.ESBuild.Conditions,
	)
	options := esbuild.BuildOptions{
		EntryPoints: []string{file},
		Platform:    esbuild.PlatformNode,
		External:    external,
		Loader:      loader,
		KeepNames:   properties.ESBuild.ResolveKeepNames(true),
		Bundle:      true,
		Splitting:   properties.Splitting,
		Metafile:    true,
		Outfile:     target,
		Plugins:     plugins,
		Sourcemap:   properties.ESBuild.ResolveSourcemap(esbuild.SourceMapLinked),
		Write:       true,
		Format:      esbuild.FormatESModule,
		Target:      properties.ESBuild.ResolveTarget(targetMap[input.Runtime]),
		MainFields:  properties.ESBuild.ResolveMainFields([]string{"module", "main"}),
		Conditions:  properties.ESBuild.ResolveConditions(nil),
		Banner: map[string]string{
			"js": strings.Join([]string{
				`import { createRequire as topLevelCreateRequire } from 'module';`,
				`const require = topLevelCreateRequire(import.meta.url);`,
				`import { fileURLToPath as topLevelFileUrlToPath, URL as topLevelURL } from "url"`,
				`const __filename = topLevelFileUrlToPath(import.meta.url)`,
				`const __dirname = topLevelFileUrlToPath(new topLevelURL(".", import.meta.url))`,
				properties.Banner,
			}, "\n"),
		},
		NodePaths: properties.ESBuild.NodePaths,
		Define:    properties.ESBuild.Define,
	}

	if !isESM {
		options.Format = esbuild.FormatCommonJS
		options.Banner["js"] = properties.Banner
		options.MainFields = properties.ESBuild.ResolveMainFields([]string{"main"})
	}

	if properties.Splitting {
		options.Outdir = filepath.Dir(target)
		options.OutExtension = map[string]string{
			".js": ".mjs",
		}
		options.Outfile = ""
		options.EntryNames = "bundle"
	}

	if !input.Dev {
		if properties.Minify {
			options.MinifyWhitespace = properties.Minify
			options.MinifySyntax = properties.Minify
			options.MinifyIdentifiers = properties.Minify
		}
		if properties.SourceMap != nil && *properties.SourceMap == false {
			options.Sourcemap = esbuild.SourceMapLinked
		}
	}

	var result esbuild.BuildResult

	slog.Debug("esbuild resolved options",
		"target", options.Target,
		"sourcemap", options.Sourcemap,
		"keepNames", options.KeepNames,
		"define", options.Define,
		"mainFields", options.MainFields,
		"conditions", options.Conditions,
	)
	log.Info("running esbuild")
	if !input.Dev {
		context, ctxErr := esbuild.Context(options)
		if ctxErr != nil {
			return nil, ctxErr
		}
		result = context.Rebuild()
		context.Dispose()
	}

	if input.Dev {
		// the options are made from these, so a change to any of them, as to the
		// function's config, needs a new context
		key := strings.Join([]string{input.Runtime, file, target, string(input.Properties)}, "\x00")
		buildContext, release, ctxErr := r.acquireContext(input.FunctionID, key, options)
		if ctxErr != nil {
			return nil, ctxErr
		}
		func() {
			// release even if the rebuild panics, or the context stays pinned
			defer release()
			result = buildContext.Rebuild()
		}()
		r.storeInputs(input.FunctionID, result.Metafile)
	}
	log.Info("esbuild finished")

	errors := []string{}
	for _, error := range result.Errors {
		text := error.Text
		if error.Location != nil {
			text = text + " " + error.Location.File + ":" + fmt.Sprint(error.Location.Line) + ":" + fmt.Sprint(error.Location.Column)
		}
		errors = append(errors, text)
	}
	for _, error := range result.Errors {
		log.Error("esbuild error", "error", error)
	}
	for _, warning := range result.Warnings {
		log.Error("esbuild error", "error", warning)
	}

	if input.Dev {
		nodeModules, err := fs.FindUp(file, "node_modules")
		if err == nil {
			link := filepath.Join(input.Out(), "node_modules")
			// a dev rebuild keeps the folder, so replace a link that points somewhere else
			if target, err := os.Readlink(link); err == nil && target != nodeModules {
				if err := os.Remove(link); err != nil {
					slog.Warn("could not replace the node_modules link", "path", link, "error", err)
				}
			}
			if err := os.Symlink(nodeModules, link); err != nil && !os.IsExist(err) {
				slog.Warn("could not link node_modules", "path", link, "error", err)
			}
		}
	}

	sourcemaps := []string{}
	if !input.Dev {
		if properties.SourceMap == nil {
			for _, file := range result.OutputFiles {
				if strings.HasSuffix(file.Path, ".map") {
					sourcemaps = append(sourcemaps, file.Path)
				}
			}
		}
		var metafile js.Metafile
		json.Unmarshal([]byte(result.Metafile), &metafile)

		installPackages := resolveInstallPackages(properties.Install)
		for _, pkg := range forceExternal {
			if slices.Contains(properties.ESBuild.External, pkg) {
				continue
			}
			for _, input := range metafile.Inputs {
				for _, imp := range input.Imports {
					if imp.Kind == "external" && imp.Path == pkg {
						installPackages = append(installPackages, pkg)
					}
				}
			}
		}

		if err := installNodeModules(log, input.Out(), filepath.Dir(file), installPackages, properties); err != nil {
			return nil, err
		}
	}

	return &runtime.BuildOutput{
		Handler:    handler,
		Errors:     errors,
		Sourcemaps: sourcemaps,
		Duration:   time.Since(start),
	}, nil
}

type catalogSource struct {
	Catalog  map[string]string            `json:"catalog" yaml:"catalog"`
	Catalogs map[string]map[string]string `json:"catalogs" yaml:"catalogs"`
}

type bunPackageJSON struct {
	Catalog    map[string]string            `json:"catalog"`
	Catalogs   map[string]map[string]string `json:"catalogs"`
	Workspaces json.RawMessage              `json:"workspaces"`
}

type bunWorkspaces struct {
	Catalog  map[string]string            `json:"catalog"`
	Catalogs map[string]map[string]string `json:"catalogs"`
}

// installNodeModules runs npm install for the given packages into out, resolving each
// package's version from the package.json at or above projectDir. It is used for both a
// source-built bundle and a prebuilt bundle (where esbuild never runs, so the install that
// lives alongside the esbuild step must be run separately).
func installNodeModules(log *slog.Logger, out string, projectDir string, installPackages []string, properties NodeProperties, extraArgs ...string) error {
	if len(installPackages) == 0 {
		return nil
	}
	log.Info("installing", "packages", installPackages)
	pkgPath, err := fs.FindUp(projectDir, "package.json")
	if err != nil {
		return err
	}
	f, err := os.Open(pkgPath)
	if err != nil {
		return err
	}
	defer f.Close()
	var parsed js.PackageJson
	if err := json.NewDecoder(f).Decode(&parsed); err != nil {
		return err
	}
	dependencies := map[string]string{}
	for _, pkg := range installPackages {
		version, err := resolveInstallVersion(pkg, properties.Install, filepath.Dir(pkgPath), parsed)
		if err != nil {
			return err
		}
		dependencies[pkg] = version
	}
	outPkg := filepath.Join(out, "package.json")
	outFile, err := os.Create(outPkg)
	if err != nil {
		return err
	}
	if err := json.NewEncoder(outFile).Encode(map[string]interface{}{
		"dependencies": dependencies,
	}); err != nil {
		outFile.Close()
		return err
	}
	outFile.Close()

	cmd := append(npmInstallArgs(properties.Architecture), extraArgs...)
	proc := process.Command("npm", cmd...)
	proc.Dir = out
	log.Info("running npm", "cmd", cmd)
	output, err := proc.CombinedOutput()
	log.Info("npm output", "output", string(output))
	if err != nil {
		return fmt.Errorf("failed to run npm install: %w\n%s", err, strings.TrimSpace(string(output)))
	}
	log.Info("done installing", "packages", installPackages)
	return nil
}

// mergeNodeModules moves the packages named in installPackages from one
// node_modules into another, replacing any of the same name there. Each brings
// its own dependencies along, as npm's nested install strategy puts them under
// the package. The other packages npm put at the top, as peer dependencies,
// which it doesn't nest, are moved in too unless the destination already has
// them. Nothing else in the destination changes.
func mergeNodeModules(from string, to string, installPackages []string) error {
	move := func(name string) error {
		src := filepath.Join(from, filepath.FromSlash(name))
		dst := filepath.Join(to, filepath.FromSlash(name))
		if err := os.RemoveAll(dst); err != nil {
			return err
		}
		if err := os.MkdirAll(filepath.Dir(dst), 0755); err != nil {
			return err
		}
		if err := os.Rename(src, dst); err != nil {
			// another file system
			if err := copyDir(src, dst); err != nil {
				return fmt.Errorf("failed to copy %v into the bundle: %w", name, err)
			}
		}
		return nil
	}
	for _, pkg := range installPackages {
		if _, err := os.Stat(filepath.Join(from, filepath.FromSlash(pkg))); err != nil {
			return fmt.Errorf("npm didn't install %v: %w", pkg, err)
		}
		if err := move(pkg); err != nil {
			return err
		}
	}
	// what's left at the top: the peer dependencies
	var rest []string
	entries, err := os.ReadDir(from)
	if err != nil {
		return err
	}
	for _, entry := range entries {
		name := entry.Name()
		if name == ".bin" || strings.HasPrefix(name, ".package-lock") || !entry.IsDir() {
			continue
		}
		if !strings.HasPrefix(name, "@") {
			rest = append(rest, name)
			continue
		}
		scoped, err := os.ReadDir(filepath.Join(from, name))
		if err != nil {
			return err
		}
		for _, s := range scoped {
			rest = append(rest, name+"/"+s.Name())
		}
	}
	for _, name := range rest {
		if _, err := os.Stat(filepath.Join(from, filepath.FromSlash(name))); err != nil {
			// moved already, as one of installPackages
			continue
		}
		if _, err := os.Lstat(filepath.Join(to, filepath.FromSlash(name))); err == nil {
			continue
		}
		if err := move(name); err != nil {
			return err
		}
	}
	return nil
}

// copyDir copies a folder, keeping symlinks as symlinks and the files' modes.
func copyDir(from string, to string) error {
	return filepath.WalkDir(from, func(p string, d os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(from, p)
		if err != nil {
			return err
		}
		dst := filepath.Join(to, rel)
		info, err := os.Lstat(p)
		if err != nil {
			return err
		}
		switch {
		case info.Mode()&os.ModeSymlink != 0:
			target, err := os.Readlink(p)
			if err != nil {
				return err
			}
			return os.Symlink(target, dst)
		case info.IsDir():
			return os.MkdirAll(dst, info.Mode().Perm()|0700)
		default:
			src, err := os.Open(p)
			if err != nil {
				return err
			}
			defer src.Close()
			out, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, info.Mode().Perm())
			if err != nil {
				return err
			}
			if _, err := io.Copy(out, src); err != nil {
				out.Close()
				return err
			}
			return out.Close()
		}
	})
}

func resolveInstallPackages(install map[string]string) []string {
	result := make([]string, 0, len(install))
	for pkg := range install {
		result = append(result, pkg)
	}
	return result
}

func resolveInstallVersion(pkg string, install map[string]string, dir string, packageJSON js.PackageJson) (string, error) {
	version := install[pkg]
	if version == "" || version == "*" {
		version = packageJSON.Dependencies[pkg]
	}
	if version == "" {
		return "*", nil
	}
	if strings.HasPrefix(version, "catalog:") {
		var err error
		version, err = resolveCatalogVersion(dir, pkg, version)
		if err != nil {
			return "", err
		}
	}
	for _, prefix := range []string{"catalog:", "workspace:", "file:", "link:", "portal:", "patch:"} {
		if strings.HasPrefix(version, prefix) {
			return "", fmt.Errorf("could not determine an npm-compatible version for %q in nodejs.install: found %q using %q; pin the version explicitly", pkg, version, prefix)
		}
	}
	return version, nil
}

func resolveCatalogVersion(dir string, pkg string, version string) (string, error) {
	workspacePath, err := fs.FindUp(dir, "pnpm-workspace.yaml")
	if err == nil {
		return resolvePnpmCatalogVersion(workspacePath, pkg, version)
	}
	resolved, found, err := resolveBunCatalogVersion(dir, pkg, version)
	if err != nil {
		return "", err
	}
	if found {
		return resolved, nil
	}
	return "", fmt.Errorf("could not determine an npm-compatible version for %q in nodejs.install: found %q but pnpm-workspace.yaml was not found and no Bun catalog was found in an ancestor package.json; pin the version explicitly", pkg, version)
}

func resolvePnpmCatalogVersion(workspacePath string, pkg string, version string) (string, error) {
	data, err := os.ReadFile(workspacePath)
	if err != nil {
		return "", err
	}
	var workspace catalogSource
	if err := yaml.Unmarshal(data, &workspace); err != nil {
		return "", err
	}
	resolved, ok := resolveCatalogEntry(pkg, version, workspace)
	if !ok {
		return "", fmt.Errorf("could not determine an npm-compatible version for %q in nodejs.install: found %q but no matching catalog entry exists in pnpm-workspace.yaml; pin the version explicitly", pkg, version)
	}
	return resolved, nil
}

func resolveBunCatalogVersion(dir string, pkg string, version string) (string, bool, error) {
	currentDir := dir
	for {
		packagePath := filepath.Join(currentDir, "package.json")
		data, err := os.ReadFile(packagePath)
		if err == nil {
			source, found, err := parseBunCatalogSource(data)
			if err != nil {
				return "", false, err
			}
			if found {
				resolved, ok := resolveCatalogEntry(pkg, version, source)
				if !ok {
					return "", true, fmt.Errorf("could not determine an npm-compatible version for %q in nodejs.install: found %q but no matching catalog entry exists in %s; pin the version explicitly", pkg, version, packagePath)
				}
				return resolved, true, nil
			}
		} else if !os.IsNotExist(err) {
			return "", false, err
		}

		if currentDir == filepath.Dir(currentDir) {
			break
		}
		currentDir = filepath.Dir(currentDir)
	}
	return "", false, nil
}

func parseBunCatalogSource(data []byte) (catalogSource, bool, error) {
	var manifest bunPackageJSON
	if err := json.Unmarshal(data, &manifest); err != nil {
		return catalogSource{}, false, err
	}
	source := catalogSource{
		Catalog:  manifest.Catalog,
		Catalogs: manifest.Catalogs,
	}
	workspaceSource, found, err := parseBunWorkspacesCatalogSource(manifest.Workspaces)
	if err != nil {
		return catalogSource{}, false, err
	}
	if found {
		if workspaceSource.Catalog != nil {
			source.Catalog = workspaceSource.Catalog
		}
		if workspaceSource.Catalogs != nil {
			if source.Catalogs == nil {
				source.Catalogs = map[string]map[string]string{}
			}
			maps.Copy(source.Catalogs, workspaceSource.Catalogs)
		}
	}
	if source.Catalog == nil && len(source.Catalogs) == 0 {
		return catalogSource{}, false, nil
	}
	return source, true, nil
}

func parseBunWorkspacesCatalogSource(raw json.RawMessage) (catalogSource, bool, error) {
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" || trimmed[0] != '{' {
		return catalogSource{}, false, nil
	}
	var workspaces bunWorkspaces
	if err := json.Unmarshal(raw, &workspaces); err != nil {
		return catalogSource{}, false, err
	}
	if workspaces.Catalog == nil && len(workspaces.Catalogs) == 0 {
		return catalogSource{}, false, nil
	}
	return catalogSource{
		Catalog:  workspaces.Catalog,
		Catalogs: workspaces.Catalogs,
	}, true, nil
}

func resolveCatalogEntry(pkg string, version string, source catalogSource) (string, bool) {
	catalogName := strings.TrimSpace(strings.TrimPrefix(version, "catalog:"))
	var catalog map[string]string
	if catalogName == "" || catalogName == "default" {
		catalog = source.Catalog
		if catalog == nil {
			catalog = source.Catalogs["default"]
		}
	} else {
		catalog = source.Catalogs[catalogName]
	}
	resolved := catalog[pkg]
	return resolved, resolved != ""
}

// npmInstallArgs returns the arguments of the npm install that fetches the packages
// of a Lambda function for its target platform. It uses --os/--cpu (npm 9.9+):
// npm 12 rejects the legacy --platform/--arch flags as unknown.
//
// Lambda runs on glibc. A package with native binaries often has one for glibc and
// one for musl, and says which in its "libc" field. Off Linux npm can't tell the
// libc and skips both, so the function starts without its binary. --libc picks the
// glibc one.
func npmInstallArgs(architecture string) []string {
	cpu := "x64"
	if architecture == "arm64" {
		cpu = "arm64"
	}
	return []string{
		"install",
		// npm will refuse to install packages if platform does not match
		"--force",
		"--os=linux",
		"--cpu=" + cpu,
		"--libc=glibc",
	}
}
