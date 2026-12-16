package main

import (
	"fmt"
	"io"
	"log/slog"
	"maps"
	neturl "net/url"
	"os"
	"os/exec"
	"path/filepath"
	goruntime "runtime"
	"slices"
	"strings"
	"time"

	"github.com/kballard/go-shellquote"
	"github.com/sst/sst/v3/cmd/sst/cli"
	"github.com/sst/sst/v3/cmd/sst/mosaic/aws"
	"github.com/sst/sst/v3/cmd/sst/mosaic/cloudflare"
	"github.com/sst/sst/v3/cmd/sst/mosaic/deployer"
	"github.com/sst/sst/v3/cmd/sst/mosaic/dev"
	"github.com/sst/sst/v3/cmd/sst/mosaic/monoplexer"
	"github.com/sst/sst/v3/cmd/sst/mosaic/multiplexer"
	"github.com/sst/sst/v3/cmd/sst/mosaic/socket"
	"github.com/sst/sst/v3/cmd/sst/mosaic/ui"
	"github.com/sst/sst/v3/cmd/sst/mosaic/watcher"
	"github.com/sst/sst/v3/internal/util"
	"github.com/sst/sst/v3/pkg/bus"
	"github.com/sst/sst/v3/pkg/flag"
	"github.com/sst/sst/v3/pkg/process"
	"github.com/sst/sst/v3/pkg/project"
	"github.com/sst/sst/v3/pkg/project/path"
	"github.com/sst/sst/v3/pkg/runtime"
	"github.com/sst/sst/v3/pkg/server"
	"golang.org/x/sync/errgroup"
)

