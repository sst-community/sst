package main

import (
	"context"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/aws/aws-sdk-go-v2/service/s3"
	"github.com/sst/sst/v3/cmd/sst/cli"
	"github.com/sst/sst/v3/internal/util"
	"github.com/sst/sst/v3/pkg/eject"
	"github.com/sst/sst/v3/pkg/ejectapp"
	"github.com/sst/sst/v3/pkg/project/provider"
	"github.com/sst/sst/v3/pkg/pulumidev"
)

var CmdEject = &cli.Command{
	// SST 5's alone
	Contract: 1,
	Name:     "eject",
	Description: cli.Description{
		Short: "Write a Pulumi program's SST components as Pulumi's own resources",
		Long: strings.Join([]string{
			"In a Pulumi program that uses SST's components, writes them as Pulumi's own resources, from the state of the project's stacks, so the program needs nothing of SST's.",
			"",
			"```bash frame=\"none\"",
			"sst eject",
			"```",
			"",
			"It writes `sst-ejected.ts` beside `Pulumi.yaml`, one program for every stack with SST's components in it. Each of SST's components is a Pulumi component there, of the same type and name, and each of its parts is the same resource as before, with the inputs it was last deployed with, so every resource keeps its URN and nothing changes in the cloud. A secret input, and a value that isn't the same in every stack, like a resource's name, is put in each stack's config, under `sst-ejected`, and read from there. A value with a reference in it that isn't the same is picked by stack, and what only some stacks have is made only on those.",
			"",
			"Then it takes SST's own resources out of each stack's state, without deleting what they made: a site's files and a router's routes stay as last deployed. What `addEnvironment` added to a function goes in its environment, which the first `pulumi up` updates in place to what it already is. A function keeps the code SST last built, in the asset bucket. For a function on Node.js, it writes `sst-ejected-build.ts`, a build with esbuild a function can be switched to.",
			"",
			"It saves each stack's state from before in a file beside `Pulumi.yaml` first, and says what to change in the program. It doesn't change the program itself.",
			"",
			"With `--dry-run`, it prints what it would write and take out of the state, and changes nothing.",
			"",
			"It ejects every stack of the project together, and refuses if it can't eject one without a change in the cloud, like a stack last deployed by `sst pulumi dev`.",
			"",
			"In an SST app's folder, it ejects the app's stages to a Pulumi project of their own: the stages named with `--stages`, or the stage it runs on. It writes the project in the folder named with `--out`, `pulumi` by default, and makes a stack of it for each stage, of the same name, in the Pulumi backend named with `--backend`.",
			"",
			"```bash frame=\"none\"",
			"sst eject --stages production,staging --backend s3://my-pulumi-state",
			"```",
			"",
			"The project's name is the app's, so each resource keeps its URN. Beside the module, it writes `Pulumi.yaml`, `index.ts`, which calls it and exports what `run()` returned, `package.json`, with Pulumi's packages at the versions the stages were deployed with, and `tsconfig.json`. In each stack's config, it puts what the stage's providers were configured with, like `aws:region` and SST's default tags, and the values of the module's that differ by stack. Then it imports each stage's state into its stack, with SST's own resources taken out, and its secrets encrypted by the stack's secrets provider: the backend's own, or the one named with `--secrets-provider`. Nothing changes in the cloud.",
			"",
			"Pulumi uses the shell's AWS credentials, as the profile `app()` names isn't in the state, so each stack is limited to the account its stage is in, with `aws:allowedAccountIds`. Set `AWS_PROFILE` when you run `pulumi`.",
			"",
			"What it can't do, like a value `run()` worked out that no part has as an output, it lists at the end, with what to do about each, and writes in `EJECTED.md`.",
			"",
			"Each function keeps the code SST last built. It copies each Node.js function's links out of SST's build, so a function switched to `nodeBuild()` keeps reading them with `Resource`. With `--build`, it writes every Node.js function with `nodeBuild()`, so the first `pulumi up` deploys a build of each made in the program.",
			"",
			"It holds each stage's lock while it runs, and leaves SST's copy of each state as it was. After, SST refuses to deploy, remove or refresh an ejected stage. Before a stack has had a deploy, `--undo` gives its stage back to SST, and removes the stack.",
			"",
			"```bash frame=\"none\"",
			"sst eject --undo --stages production,staging",
			"```",
			"",
			"With `--dry-run`, it prints the module it would write for the stages, or with `--undo` what it would give back, and changes nothing.",
			"",
			"It uses the `pulumi` on the PATH, or the one SST installed.",
		}, "\n"),
	},
	Flags: []cli.Flag{
		{
			Name: "dry-run",
			Type: "bool",
			Description: cli.Description{
				Short: "Print what it would do, and change nothing",
				Long:  "Print the module it would write and what it would take out of the state, and change nothing.",
			},
		},
		{
			Name: "out",
			Type: "string",
			Description: cli.Description{
				Short: "The folder to write an SST app's Pulumi project in",
				Long:  "In an SST app, the folder to write the Pulumi project in, which has to be empty or not there. Default: `pulumi`, beside `sst.config.ts`.",
			},
		},
		{
			Name: "backend",
			Type: "string",
			Description: cli.Description{
				Short: "The Pulumi backend for an SST app's stacks",
				Long:  "In an SST app, the Pulumi backend to make the stacks in, like `s3://my-pulumi-state`, `file:///path/to/state` or `https://api.pulumi.com`. It's written in `Pulumi.yaml`.",
			},
		},
		{
			Name: "secrets-provider",
			Type: "string",
			Description: cli.Description{
				Short: "The secrets provider for an SST app's stacks",
				Long:  "In an SST app, the secrets provider to make the stacks with, like `awskms://alias/pulumi`, as `pulumi stack init` takes it. Default: the backend's own, which for a backend that isn't Pulumi Cloud is a passphrase, read from `PULUMI_CONFIG_PASSPHRASE`.",
			},
		},
		{
			Name: "build",
			Type: "bool",
			Description: cli.Description{
				Short: "Build an SST app's Node.js functions in the Pulumi project",
				Long:  "In an SST app, write each Node.js function with `nodeBuild()`, which builds its code with esbuild in the Pulumi program, in place of the build SST last made. Its links are copied out of SST's build, so `Resource` keeps working. The first `pulumi up` deploys the new builds.",
			},
		},
		{
			Name: "undo",
			Type: "bool",
			Description: cli.Description{
				Short: "Give an SST app's ejected stages back to SST",
				Long:  "In an SST app, give the stages back to SST, and remove their stacks, which only works before a stack has had a deploy.",
			},
		},
		{
			Name: "stages",
			Type: "string",
			Description: cli.Description{
				Short: "The stages of an SST app to eject",
				Long:  "In an SST app, the stages to eject, separated by commas, like `production,staging`. Each becomes a stack of the Pulumi project. Without it, the stage it runs on.",
			},
		},
	},
	Run: func(c *cli.Cli) error {
		if !c.IsPulumiProgram() && c.IsSSTApp() {
			return ejectApp(c)
		}
		if !c.IsPulumiProgram() {
			return util.NewReadableError(nil, "sst eject is for an SST app, or a Pulumi program that uses SST's components, run in its folder, and there's no sst.config.ts or Pulumi.yaml here or above.")
		}
		for _, flag := range []string{"stages", "out", "backend", "secrets-provider"} {
			if c.String(flag) != "" {
				return util.NewReadableError(nil, "--"+flag+" is for an SST app. In a Pulumi program, sst eject ejects every stack together, beside Pulumi.yaml.")
			}
		}
		if c.Bool("build") {
			return util.NewReadableError(nil, "--build is for an SST app. In a Pulumi program, switch a function to nodeBuild() as the comment above it says.")
		}
		if c.Bool("undo") {
			return util.NewReadableError(nil, "--undo is for an SST app. In a Pulumi program, sst eject says how to put each stack's state back.")
		}
		cfgPath := c.String("config")
		if cfgPath == "" {
			var err error
			if cfgPath, err = pulumidev.Discover(); err != nil {
				return err
			}
		}
		return eject.Run(c.Context, cfgPath, c.String("stage"), c.Bool("dry-run"), os.Stdout)
	},
}

