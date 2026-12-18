package ejectapp

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"sort"
	"strings"
	"syscall"
	"time"

	"github.com/sst/sst/v3/internal/pulumicli"
	"github.com/sst/sst/v3/internal/util"
	"github.com/sst/sst/v3/pkg/eject"
	"github.com/sst/sst/v3/pkg/global"
	"github.com/sst/sst/v3/pkg/project/provider"
)

// findPulumi is the pulumi on the PATH, or the one SST installed
func findPulumi() (string, error) {
	if path, err := exec.LookPath("pulumi"); err == nil {
		return path, nil
	}
	if _, err := os.Stat(global.PulumiPath()); err == nil {
		return global.PulumiPath(), nil
	}
	return pulumicli.Find("sst eject makes the Pulumi project's stacks with the Pulumi CLI")
}

// Eject writes the Pulumi project and moves each stage's state into a stack
// of it, as Plan works them out. It holds each stage's lock while it runs,
// and records each stage as ejected at the end, so SST refuses to deploy,
// remove or refresh it after.
//
// In this order: it writes the project's files in opts.Dir, which it makes,
// then for each stage makes its stack, puts its providers' config and the
// module's values in the stack's config, and imports its state, with SST's
// own resources taken out and its secrets encrypted by the stack's secrets
// provider. Nothing changes in the cloud, and SST's copy of each state is
// left as it is. If it stops before the end, it removes the stacks it made
// and the folder, and records nothing. It stops so when it's interrupted, up
// to the moment it records the first stage.
func Eject(ctx context.Context, home provider.Home, version string, opts Options, out io.Writer) error {
	if opts.Backend == "" {
		return util.NewReadableError(nil, "Name the Pulumi backend the stacks go in with --backend, like s3://my-pulumi-state, file:///path/to/state or https://api.pulumi.com.")
	}
	if entries, err := os.ReadDir(opts.Dir); err == nil {
		if len(entries) > 0 {
			return util.NewReadableError(nil, fmt.Sprintf("%s isn't empty. sst eject writes the Pulumi project in a folder of its own: name another with --out.", opts.Dir))
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return err
	}
	cli, err := findPulumi()
	if err != nil {
		return err
	}
	pulumi := runner{cli: cli, dir: opts.Dir, backend: opts.Backend}
	// A terminal that's closed stops it as Ctrl-C does, so it takes out what
	// it made
	ctx, stop := signal.NotifyContext(ctx, syscall.SIGHUP)
	defer stop()

	// Each stage's lock, so nothing deploys it while it's read and moved. The
	// update the lock records is kept, finished, for a stage that was
	// ejected, and dropped for one that wasn't, as nothing happened to it.
	var locked []string
	updates := map[string]*provider.Update{}
	ejected := false
	defer func() {
		for _, stage := range locked {
			update := updates[stage]
			if !ejected {
				// As it was: nothing happened to it
				provider.RemoveUpdate(home, opts.App, stage, update.ID)
				provider.Unlock(home, opts.App, stage, update, provider.StageAfter{})
				continue
			}
			update.TimeCompleted = time.Now().UTC().Format(time.RFC3339)
			provider.PutUpdate(home, opts.App, stage, update)
			if err := provider.Unlock(home, opts.App, stage, update, provider.StageAfter{Moved: true, Ejected: true}); err != nil {
				fmt.Fprintf(out, "\nCould not mark the %q stage's lock as ejected: %v. This version of SST and newer refuse to deploy the stage, but don't run an older one on it.\n", stage, err)
			}
		}
	}()
	for _, stage := range opts.Stages {
		update, err := provider.Lock(home, version, "eject", opts.App, stage)
		if err != nil {
			if errors.Is(err, provider.ErrLockExists) {
				return util.NewReadableError(err, fmt.Sprintf("The %q stage is locked: something is deploying it, or a run stopped without unlocking it. Eject once it's done, or run `sst unlock --stage %s`.", stage, stage))
			}
			return err
		}
		locked = append(locked, stage)
		updates[stage] = update
	}

	e, err := Plan(ctx, home, opts)
	if err != nil {
		return util.NewReadableError(err, err.Error())
	}

	created := false
	var stacks []string
	undo := func(cause error) error {
		failed := ""
		for _, stack := range stacks {
			if _, err := pulumi.run(nil, "stack", "rm", stack, "--yes", "--force"); err != nil {
				failed += fmt.Sprintf("\nCould not remove the %q stack it made in %s: remove it with `pulumi stack rm %s --force` in %s. It only removes the stack's state, and nothing in the cloud.", stack, opts.Backend, stack, opts.Dir)
			}
		}
		if created && failed == "" {
			os.RemoveAll(opts.Dir)
		}
		if failed != "" {
			return util.NewReadableError(cause, fmt.Sprintf("%v\n\nsst eject stopped. Nothing changed in the cloud, and the app's stages are as they were, but it left what it made:%s", cause, failed))
		}
		return util.NewReadableError(cause, fmt.Sprintf("%v\n\nsst eject stopped, and took out what it made: nothing changed in the cloud, and the app's stages are as they were.", cause))
	}

	if err := os.MkdirAll(opts.Dir, 0755); err != nil {
		return err
	}
	created = true
	if err := e.writeFiles(); err != nil {
		return undo(err)
	}
	if err := e.copyLinks(ctx); err != nil {
		return undo(err)
	}
	// What pulumi is running when it's interrupted stops on its own, and
	// nothing else would
	interrupted := func() error {
		if ctx.Err() != nil {
			return fmt.Errorf("It was interrupted.")
		}
		return nil
	}
	if err := os.WriteFile(filepath.Join(opts.Dir, ManualFile), []byte(e.manualFile()), 0644); err != nil {
		return undo(err)
	}
	// A stack that's there already isn't the eject's, and stays
	for _, sp := range e.Plan.Stacks {
		exists, err := pulumi.exists(sp.Name)
		if err != nil {
			return undo(fmt.Errorf("Could not list the stacks in %s: %w", opts.Backend, err))
		}
		if exists {
			return undo(fmt.Errorf("There's a %q stack of %s in %s already. Remove it, or name another backend.", sp.Name, opts.App, opts.Backend))
		}
	}
	digests := map[string]string{}
	for _, sp := range e.Plan.Stacks {
		if err := interrupted(); err != nil {
			return undo(err)
		}
		args := []string{"stack", "init", sp.Name}
		if opts.SecretsProvider != "" {
			args = append(args, "--secrets-provider", opts.SecretsProvider)
		}
		if _, err := pulumi.run(nil, args...); err != nil {
			// Pulumi makes it before it's done, so one that was stopped can be
			// there
			if exists, _ := pulumi.exists(sp.Name); exists {
				stacks = append(stacks, sp.Name)
			}
			return undo(fmt.Errorf("Could not make the %q stack in %s: %w", sp.Name, opts.Backend, err))
		}
		stacks = append(stacks, sp.Name)
		if err := interrupted(); err != nil {
			return undo(err)
		}
		if err := pulumi.setConfig(sp.Name, append(slicesClone(e.Config[sp.Name]), sp.Config...)); err != nil {
			return undo(err)
		}
		if err := interrupted(); err != nil {
			return undo(err)
		}
		if err := e.importState(pulumi, sp); err != nil {
			return undo(err)
		}
		if digests[sp.Name], err = pulumi.digest(sp.Name); err != nil {
			return undo(fmt.Errorf("Could not read the %q stack again: %w", sp.Name, err))
		}
	}
	if err := interrupted(); err != nil {
		return undo(err)
	}

	now := time.Now()
	var recorded []string
	for _, sp := range e.Plan.Stacks {
		err := provider.PutEjected(home, opts.App, sp.Name, &provider.Ejected{Created: now, Dir: opts.Dir, Backend: opts.Backend, Stack: sp.Name, Digest: digests[sp.Name], Update: updates[sp.Name].ID})
		if err != nil {
			// This one's too, as it may have landed without its answer
			cause := fmt.Errorf("Could not record the %q stage as ejected: %w", sp.Name, err)
			for _, stage := range append(recorded, sp.Name) {
				if err := provider.RemoveEjected(home, opts.App, stage, ""); err != nil {
					cause = fmt.Errorf("%w\nCould not take out the record of the %q stage's eject, so SST may refuse the stage until it's gone: delete ejected/%s/%s.json from the app's home.", cause, stage, opts.App, stage)
				}
			}
			return undo(cause)
		}
		recorded = append(recorded, sp.Name)
	}
	ejected = true
	e.report(out)
	return nil
}

func (e *Ejection) hasUpdates() bool {
	for _, sp := range e.Plan.Stacks {
		if len(sp.Updates) > 0 {
			return true
		}
	}
	return false
}

func (e *Ejection) hasBuilds() bool {
	for _, sp := range e.Plan.Stacks {
		if len(sp.Builds) > 0 {
			return true
		}
	}
	return false
}

func slicesClone(settings []eject.Setting) []eject.Setting {
	return append([]eject.Setting(nil), settings...)
}

// writeFiles writes the project's files, the module and the build, and
// copies each Worker's last build, and each folder a part takes
func (e *Ejection) writeFiles() error {
	files := map[string]string{eject.ModuleFile: e.Plan.Module}
	for name, text := range e.Files {
		files[name] = text
	}
	if e.Plan.Build != "" {
		files[eject.BuildFile] = e.Plan.Build
	}
	names := make([]string, 0, len(files))
	for name := range files {
		names = append(names, name)
	}
	sort.Strings(names)
	for _, name := range names {
		if err := os.WriteFile(filepath.Join(e.Opts.Dir, name), []byte(files[name]), 0644); err != nil {
			return err
		}
	}
	for _, file := range e.Plan.Files {
		data, err := os.ReadFile(file.From)
		if err != nil {
			return err
		}
		if fmt.Sprintf("%x", sha256.Sum256(data)) != file.Sum {
			return fmt.Errorf("%s changed since sst eject read it, as when sst dev builds again. Run it again once nothing builds.", file.From)
		}
		to := filepath.Join(e.Opts.Dir, filepath.FromSlash(file.Path))
		if err := os.MkdirAll(filepath.Dir(to), 0755); err != nil {
			return err
		}
		if err := os.WriteFile(to, data, 0644); err != nil {
			return err
		}
	}
	return nil
}

// importState imports the stage's state into its stack: with SST's own
// resources taken out, and the stack's secrets provider in place of SST's,
// which encrypts its secrets, shown in the state read, as it's imported
func (e *Ejection) importState(pulumi runner, sp *eject.StackPlan) error {
	edited, err := sp.Edit(e.States[sp.Name])
	if err != nil {
		return fmt.Errorf("Could not take SST's own resources out of the %q stage's state: %w", sp.Name, err)
	}
	fresh, err := pulumi.run(nil, "stack", "export", "--stack", sp.Name)
	if err != nil {
		return fmt.Errorf("Could not read the %q stack's secrets provider: %w", sp.Name, err)
	}
	if edited, err = withSecretsProvider(edited, fresh); err != nil {
		return fmt.Errorf("Could not read the %q stack's secrets provider: %w", sp.Name, err)
	}
	if edited, err = protected(edited, e.Kept[sp.Name]); err != nil {
		return fmt.Errorf("Could not protect what the module doesn't make in the %q stage's state: %w", sp.Name, err)
	}
	if account := e.Accounts[sp.Name]; account.ID != "" {
		if edited, err = withInput(edited, account.Providers, allowedAccounts, account.value()); err != nil {
			return fmt.Errorf("Could not limit the %q stage's AWS provider to its account in its state: %w", sp.Name, err)
		}
	}
	// It has the stage's secrets in it, shown, so it's never in a file
	if _, err := pulumi.run(bytes.NewReader(edited), "stack", "import", "--stack", sp.Name); err != nil {
		return fmt.Errorf("Could not import the %q stage's state into its stack: %w", sp.Name, err)
	}
	return nil
}

func (e *Ejection) report(out io.Writer) {
	rel := func(path string) string {
		if cwd, err := os.Getwd(); err == nil {
			if r, err := filepath.Rel(cwd, path); err == nil && !strings.HasPrefix(r, "..") {
				return r
			}
		}
		return path
	}
	fmt.Fprintf(out, "Ejected the %s of %s to a Pulumi project in %s, with its stacks in %s.\n\n", e.stagesPhrase(), e.Opts.App, rel(e.Opts.Dir), e.Opts.Backend)
	fmt.Fprintf(out, "Wrote %s, with SST's components, and what the app made itself, as Pulumi's own resources, and the project around it.\n", eject.ModuleFile)
	if e.Plan.Build != "" {
		fmt.Fprintf(out, "Wrote %s, a build of a Node.js function with esbuild, to switch a function to.\n", eject.BuildFile)
	}
	for _, sp := range e.Plan.Stacks {
		secrets := 0
		for _, setting := range append(slicesClone(e.Config[sp.Name]), sp.Config...) {
			if setting.Secret {
				secrets++
			}
		}
		fmt.Fprintf(out, "Made the %q stack, with %d values in its config (%d of them secret), and imported its state, with SST's own %d resources taken out and nothing out of the cloud.\n", sp.Name, len(e.Config[sp.Name])+len(sp.Config), secrets, len(sp.Remove))
	}
	for _, sp := range e.Plan.Stacks {
		if len(sp.Updates) == 0 {
			continue
		}
		fmt.Fprintf(out, "Wrote what the %q stack's state doesn't have, which its first deploy updates in place to what it already is in the cloud:\n", sp.Name)
		for _, update := range sp.Updates {
			fmt.Fprintln(out, "  "+update)
		}
	}
	if own := e.keptList(); len(own) > 0 {
		fmt.Fprintln(out, "Protected what sst eject couldn't write in the module, in the state:")
		for _, line := range own {
			fmt.Fprintln(out, "  "+line)
		}
	}
	fmt.Fprintf(out, "Left SST's copy of each stage's state as it was, and recorded the %s as ejected, so SST doesn't deploy, remove or refresh them.\n\n", e.stagesPhrase())
	if text := e.manualText(); text != "" {
		fmt.Fprintf(out, "What's left to do by hand, which %s has too:\n\n", filepath.Join(rel(e.Opts.Dir), ManualFile))
		fmt.Fprintln(out, text)
	}
	if other := otherBackend(e.Opts.Backend); other != "" {
		fmt.Fprintf(out, "PULUMI_BACKEND_URL is %s in this shell, which Pulumi takes before the project's backend: unset it first, or pulumi looks for the stacks there.\n\n", other)
	}
	fmt.Fprintln(out, "Next:")
	fmt.Fprintf(out, "  1. cd %s && npm install\n", rel(e.Opts.Dir))
	for i, sp := range e.Plan.Stacks {
		prefix := "  2."
		if i > 0 {
			prefix = "    "
		}
		fmt.Fprintf(out, "%s pulumi preview --stack %s\n", prefix, sp.Name)
	}
	switch {
	case len(e.keptList()) > 0 || len(e.Plan.Takes) > 0:
		fmt.Fprintln(out, "     First do what's left by hand: until then, index.ts doesn't compile,")
		fmt.Fprintln(out, "     or a deploy fails on what's protected.")
	case e.Opts.Build && e.hasBuilds():
		fmt.Fprintln(out, "     It deploys each Node.js function's code, built by nodeBuild(), and")
		fmt.Fprintln(out, "     changes nothing else in the cloud but what's listed above.")
	case e.hasUpdates():
		fmt.Fprintln(out, "     It updates in place what's listed above, to what it already is, and")
		fmt.Fprintln(out, "     changes nothing else in the cloud.")
	default:
		fmt.Fprintln(out, "     It changes nothing in the cloud.")
	}
	fmt.Fprintln(out)
	fmt.Fprintf(out, "To give the stages back to SST before any stack has had a deploy, run sst eject --undo --stages %s.\n", strings.Join(e.Opts.Stages, ","))
}

// Undo gives ejected stages back to SST: for each, it removes its stack,
// only once it's sure the stack has what the eject put in it, as SST's copy
// of its state is from before a deploy, and takes out the record that it was
// ejected. It leaves the project's files. With dryRun, it checks the same,
// and changes nothing.
func Undo(ctx context.Context, home provider.Home, app string, stages []string, dryRun bool, out io.Writer) error {
	cli, err := findPulumi()
	if err != nil {
		return err
	}
	type ejected struct {
		record *provider.Ejected
		pulumi runner
		// An undo that stopped had removed it
		gone bool
	}
	found := map[string]ejected{}
	for _, stage := range stages {
		record, err := provider.GetEjected(home, app, stage)
		if err != nil {
			return err
		}
		if record == nil {
			return util.NewReadableError(nil, fmt.Sprintf("The %q stage of %s wasn't ejected.", stage, app))
		}
		// A stack that was moved to another backend, and deployed there, leaves
		// the one the eject made as it was
		if backend, ok := projectBackend(app, record.Dir); ok && backend != record.Backend {
			names := "names no backend"
			if backend != "" {
				names = "names the backend " + backend
			}
			return util.NewReadableError(nil, fmt.Sprintf("The %q stage was ejected to a stack in %s, and the project's %s %s now. If the stack was moved, and deployed since, SST's copy of the state is older than what's in the cloud: keep using Pulumi. If it wasn't, put %s back as the backend's url in %s, and run it again.", stage, record.Backend, ProjectFile, names, record.Backend, filepath.Join(record.Dir, ProjectFile)))
		}
		dir, clean, err := projectFor(app, record.Dir, record.Backend)
		if err != nil {
			return err
		}
		defer clean()
		e := ejected{record: record, pulumi: runner{cli: cli, dir: dir, backend: record.Backend}}
		if record.Undoing {
			exists, err := e.pulumi.exists(record.Stack)
			if err != nil {
				return util.NewReadableError(err, fmt.Sprintf("Could not list the stacks in %s: %v", record.Backend, err))
			}
			e.gone = !exists
		}
		if !e.gone {
			digest, err := e.pulumi.digest(record.Stack)
			if err != nil {
				return util.NewReadableError(err, fmt.Sprintf("Could not read the state of the %q stack in %s: %v", record.Stack, record.Backend, err))
			}
			if digest != record.Digest {
				return util.NewReadableError(nil, fmt.Sprintf("The %q stack isn't as the eject left it, as after a pulumi up, or one that was stopped partway, so SST's copy of the state can be older than what's in the cloud, and the eject can't be undone. A command that changes the state alone, like pulumi state unprotect, does it too. Keep using Pulumi.", record.Stack))
			}
		}
		found[stage] = e
	}
	for _, stage := range stages {
		e := found[stage]
		if dryRun {
			fmt.Fprintf(out, "Would give the %q stage back to SST, and remove the %q stack from %s.\n", stage, e.record.Stack, e.record.Backend)
			continue
		}
		if ctx.Err() != nil {
			return util.NewReadableError(ctx.Err(), fmt.Sprintf("It was interrupted, before it gave the %q stage back to SST. Run it again to go on.", stage))
		}
		if !e.gone {
			// So that it can be run again if it stops between the two
			e.record.Undoing = true
			if err := provider.PutEjected(home, app, stage, e.record); err != nil {
				return err
			}
			if _, err := e.pulumi.run(nil, "stack", "rm", e.record.Stack, "--yes", "--force"); err != nil {
				return util.NewReadableError(err, fmt.Sprintf("Could not remove the %q stack: %v", e.record.Stack, err))
			}
		}
		if err := provider.RemoveEjected(home, app, stage, e.record.Update); err != nil {
			return util.NewReadableError(err, fmt.Sprintf("Removed the %q stack, but could not give the %q stage back to SST: %v. Run it again to go on.", e.record.Stack, stage, err))
		}
		fmt.Fprintf(out, "Gave the %q stage back to SST, and removed the %q stack from %s.\n", stage, e.record.Stack, e.record.Backend)
	}
	if _, err := os.Stat(found[stages[0]].record.Dir); err == nil && !dryRun {
		fmt.Fprintf(out, "The project's files are still in %s: delete them once you don't need them.\n", found[stages[0]].record.Dir)
	}
	return nil
}

// Preview prints what Eject would write, and put in each stack's config
func (e *Ejection) Preview(out io.Writer) {
	names := make([]string, 0, len(e.Files))
	for name := range e.Files {
		names = append(names, name)
	}
	sort.Strings(names)
	for _, name := range names {
		fmt.Fprintf(out, "// %s\n%s\n", name, e.Files[name])
	}
	eject.Preview(out, e.Plan)
	for _, sp := range e.Plan.Stacks {
		for _, setting := range e.Config[sp.Name] {
			kind := "a value"
			if setting.Secret {
				kind = "a secret"
			}
			fmt.Fprintf(out, "Would put %s in the %q stack's config, as %s, as the stage's provider had it.\n", setting.Key, sp.Name, kind)
		}
	}
	for _, line := range e.keptList() {
		fmt.Fprintf(out, "Would protect %s, which the module doesn't make.\n", line)
	}
	if text := e.manualText(); text != "" {
		fmt.Fprintf(out, "\nWhat would be left to do by hand:\n\n%s\n", text)
	}
	backend := e.Opts.Backend
	if backend == "" {
		backend = "the backend named with --backend"
	}
	fmt.Fprintf(out, "Would write the project in %s, and make its stacks in %s.\n", e.Opts.Dir, backend)
}
