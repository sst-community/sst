package main

import (
	"slices"
	"strings"
	"testing"

	"github.com/sst/sst/v3/pkg/tunnel"
)

// sudo-rs ignores -E, so the variables the root tunnel process needs, the SSH
// key most of all, have to be named with --preserve-env.
func TestTunnelStartArgsPreserveEnv(t *testing.T) {
	args := tunnelStartArgs("10.0.0.0/22,10.0.4.0/22", "1.2.3.4", "ec2-user")
	var preserved []string
	for _, arg := range args {
		if list, ok := strings.CutPrefix(arg, "--preserve-env="); ok {
			preserved = append(preserved, strings.Split(list, ",")...)
		}
	}
	for _, name := range []string{"SSH_PRIVATE_KEY", "SST_LOG", "SST_SKIP_LOCAL", "SST_SKIP_DEPENDENCY_CHECK"} {
		if !slices.Contains(preserved, name) {
			t.Errorf("%s is not passed with --preserve-env: %q", name, args)
		}
	}
	// Classic sudo still gets -E, so it passes the whole environment as before.
	if !slices.Contains(args, "-E") || !slices.Contains(args, "-n") {
		t.Errorf("-n or -E is missing: %q", args)
	}
	want := []string{tunnel.BINARY_PATH, "tunnel", "start", "--subnets", "10.0.0.0/22,10.0.4.0/22", "--host", "1.2.3.4", "--user", "ec2-user", "--print-logs"}
	i := slices.Index(args, tunnel.BINARY_PATH)
	if i < 0 || !slices.Equal(args[i:], want) {
		t.Errorf("the command after the sudo flags is %q, want %q", args, want)
	}
}

func TestTunnelStoppedError(t *testing.T) {
	cases := []struct {
		name, stderr, want string
	}{
		{
			// what sudo-rs 0.2.13 and the tunnel printed without the key
			name: "error from the tunnel",
			stderr: "sudo: preserving the entire environment is not supported, '-E' is ignored\n" +
				`time=2026-06-10T07:07:37.000Z level=ERROR msg="failed to execute command" command="[ip link set dev sst down]" error="exit status 1"` + "\n" +
				`time=2026-06-10T07:07:37.000Z level=INFO msg="tunnel started"` + "\n" +
				`time=2026-06-10T07:07:37.000Z level=ERROR msg="failed to start tunnel" error="ssh: no key found"` + "\n" +
				`time=2026-06-10T07:07:37.000Z level=INFO msg="running command" command="[ip tuntap del dev sst mode tun]"` + "\n",
			want: `The tunnel stopped unexpectedly: msg="failed to start tunnel" error="ssh: no key found"`,
		},
		{
			// sudo-rs 0.2.8, which doesn't match the sudoers rule's *
			name:   "sudo refused",
			stderr: "sudo-rs: I'm sorry dev. I'm afraid I can't do that\n",
			want:   "The tunnel stopped unexpectedly: sudo-rs: I'm sorry dev. I'm afraid I can't do that",
		},
		{
			name:   "panic",
			stderr: "panic: open /tmp/sst.log: permission denied\n\ngoroutine 1 [running]:\nmain.main()\n",
			want:   "The tunnel stopped unexpectedly: panic: open /tmp/sst.log: permission denied",
		},
		{
			name:   "only the warning about -E",
			stderr: "sudo: preserving the entire environment is not supported, '-E' is ignored\n",
			want:   "The tunnel stopped unexpectedly",
		},
		{
			name:   "nothing printed",
			stderr: "",
			want:   "The tunnel stopped unexpectedly",
		},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := tunnelStoppedError(c.stderr).Error(); got != c.want {
				t.Errorf("got %q, want %q", got, c.want)
			}
		})
	}
}