// ejectApp ejects an SST app's stages to a Pulumi project, or undoes it
func ejectApp(c *cli.Cli) error {
	p, err := c.InitProject()
	if err != nil {
		return err
	}
	defer p.Cleanup()
	stages := []string{p.App().Stage}
	if list := c.String("stages"); list != "" {
		stages = nil
		for _, stage := range strings.Split(list, ",") {
			if stage = strings.TrimSpace(stage); stage != "" && !slices.Contains(stages, stage) {
				stages = append(stages, stage)
			}
		}
		if len(stages) == 0 {
			return util.NewReadableError(nil, "--stages names no stage. Name them separated by commas, like --stages production,staging.")
		}
	}
	if c.Bool("undo") {
		for _, flag := range []string{"out", "backend", "secrets-provider"} {
			if c.String(flag) != "" {
				return util.NewReadableError(nil, "--"+flag+" isn't for --undo, which takes out what the eject made, where it made it.")
			}
		}
		if c.Bool("build") {
			return util.NewReadableError(nil, "--build isn't for --undo.")
		}
		return ejectapp.Undo(c.Context, p.Backend(), p.App().Name, stages, c.Bool("dry-run"), os.Stdout)
	}
	root := filepath.Dir(p.PathConfig())
	dir := filepath.Join(root, "pulumi")
	if out := c.String("out"); out != "" {
		if dir, err = filepath.Abs(out); err != nil {
			return err
		}
	}
	opts := ejectapp.Options{
		App:             p.App().Name,
		Stages:          stages,
		Root:            root,
		Dir:             dir,
		Backend:         c.String("backend"),
		SecretsProvider: c.String("secrets-provider"),
		Date:            time.Now().Format("2006-01-02"),
		Build:           c.Bool("build"),
	}
	// SST's last build of each function, in the asset bucket, which has its
	// links
	if found, ok := p.Provider("aws"); ok {
		if aws, ok := found.(*provider.AwsProvider); ok {
			// A build uploaded in parts has no checksum of the whole, which
			// the SDK would warn of on every read
			quiet := func(o *s3.Options) { o.DisableLogOutputChecksumValidationSkipped = true }
			client := s3.NewFromConfig(aws.Config(), quiet)
			opts.Fetch = func(ctx context.Context, bucket, key string) ([]byte, error) {
				// The bucket of a region the app's provider isn't in, as for
				// a function given a provider of another region
				in := client
				location, locationErr := client.GetBucketLocation(ctx, &s3.GetBucketLocationInput{Bucket: &bucket})
				if locationErr == nil {
					region := string(location.LocationConstraint)
					if region == "" {
						region = "us-east-1"
					}
					if region != aws.Config().Region {
						in = s3.NewFromConfig(aws.Config(), quiet, func(o *s3.Options) { o.Region = region })
					}
				}
				result, err := in.GetObject(ctx, &s3.GetObjectInput{Bucket: &bucket, Key: &key})
				if err != nil {
					if locationErr != nil {
						err = fmt.Errorf("%w (and the bucket's region couldn't be read: %v)", err, locationErr)
					}
					return nil, err
				}
				defer result.Body.Close()
				return io.ReadAll(result.Body)
			}
		}
	}
	if c.Bool("dry-run") {
		e, err := ejectapp.Plan(c.Context, p.Backend(), opts)
		if err != nil {
			return util.NewReadableError(err, err.Error())
		}
		e.Preview(os.Stdout)
		return nil
	}
	return ejectapp.Eject(c.Context, p.Backend(), p.Version(), opts, os.Stdout)
}
