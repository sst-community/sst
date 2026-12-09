package main

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"log/slog"
	"os"
	"os/user"
	"strings"
	"time"

	"github.com/sst/sst/v3/cmd/sst/cli"
	"github.com/sst/sst/v3/cmd/sst/mosaic/dev"
	"github.com/sst/sst/v3/cmd/sst/mosaic/ui"
	"github.com/sst/sst/v3/internal/util"
	"github.com/sst/sst/v3/pkg/process"
	"github.com/sst/sst/v3/pkg/project"
	"github.com/sst/sst/v3/pkg/server"
	"github.com/sst/sst/v3/pkg/tunnel"
)

var CmdTunnel = &cli.Command{
	Name: "tunnel",
	Description: cli.Description{
		Short: "Start a tunnel",
		Long: strings.Join([]string{
			"Start a tunnel.",
			"",
			"```bash frame=\"none\"",
			"sst tunnel",
			"```",
			"",
			"If your app has a VPC with `bastion` enabled, you can use this to connect to it.",
			"This will forward traffic from the following ranges over SSH:",
			"- `10.0.4.0/22`",
			"- `10.0.12.0/22`",
			"- `10.0.0.0/22`",
			"- `10.0.8.0/22`",
			"",
			"The tunnel allows your local machine to access resources that are in the VPC.",
			"",
			":::note",
			"The tunnel is only available for apps that have a VPC with `bastion` enabled.",
			":::",
			"",
			"If you are running `sst dev`, this tunnel will be started automatically under the",
			"_Tunnel_ tab in the sidebar.",
			"",
			":::tip",
			"This is automatically started when you run `sst dev`.",
			":::",
			"",
			"You can start this manually if you want to connect to a different stage.",
			"",
			"```bash frame=\"none\"",
			"sst tunnel --stage production",
			"```",
			"",
			"This needs a network interface on your local machine. You can create this",
			"with the `sst tunnel install` command.",
		}, "\n"),
	},
	Run: func(c *cli.Cli) error {
		if tunnel.NeedsInstall() {
			return util.NewReadableError(nil, "The sst tunnel needs to be installed or upgraded. Run `sudo sst tunnel install`")
		}

		if tunnel.IsRunning() {
			return util.NewReadableError(nil, "Another tunnel process is already running. Stop it before starting a new one.")
		}

		cfgPath, err := c.Discover()
		if err != nil {
			return err
		}

		slog.Info("starting tunnel")

		var completed *project.CompleteEvent

		stage, err := c.Stage(cfgPath)
		if err != nil {
			return err
		}

		if url, err := server.Discover(cfgPath, stage); err == nil {
			completed, err = dev.Completed(c.Context, url)
			if err != nil {
				return err
			}
		} else {
			proj, err := c.InitProject()
			if err != nil {
				return err
			}
			completed, err = proj.GetCompleted(c.Context)
			if err != nil {
				return err
			}
		}

		if err != nil {
			return err
		}
		if len(completed.Tunnels) == 0 {
			return util.NewReadableError(nil, "No tunnels found for stage "+stage)
		}
		var tun project.Tunnel
		for _, item := range completed.Tunnels {
			tun = item
		}
		subnets := strings.Join(tun.Subnets, ",")
		// create a pipe so the child can detect parent death via EOF
		pipeRead, pipeWrite, err := os.Pipe()
		if err != nil {
			return err
		}
		// run as root
		tunnelCmd := process.CommandContext(c.Context, "sudo", tunnelStartArgs(subnets, tun.IP, tun.Username)...)
		tunnelCmd.Env = append(
			os.Environ(),
			"SST_SKIP_LOCAL=true",
			"SST_SKIP_DEPENDENCY_CHECK=true",
			"SSH_PRIVATE_KEY="+tun.PrivateKey,
			"SST_LOG="+strings.ReplaceAll(os.Getenv("SST_LOG"), ".log", "_sudo.log"),
		)
		tunnelCmd.Stdin = pipeRead
		tunnelCmd.Stdout = os.Stdout
		tunnelCmd.Cancel = func() error {
			// closing the write end signals EOF to child, which triggers cleanup
			return pipeWrite.Close()
		}
		slog.Info("starting tunnel", "cmd", tunnelCmd.Args)
		fmt.Println(ui.TEXT_HIGHLIGHT_BOLD.Render("Tunnel"))
		fmt.Println()
		fmt.Print(ui.TEXT_HIGHLIGHT_BOLD.Render("▤"))
		fmt.Println(ui.TEXT_NORMAL.Render("  " + tun.IP))
		fmt.Println()
		fmt.Print(ui.TEXT_SUCCESS_BOLD.Render("➜"))
		fmt.Println(ui.TEXT_NORMAL.Render("  Ranges"))
		for _, subnet := range tun.Subnets {
			fmt.Println(ui.TEXT_DIM.Render("   " + subnet))
		}
		fmt.Println()
		fmt.Println(ui.TEXT_DIM.Render("Waiting for connections..."))
		fmt.Println()
		// The stderr goes to a buffer and not a pipe we read, so Wait can give up on a
		// child that ignores the closed stdin, such as a root copy from before this
		// change, instead of hanging until it exits.
		var stderr bytes.Buffer
		tunnelCmd.Stderr = &stderr
		tunnelCmd.WaitDelay = 10 * time.Second
		if err := tunnelCmd.Start(); err != nil {
			pipeRead.Close()
			pipeWrite.Close()
			return err
		}
		pipeRead.Close() // parent doesn't need read end
		if err := tunnelCmd.Wait(); err != nil {
			slog.Info("tunnel process ended", "error", err)
		}
		output := stderr.String()
		if strings.Contains(output, "password is required") {
			return util.NewReadableError(nil, "Make sure you have installed the tunnel with `sudo sst tunnel install`")
		}
		// The tunnel only stops when sst asks it to. If it stopped on its own, say
		// why instead of exiting as if nothing happened.
		if c.Context.Err() == nil {
			return tunnelStoppedError(output)
		}
		return nil
	},
	Children: []*cli.Command{
		{
			Name: "install",
			Description: cli.Description{
				Short: "Install the tunnel",
				Long: strings.Join([]string{
					"Install the tunnel.",
					"",
					"To be able to create a tunnel, SST needs to create a network interface on your local",

					"",
					"```bash \"sudo\"",
					"sudo sst tunnel install",
					"```",
					"",
					"You only need to run this once on your machine.",
				}, "\n"),
			},
			Run: func(c *cli.Cli) error {
				currentUser, err := user.Current()
				if err != nil {
					return err
				}
				if currentUser.Uid != "0" {
					return util.NewReadableError(nil, "You need to run this command as root")
				}
				err = tunnel.Install()
				if err != nil {
					return err
				}
				ui.Success("Tunnel installed successfully.")
				return nil
			},
		},
		{
			Name: "start",
			Description: cli.Description{
				Short: "Start the tunnel",
				Long: strings.Join([]string{
					"Start the tunnel.",
					"",
					"This will start the tunnel.",
					"",
					"This is required for the tunnel to work.",
				}, "\n"),
			},
			Hidden: true,
			Flags: []cli.Flag{
				{
					Name: "subnets",
					Type: "string",
					Description: cli.Description{
						Short: "The subnet to use for the tunnel",
						Long:  "The subnet to use for the tunnel",
					},
				},
				{
					Name: "host",
					Type: "string",
					Description: cli.Description{
						Short: "The host to use for the tunnel",
						Long:  "The host to use for the tunnel",
					},
				},
				{
					Name: "port",
					Type: "string",
					Description: cli.Description{
						Short: "The port to use for the tunnel",
						Long:  "The port to use for the tunnel",
					},
				},
				{
					Name: "user",
					Type: "string",
					Description: cli.Description{
						Short: "The user to use for the tunnel",
						Long:  "The user to use for the tunnel",
					},
				},
			},
			Run: func(c *cli.Cli) error {
				subnets := strings.Split(c.String("subnets"), ",")
				host := c.String("host")
				port := c.String("port")
				user := c.String("user")
				if port == "" {
					port = "22"
				}
				// Watch stdin before anything is set up, so a parent that dies while the
				// interface and routes are being created still stops the tunnel.
				ctx, cancel := context.WithCancel(c.Context)
				defer cancel()
				// Detect parent death via stdin EOF. Only when stdin is the pipe the
				// parent made: run by hand with stdin on /dev/null or a closed stdin,
				// the tunnel would stop as soon as it started.
				if info, err := os.Stdin.Stat(); err == nil && info.Mode()&os.ModeNamedPipe != 0 {
					go func() {
						io.Copy(io.Discard, os.Stdin)
						slog.Info("stdin closed, shutting down tunnel")
						cancel()
					}()
				}
				slog.Info("starting tunnel", "subnet", subnets, "host", host, "port", port)
				err := tunnel.Start(subnets...)
				if err != nil {
					return err
				}
				defer tunnel.Stop()
				slog.Info("tunnel started")
				err = tunnel.StartProxy(
					ctx,
					user,
					host+":"+port,
					[]byte(os.Getenv("SSH_PRIVATE_KEY")),
				)
				if err != nil {
					slog.Error("failed to start tunnel", "error", err)
				}
				return nil
			},
		},
	},
}

