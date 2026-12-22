// Package ejectapp ejects an SST app: it reads the states of the app's stages
// from its home and works out, with pkg/eject, a plain Pulumi program that
// makes the same resources. pkg/eject knows nothing of SST's apps, so what
// it needs to read them is here.
//
// Plan reads and works out the eject, which `sst eject --dry-run` prints,
// and Eject writes the project and moves each stage's state into a stack of
// it (https://github.com/sst-community/sst/issues/373).
package ejectapp

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/pulumi/pulumi/sdk/v3/go/common/apitype"
	"github.com/pulumi/pulumi/sdk/v3/go/common/resource"
	"github.com/sst/sst/v3/pkg/eject"
	"github.com/sst/sst/v3/pkg/project"
	"github.com/sst/sst/v3/pkg/project/provider"
	"github.com/sst/sst/v3/pkg/state"
)

// ReadStage reads a stage's state from the app's home with its secrets
// shown, as `pulumi stack export --show-secrets` prints a stack's, which is
// what eject.Build reads
func ReadStage(ctx context.Context, home provider.Home, app, stage string) ([]byte, error) {
	dir, err := os.MkdirTemp("", "sst-eject-")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(dir)
	path := filepath.Join(dir, "state.json")
	if err := provider.PullState(home, app, stage, path); err != nil {
		if errors.Is(err, provider.ErrStateNotFound) {
			return nil, fmt.Errorf("The %q stage has no state in the home sst eject reads: it isn't deployed, or it's in another AWS account than the stage sst eject runs on. Stages in another account are ejected on their own, with `--stage %s`, and an `--out` folder of their own.", stage, stage)
		}
		return nil, fmt.Errorf("Could not read the state of the %q stage: %w", stage, err)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var versioned apitype.VersionedCheckpoint
	if err := json.Unmarshal(data, &versioned); err != nil {
		return nil, fmt.Errorf("Could not read the state of the %q stage: %w", stage, err)
	}
	var checkpoint apitype.CheckpointV3
	if err := json.Unmarshal(versioned.Checkpoint, &checkpoint); err != nil {
		return nil, fmt.Errorf("Could not read the state of the %q stage: %w", stage, err)
	}
	if checkpoint.Latest == nil {
		return nil, fmt.Errorf("The %q stage's state has no resources.", stage)
	}
	// Without the marker, it was deployed with SST 4's components, which the
	// eject doesn't know
	if !slices.ContainsFunc(checkpoint.Latest.Resources, func(r apitype.ResourceV3) bool { return r.Type == project.MovedMarker }) && slices.ContainsFunc(checkpoint.Latest.Resources, func(r apitype.ResourceV3) bool { return strings.HasPrefix(string(r.Type), "sst:") }) {
		return nil, fmt.Errorf("The %q stage was deployed with SST 4's components, and sst eject ejects SST 5's. Move it with `sst migrate`, or deploy it with SST 5, then eject it.", stage)
	}
	if checkpoint.Latest.SecretsProviders != nil {
		passphrase, err := provider.GetPassphrase(home, app, stage)
		if err != nil {
			return nil, fmt.Errorf("Could not read the %q stage's passphrase: %w", stage, err)
		}
		if passphrase == "" {
			return nil, fmt.Errorf("The %q stage has no passphrase in the app's home, so its secrets can't be read.", stage)
		}
		// Decrypt sets the passphrase in the environment, which the Pulumi
		// CLI the eject runs after would make the new stacks with
		before, had := os.LookupEnv("PULUMI_CONFIG_PASSPHRASE")
		decrypted, err := state.Decrypt(ctx, passphrase, &checkpoint)
		if had {
			os.Setenv("PULUMI_CONFIG_PASSPHRASE", before)
		} else {
			os.Unsetenv("PULUMI_CONFIG_PASSPHRASE")
		}
		if err != nil {
			return nil, fmt.Errorf("Could not decrypt the state of the %q stage: %w", stage, err)
		}
		checkpoint = *decrypted
	}
	deployment, err := json.Marshal(checkpoint.Latest)
	if err != nil {
		return nil, err
	}
	return json.Marshal(apitype.UntypedDeployment{Version: 3, Deployment: deployment})
}

// Options says which app is ejected, from where, and to where
type Options struct {
	// The app's name, which is the Pulumi project's, so its URNs stay
	App string
	// Its stages, each a stack of the Pulumi project
	Stages []string
	// The folder of its sst.config.ts
	Root string
	// The folder the Pulumi project is written in
	Dir string
	// The Pulumi backend its stacks go in, like s3://my-pulumi-state
	Backend string
	// The secrets provider of its stacks, like awskms://alias/pulumi, or ""
	// for the backend's own
	SecretsProvider string
	// The day it's written, for the files' first line
	Date string
	// Each Node.js function is built in the program, with nodeBuild(), in
	// place of SST's last build, which the first `pulumi up` replaces
	Build bool
	// Fetch reads an object of the app's asset bucket, SST's last build of a
	// function, which has its links. Without it, they aren't copied.
	Fetch func(ctx context.Context, bucket, key string) ([]byte, error)
}

// Ejection is what an eject writes and moves, worked out before anything
// is changed
type Ejection struct {
	Opts Options
	Plan *eject.Plan
	// Each stage's state, with its secrets shown, by stage
	States map[string][]byte
	// What each stage's providers were configured with, by stage, for its
	// stack's config
	Config map[string][]eject.Setting
	// What the module doesn't make in each stage, by stage, like a resource
	// in one of the app's own: it's protected in the stack's state
	Kept map[string][]resource.URN
	// The AWS account each stage is in, by stage, which its stack's provider
	// is limited to
	Accounts map[string]account
	// The project's files besides the module, by their path in Dir
	Files map[string]string
	// What couldn't be done while it ejected, for what's left to do by hand
	Warnings []string
	// What run() returned, the stack's outputs
	Outputs []output
	// What the module was written from
	from eject.Options
}

// Plan reads each stage's state and works out the eject, without changing
// anything
func Plan(ctx context.Context, home provider.Home, opts Options) (*Ejection, error) {
	if len(opts.Stages) == 0 {
		return nil, fmt.Errorf("Name the stages to eject.")
	}
	e := &Ejection{Opts: opts, States: map[string][]byte{}, Config: map[string][]eject.Setting{}, Kept: map[string][]resource.URN{}, Accounts: map[string]account{}}
	var states []eject.StackState
	for _, stage := range opts.Stages {
		shown, err := ReadStage(ctx, home, opts.App, stage)
		if err != nil {
			return nil, err
		}
		e.States[stage] = shown
		states = append(states, eject.StackState{Stack: stage, Shown: shown})
	}
	e.from = eject.Options{Project: opts.App, Date: opts.Date, Root: opts.Root, Dir: opts.Dir, App: true, Build: opts.Build, Packages: packages(opts.Root)}
	plan, err := eject.Build(states, e.from)
	if err != nil {
		return nil, err
	}
	e.Plan = plan
	if len(plan.Skipped) > 0 {
		return nil, fmt.Errorf("The %q stage has none of SST's components, so there's nothing of it to eject.", plan.Skipped[0])
	}
	if err := e.project(); err != nil {
		return nil, err
	}
	return e, nil
}