func CmdMosaic(c *cli.Cli) error {
	cwd, _ := os.Getwd()
	var wg errgroup.Group

	child := os.Getenv("SST_CHILD")
	// spawning child process
	if len(c.Arguments()) > 0 || child != "" {
		args := c.Arguments()
		slog.Info("dev mode with target", "args", c.Arguments())
		cfgPath, err := c.Discover()
		stage, err := c.Stage(cfgPath)
		if err != nil {
			return err
		}
		url, err := server.Discover(cfgPath, stage)
		if err != nil {
			return err
		}
		slog.Info("found server")
		evts, err := dev.Stream(c.Context, url, project.CompleteEvent{})
		if err != nil {
			return err
		}
		cwd, _ := os.Getwd()
		currentDir := cwd
		for {
			nodeBinPath := filepath.Join(currentDir, "node_modules", ".bin")
			newPath := nodeBinPath + string(os.PathListSeparator) + os.Getenv("PATH")
			os.Setenv("PATH", newPath)
			parentDir := filepath.Dir(currentDir)
			if parentDir == currentDir {
				break
			}
			currentDir = parentDir
		}
		var cmd *exec.Cmd
		var last *dev.EnvResponse
		processExited := make(chan bool)
		timeout := time.Hour * 24
		timer := time.NewTimer(timeout)
		defer timer.Stop()

		for {
			select {
			case <-c.Context.Done():
				return nil
			case <-processExited:
				c.Cancel()
				continue
			case <-timer.C:
				last = nil
				go func() {
					evts <- true
				}()
				fmt.Println("\n" + ui.TEXT_DIM.Render("[timeout]"))
				timer.Reset(timeout)
				continue
			case _, ok := <-evts:
				if !ok {
					return nil
				}
				query := "directory=" + neturl.QueryEscape(cwd)
				if child != "" {
					query = "name=" + neturl.QueryEscape(child)
				}
				nextEnv, err := dev.Env(c.Context, query, url)
				if err != nil {
					return err
				}
				if accessKeyID := nextEnv.Env["AWS_ACCESS_KEY_ID"]; accessKeyID != "" && timeout != time.Minute*45 {
					timeout = time.Minute * 45
					if !timer.Stop() {
						select {
						case <-timer.C:
						default:
						}
					}
					timer.Reset(timeout)
				}
				if last == nil || diff(last.Env, nextEnv.Env) || last.Command != nextEnv.Command {
					if cmd != nil && cmd.Process != nil {
						process.Kill(cmd.Process)
						<-processExited
						fmt.Println("\n[restarting]")
					}
					fields := args
					if len(fields) == 0 {
						// Without arguments this process was started as SST_CHILD, so child
						// is the dev command's name.
						fields, err = parseDevCommand(child, nextEnv.Command)
						if err != nil {
							return err
						}
					}
					cmd = process.Command(
						fields[0],
						fields[1:]...,
					)
					cmd.Env = nextEnv.Inherit(os.Environ())
					cmd.Env = append(cmd.Env, "FORCE_COLOR=1")
					for k, v := range nextEnv.Env {
						cmd.Env = append(cmd.Env, fmt.Sprintf("%s=%s", k, v))
					}
					process.DetachSession(cmd)
					cmd.Stdin = os.Stdin
					cmd.Stdout = os.Stdout
					cmd.Stderr = os.Stderr
					if child != "" && flag.SST_LOG_CHILDREN {
						slog.Info("creating log file for child process")
						file, err := os.Create(filepath.Join(path.ResolveLogDir(cfgPath), child+".log"))
						if err != nil {
							return err
						}
						cmd.Stdout = io.MultiWriter(file, os.Stdout)
						cmd.Stderr = io.MultiWriter(file, os.Stderr)
					}
					cmd.Start()
					go func() {
						cmd.Wait()
						processExited <- true
					}()
				}
				last = nextEnv
			}
		}
	}

	if os.Getenv("SST_SERVER") != "" {
		return util.NewReadableError(nil, "The dev command for this process does not look right. Check your dev script in package.json to make sure it is simply starting your process and not running `sst dev`. More info here: https://sst-community.github.io/sst/docs/reference/cli/#dev")
	}

	p, err := c.InitDev()
	if err != nil {
		return err
	}
	policyPath := c.String("policy")
	if policyPath != "" {
		if _, err := p.ResolvePolicyPackPath(policyPath); err != nil {
			return util.NewReadableError(nil, err.Error())
		}
	}
	slog.Info("mosaic", "project", p.PathRoot())

	wg.Go(func() error {
		defer c.Cancel()
		return watcher.Start(c.Context, watcher.WatchConfig{
			Root:  p.PathWatch(),
			Watch: p.Watch(),
		})
	})

	server, err := server.New()
	if err != nil {
		return err
	}
	removeServerFile, err := server.WriteDiscoveryFile(p.PathConfig(), p.Stage())
	if err != nil {
		return err
	}
	defer removeServerFile()

	// sst dev's routes are there before the server serves (server.Start), as
	// the UI asks for them as soon as it's ready
	devRoutes := dev.Register(p, server)
	wg.Go(func() error {
		defer c.Cancel()
		return devRoutes.Run(c.Context)
	})

	wg.Go(func() error {
		evts := bus.Subscribe(&runtime.BuildInput{})
		for {
			select {
			case <-c.Context.Done():
				return nil
			case evt := <-evts:
				switch evt := evt.(type) {
				case *runtime.BuildInput:
					p.Runtimes().AddTarget(evt)
				}
			}
		}
	})

	os.Setenv("SST_SERVER", server.URL())
	for name, a := range p.Providers() {
		args := a
		switch name {
		case "aws":
			if flag.SST_SKIP_APPSYNC {
				continue
			}
			wg.Go(func() error {
				defer c.Cancel()
				return aws.Start(c.Context, p, server, args.(map[string]interface{}))
			})
		case "cloudflare":
			wg.Go(func() error {
				defer c.Cancel()
				return cloudflare.Start(c.Context, p, args.(map[string]interface{}))
			})
		}
	}

	wg.Go(func() error {
		defer c.Cancel()
		return server.Start(c.Context, p)
	})

	// the SST Console's local connection, on a listener of its own, for an
	// SST app: the Console doesn't show a plain Pulumi program's stacks
	serveConsole := !flag.SST_NO_CONSOLE && c.DevCommand()[0] == "dev"
	wg.Go(func() error {
		return socket.Start(c.Context, p, serveConsole)
	})

	currentExecutable, _ := os.Executable()
	// a pane runs the dev loop's command again: sst dev, or sst pulumi dev
	devCommand := append([]string{currentExecutable}, c.DevCommand()...)

	mode := c.String("mode")

	if mode == "" {
		mode = "multi"
		if goruntime.GOOS == "windows" {
			mode = "mono"
		}
	}

	evts := bus.Subscribe(&project.CompleteEvent{})

	wg.Go(func() error {
		defer c.Cancel()
		return deployer.Start(c.Context, p, server, policyPath)
	})

	if mode == "multi" {
		multi, err := multiplexer.New()
		if err != nil {
			return err
		}
		multiEnv := paneEnv(c.Env(), server.URL(), p.Stage())
		// The SST pane warns about an SST_WATCHER_DEBOUNCE that can't be read.
		// c.Env() is from before the project's .env was loaded, so the value is
		// passed on, clipped again for the reason paneEnv gives.
		if value, ok := os.LookupEnv("SST_WATCHER_DEBOUNCE"); ok {
			multiEnv = slices.Clip(append(multiEnv, "SST_WATCHER_DEBOUNCE="+value))
		}
		serverURL := server.URL()
		_, hasAWS := p.Providers()["aws"]
		showWorkers := p.Home() == "cloudflare" && !hasAWS
		fnTitle := "Functions"
		fnFilter := "function"
		if showWorkers {
			fnTitle = "Workers"
			fnFilter = "worker"
		}
		multi.AddProcess(multiplexer.PaneConfig{
			Key:       "deploy",
			Args:      []string{currentExecutable, "ui", "--filter=sst"},
			Icon:      "⑆",
			Title:     "SST",
			Autostart: true,
			Env:       append(multiEnv, "SST_LOG="+p.PathLog("ui-deploy")),
		})
		if pane, ok := journalPane(currentExecutable); ok {
			pane.Env = append(multiEnv, "SST_LOG="+p.PathLog("ui-journal"))
			multi.AddProcess(pane)
		}
		multi.AddProcess(multiplexer.PaneConfig{
			Key:            "function",
			Args:           []string{currentExecutable, "ui", "--filter=" + fnFilter},
			Icon:           "λ",
			Title:          fnTitle,
			Autostart:      true,
			Filterable:     true,
			FilterTitle:    fnTitle,
			FilterSubtitle: "Select to filter logs",
			OnFilterChanged: func(value string) {
				bus.Publish(&ui.PaneFilterEvent{PaneKey: "function", Value: value})
			},
			ListOptions: func() []multiplexer.FilterOption {
				completed, err := dev.Completed(c.Context, serverURL)
				if err != nil || completed == nil {
					return nil
				}
				var options []multiplexer.FilterOption
				for _, name := range slices.Sorted(maps.Keys(completed.Functions)) {
					handler := completed.Functions[name].Handler
					if handler == "" {
						handler = name
					}
					options = append(options, multiplexer.FilterOption{
						Label:       name,
						Description: handler,
						Value:       name,
					})
				}
				return options
			},
			Env: append(multiEnv, "SST_LOG="+p.PathLog("ui-function")),
		})
		defer func() {
			multi.Exit()
		}()
		go func() {
			multi.Start()
		}()
		wg.Go(func() error {
			defer c.Cancel()
			for {
				select {
				case <-c.Context.Done():
					return nil
				case unknown := <-evts:
					switch evt := unknown.(type) {
					case *project.CompleteEvent:
						for _, d := range evt.Devs {
							// A command that doesn't parse still gets its pane. The pane's
							// process reports the error, and the rest of sst dev keeps running.
							if strings.TrimSpace(d.Command) == "" {
								continue
							}
							dir := filepath.Join(cwd, d.Directory)
							title := d.Title
							if title == "" {
								title = d.Name
							}
							multi.AddProcess(multiplexer.PaneConfig{
								Key:       d.Name,
								Args:      slices.Clone(devCommand),
								Icon:      "→",
								Title:     title,
								Cwd:       dir,
								Killable:  true,
								Autostart: d.Autostart,
								Env:       append([]string{"SST_CHILD=" + d.Name}, multiEnv...),
							})
						}
						for name := range evt.Tunnels {
							multi.AddProcess(multiplexer.PaneConfig{
								Key:       "tunnel",
								Args:      []string{currentExecutable, "tunnel", "--stage", p.Stage()},
								Icon:      "⇌",
								Title:     "Tunnel",
								Killable:  true,
								Autostart: true,
								Env:       append(multiEnv, "SST_LOG="+p.PathLog("tunnel_"+name)),
							})
						}
						if len(evt.Tasks) > 0 {
							multi.AddProcess(multiplexer.PaneConfig{
								Key:            "task",
								Args:           []string{currentExecutable, "ui", "--filter=task"},
								Icon:           "⧉",
								Title:          "Tasks",
								Autostart:      true,
								Filterable:     true,
								FilterTitle:    "Tasks",
								FilterSubtitle: "Select a task to filter logs",
								OnFilterChanged: func(value string) {
									bus.Publish(&ui.PaneFilterEvent{PaneKey: "task", Value: value})
								},
								ListOptions: func() []multiplexer.FilterOption {
									completed, err := dev.Completed(c.Context, serverURL)
									if err != nil || completed == nil {
										return nil
									}
									var options []multiplexer.FilterOption
									for name, t := range completed.Tasks {
										desc := ""
										if t.Command != nil {
											desc = *t.Command
										}
										options = append(options, multiplexer.FilterOption{
											Label:       name,
											Description: desc,
											Value:       name,
										})
									}
									return options
								},
								Env: append(multiEnv, "SST_LOG="+p.PathLog("ui-task")),
							})
						}
						multi.CheckFilter("function", slices.Collect(maps.Keys(evt.Functions)))
						var taskNames []string
						for name := range evt.Tasks {
							taskNames = append(taskNames, name)
						}
						multi.CheckFilter("task", taskNames)
						break
					}
				}
			}
		})
	}

	if mode == "basic" {
		wg.Go(func() error {
			<-server.Ready
			return CmdUI(c)
		})
	}

	if mode == "mono" {
		mono := monoplexer.New()
		_, hasAWS := p.Providers()["aws"]
		fnTitle := "Function"
		fnFilter := "function"
		if p.Home() == "cloudflare" && !hasAWS {
			fnTitle = "Worker"
			fnFilter = "worker"
		}
		mono.AddProcess("deploy", []string{currentExecutable, "ui", "--filter=sst"}, "", "SST", true)
		if pane, ok := journalPane(currentExecutable); ok {
			mono.AddProcess(pane.Key, pane.Args, "", pane.Title, true)
		}
		mono.AddProcess("function", []string{currentExecutable, "ui", "--filter=" + fnFilter}, "", fnTitle, true)

		wg.Go(func() error {
			defer c.Cancel()
			return mono.Start(c.Context)
		})

		wg.Go(func() error {
			defer c.Cancel()
			for {
				select {
				case <-c.Context.Done():
					return nil
				case unknown := <-evts:
					switch evt := unknown.(type) {
					case *project.CompleteEvent:
						for _, d := range evt.Devs {
							if strings.TrimSpace(d.Command) == "" {
								continue
							}
							// A command that doesn't parse is started without arguments, so
							// its process reports the error and the rest of sst dev keeps running.
							args := slices.Clone(devCommand)
							if words, err := parseDevCommand(d.Name, d.Command); err == nil {
								args = append(append(args, "--"), words...)
							}
							dir := filepath.Join(cwd, d.Directory)
							title := d.Title
							if title == "" {
								title = d.Name
							}
							mono.AddProcess(
								d.Name,
								args,
								dir,
								title,
								d.Autostart,
								"SST_CHILD="+d.Name,
							)
						}
						for range evt.Tunnels {
							mono.AddProcess("tunnel", []string{currentExecutable, "tunnel", "--stage", p.Stage()}, "", "Tunnel", true)
						}
						break
					}
				}
			}
		})
	}

	err = wg.Wait()
	slog.Info("done mosaic", "err", err)
	return err
}

