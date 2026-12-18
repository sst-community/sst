package ejectapp

import (
	"archive/zip"
	"bytes"
	"context"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	"github.com/sst/sst/v3/pkg/eject"
)

// What's left to do by hand after an eject: what sst eject couldn't write
// or carry over, with what to do about each, which it prints and writes in
// the project.

// copyLinks copies each Node.js function's links, out of SST's last build of
// it in the asset bucket, beside the module, for nodeBuild() to put in what
// it builds. Each is encrypted with the SST_KEY in the function's
// environment, as it was in the build. A build that's built in the program
// needs them: one that keeps SST's build only needs them once it's switched,
// so the eject goes on without them, and says so.
func (e *Ejection) copyLinks(ctx context.Context) error {
	for _, sp := range e.Plan.Stacks {
		for _, build := range sp.Builds {
			err := e.copyLink(ctx, build)
			if err == nil {
				continue
			}
			if ctx.Err() != nil {
				return fmt.Errorf("It was interrupted.")
			}
			err = fmt.Errorf("Could not copy %s's links, in the %q stage, out of SST's last build of it, s3://%s/%s: %w", build.Name, sp.Name, build.Bucket, build.Key, err)
			if e.Opts.Build {
				return err
			}
			e.Warnings = append(e.Warnings, err.Error()+". Copy "+build.KeyFile+" out of the build to "+build.Path+" before you switch the function to nodeBuild(), or Resource won't have what it links to.")
		}
	}
	return nil
}

func (e *Ejection) copyLink(ctx context.Context, build eject.FunctionBuild) error {
	if e.Opts.Fetch == nil {
		return fmt.Errorf("there's no access to the asset bucket")
	}
	data, err := e.Opts.Fetch(ctx, build.Bucket, build.Key)
	if err != nil {
		return err
	}
	archive, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		return err
	}
	for _, file := range archive.File {
		if file.Name != build.KeyFile {
			continue
		}
		reader, err := file.Open()
		if err != nil {
			return err
		}
		defer reader.Close()
		links, err := io.ReadAll(reader)
		if err != nil {
			return err
		}
		if !filepath.IsLocal(filepath.FromSlash(build.Path)) {
			return fmt.Errorf("%s isn't a path in the project", build.Path)
		}
		to := filepath.Join(e.Opts.Dir, filepath.FromSlash(build.Path))
		if err := os.MkdirAll(filepath.Dir(to), 0755); err != nil {
			return err
		}
		return os.WriteFile(to, links, 0644)
	}
	return fmt.Errorf("the build has no %s", build.KeyFile)
}

// manual is what's left to do by hand, each with what to do about it
func (e *Ejection) manual() []string {
	var items []string
	if text := e.credentials(); text != "" {
		items = append(items, text)
	}
	if kept := e.keptList(); len(kept) > 0 {
		items = append(items, "What sst eject couldn't write is protected in the state, so a deploy that would delete it fails. Bring its code over from sst.config.ts, then run `pulumi state unprotect <urn>` on each. That changes the stack's state, so `sst eject --undo` is refused after it:\n"+bullets(kept))
	}
	if len(e.Plan.Takes) > 0 {
		items = append(items, "ejected() takes what the app made itself that sst eject doesn't write, and index.ts doesn't compile until it's given. Bring each over from sst.config.ts, and give it to ejected() in index.ts:\n"+bullets(e.Plan.Takes))
	}
	var left []string
	for _, o := range e.Outputs {
		if o.Export == "" {
			left = append(left, o.Name)
		}
	}
	if len(left) > 0 {
		items = append(items, "What run() returned that no part has as an output isn't the stack's outputs any more. Export what you need in index.ts, which has each one's last value:\n"+bullets(left))
	}
	var builds, prebuilt []string
	seen := map[string]bool{}
	for _, sp := range e.Plan.Stacks {
		for _, build := range sp.Builds {
			if !seen["build:"+build.Name] {
				seen["build:"+build.Name] = true
				builds = append(builds, build.Name)
			}
		}
		for _, name := range sp.Prebuilt {
			if !seen["prebuilt:"+name] {
				seen["prebuilt:"+name] = true
				prebuilt = append(prebuilt, name)
			}
		}
	}
	if len(builds) > 0 && e.Opts.Build {
		items = append(items, "Each Node.js function is built with nodeBuild() now, with esbuild, so the first `pulumi up` deploys a build of its code made in the program. Run `pulumi preview --diff` first, and check each function after: nodeBuild() doesn't do what the function's nodejs options asked of SST's build, like install, loader or copyFiles. Add what it needs in sst-ejected-build.ts.")
	} else if len(builds) > 0 {
		items = append(items, "Each Node.js function keeps the code SST last built. To change its code, switch it to nodeBuild(), as the comment above it in "+eject.ModuleFile+" says:\n"+bullets(builds))
	}
	if len(prebuilt) > 0 {
		items = append(items, "These functions keep the code they were last deployed with: a site's, built by its framework, one with a `bundle`, which the app builds itself, one of SST's own, like a Router's edge signing function, or one that isn't on Node.js. To change it, build it yourself, like the site's build, and point the function at the build:\n"+bullets(prebuilt))
	}
	var files, routes, secrets []string
	for _, sp := range e.Plan.Stacks {
		for _, removed := range sp.Removed {
			switch {
			case removed.Type == "sst:aws:BucketFiles" && !seen["files:"+removed.Name]:
				seen["files:"+removed.Name] = true
				files = append(files, removed.Name)
			case (removed.Type == "sst:aws:KvKeys" || removed.Type == "sst:aws:KvRoutesUpdate") && !seen["kv:"+removed.Name]:
				seen["kv:"+removed.Name] = true
				routes = append(routes, removed.Name)
			case removed.Type == "sst:sst:Secret" && !seen["secret:"+removed.Name]:
				seen["secret:"+removed.Name] = true
				secrets = append(secrets, removed.Name)
			}
		}
	}
	if len(files) > 0 {
		items = append(items, "The files SST uploaded, like a site's build, stay as last deployed, and nothing uploads them now. To change a site, build it, upload the build to its bucket, and invalidate its CDN's cache:\n"+bullets(files))
	}
	if len(routes) > 0 {
		items = append(items, "A router's routes, and a site's entries in a key-value store, stay as last deployed, and nothing writes them now. To change one, write the entry in the CloudFront key-value store yourself:\n"+bullets(routes))
	}
	if len(secrets) > 0 {
		items = append(items, "SST's secrets stay as last deployed, and `sst secret set` doesn't change them now. A function has what it links to, these too, in an encrypted file in its code, which nothing writes now: to change one, put it in the stack's config with `pulumi config set --secret`, give it to the function in its environment, and read it there in place of Resource. A container has its links in its environment, as SST_RESOURCE_<name>, which the module reads from the stack's config, under "+eject.ConfigNamespace+":\n"+bullets(secrets))
	}
	if images := e.images(); len(images) > 0 {
		items = append(items, "These container images stay as last pushed. To build one again, give it a new login to the registry, as the one in the stack's config is SST's, from its last deploy, which lasted 12 hours: in the module, set its registries from aws.ecr.getAuthorizationTokenOutput(). One built from a folder in .sst, like a function's, is built from what SST's build left on this machine, which a checkout doesn't have: build from a folder of your own.\n"+bullets(images))
	}
	items = append(items, "The project is a copy of the "+e.stagesPhrase()+" as last deployed, and ejected() runs on no other stack. For a new stage, like one for a pull request, give what differs by stack, like each name in "+eject.ConfigNamespace+" and what sst-ejected.ts picks by stack, a value for it.")
	return append(items, e.Warnings...)
}