// tunnelPreservedEnv is what the root tunnel process needs from sst's
// environment. sudo-rs, the default sudo from Ubuntu 25.10, ignores -E, so
// they are named with --preserve-env as well, which it and classic sudo both
// take. The sudoers rule from `sst tunnel install` has SETENV, which allows
// it.
var tunnelPreservedEnv = []string{
	"SSH_PRIVATE_KEY",
	"SST_LOG",
	"SST_SKIP_LOCAL",
	"SST_SKIP_DEPENDENCY_CHECK",
}

// tunnelStartArgs are the arguments to sudo that start the root tunnel process.
func tunnelStartArgs(subnets, host, user string) []string {
	return []string{
		"-n", "-E", "--preserve-env=" + strings.Join(tunnelPreservedEnv, ","),
		tunnel.BINARY_PATH, "tunnel", "start",
		"--subnets", subnets,
		"--host", host,
		"--user", user,
		"--print-logs",
	}
}

// tunnelStoppedError is the error for a root tunnel process that stopped
// without sst asking it to, from what it and sudo printed: its last error
// or panic, or the last line from sudo.
func tunnelStoppedError(stderr string) error {
	reason := ""
	for _, line := range strings.Split(stderr, "\n") {
		line = strings.TrimSpace(line)
		if strings.Contains(line, "'-E' is ignored") {
			// sudo-rs's warning, printed every time
			continue
		}
		if i := strings.Index(line, "level=ERROR "); i >= 0 {
			reason = line[i+len("level=ERROR "):]
		} else if strings.HasPrefix(line, "sudo") || strings.HasPrefix(line, "panic:") {
			reason = line
		}
	}
	if reason == "" {
		return util.NewReadableError(nil, "The tunnel stopped unexpectedly")
	}
	return util.NewReadableError(nil, "The tunnel stopped unexpectedly: "+reason)
}