// journalPane is the pane, right below SST's, that shows the journaling
// backend's lines. There's one only when the backend runs and prints them.
func journalPane(executable string) (multiplexer.PaneConfig, bool) {
	if !flag.SST_PULUMI_JOURNALING || !flag.SST_PULUMI_JOURNALING_LOGS {
		return multiplexer.PaneConfig{}, false
	}
	return multiplexer.PaneConfig{
		Key:       "journal",
		Args:      []string{executable, "ui", "--filter=journal"},
		Icon:      "≡",
		Title:     "Pulumi Backend",
		Autostart: true,
	}, true
}

// paneEnv is the environment every pane of the multiplexer starts from, a copy
// with no room after its end: each pane appends its own SST_LOG, and an append
// into that room would write every pane's into the same slot, which a pane
// started again later reads back.
func paneEnv(base []string, serverURL string, stage string) []string {
	return slices.Clip(slices.Concat(base, []string{"SST_SERVER=" + serverURL, "SST_STAGE=" + stage}))
}

// parseDevCommand parses the command of the dev named name, and names it in the
// error. The error is readable, so the CLI prints it instead of a generic one.
func parseDevCommand(name string, command string) ([]string, error) {
	fields, err := parseCommand(command)
	if err != nil {
		return nil, util.NewReadableError(err, fmt.Sprintf("invalid dev command for %q: %v", name, err))
	}
	return fields, nil
}

func parseCommand(command string) ([]string, error) {
	if strings.TrimSpace(command) == "" {
		return nil, fmt.Errorf("command is empty")
	}

	fields, err := shellquote.Split(command)
	if err != nil {
		return nil, err
	}
	if len(fields) == 0 {
		return nil, fmt.Errorf("command is empty")
	}
	return fields, nil
}

func diff(a map[string]string, b map[string]string) bool {
	if len(a) != len(b) {
		return true
	}
	for k, v := range a {
		if strings.HasPrefix(k, "AWS_") {
			continue
		}
		if b[k] != v {
			return true
		}
	}
	return false
}