// credentials is what pulumi needs in the shell that SST had from the app's
// config, which isn't in the state
func (e *Ejection) credentials() string {
	var lines []string
	providers := map[string]bool{}
	limited, token := true, true
	for _, sp := range e.Plan.Stacks {
		has := map[string]bool{}
		for _, setting := range e.Config[sp.Name] {
			pkg, key, _ := strings.Cut(setting.Key, ":")
			providers[pkg] = true
			has[pkg+":"+key] = true
			has[pkg] = true
		}
		if has["aws"] && e.Accounts[sp.Name].ID == "" {
			limited = false
		}
		if has["cloudflare"] && !has["cloudflare:apiToken"] && !has["cloudflare:apiKey"] {
			token = false
		}
	}
	if providers["aws"] {
		line := "AWS: the profile app() names isn't in the state, so pulumi uses the shell's credentials. Set AWS_PROFILE to the stage's profile."
		if limited {
			var accounts []string
			for _, sp := range e.Plan.Stacks {
				if id := e.Accounts[sp.Name].ID; id != "" {
					accounts = append(accounts, fmt.Sprintf("%s for %q", id, sp.Name))
				}
			}
			line += " Each stack's config limits it to the account it was deployed to, with aws:" + allowedAccounts + ": " + strings.Join(accounts, ", ") + "."
		} else {
			line += " Check that they're for the account the stage is in before each command: in another, pulumi preview can say nothing changes, and pulumi refresh takes every resource out of the state."
		}
		lines = append(lines, line)
	}
	if !token {
		lines = append(lines, "Cloudflare: the API token isn't in the state. Set CLOUDFLARE_API_TOKEN.")
	}
	if len(lines) == 0 {
		return ""
	}
	return "Give pulumi the credentials SST had from sst.config.ts, each time you run it:\n" + bullets(lines)
}

// images are the container images SST built, by name
func (e *Ejection) images() []string {
	var images []string
	seen := map[string]bool{}
	for _, sp := range e.Plan.Stacks {
		for _, name := range sp.Images {
			if !seen[name] {
				seen[name] = true
				images = append(images, name)
			}
		}
	}
	return images
}

func bullets(lines []string) string {
	return "    - " + strings.Join(lines, "\n    - ")
}

// manualText is what's left to do by hand, as a numbered list, or "" when
// there's nothing
func (e *Ejection) manualText() string {
	items := e.manual()
	if len(items) == 0 {
		return ""
	}
	var b strings.Builder
	for i, item := range items {
		fmt.Fprintf(&b, "%d. %s\n", i+1, item)
	}
	return b.String()
}

// manualFile is EJECTED.md: what's left to do by hand, for the project
func (e *Ejection) manualFile() string {
	var b strings.Builder
	fmt.Fprintf(&b, "# Ejected from SST\n\nsst eject wrote this project on %s, from the %s of the SST app %s, and moved their states into its stacks.\n\n", e.Opts.Date, e.stagesPhrase(), e.Opts.App)
	text := e.manualText()
	if text == "" {
		b.WriteString("Nothing is left to do by hand.\n")
		return b.String()
	}
	b.WriteString("## What's left to do by hand\n\n")
	b.WriteString(text)
	return b.String()
}
