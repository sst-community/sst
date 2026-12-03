package ui

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/sst/sst/v3/cmd/sst/mosaic/aws"
	"github.com/sst/sst/v3/pkg/project"
	"github.com/sst/sst/v3/pkg/runtime"
)

// what the UI prints for the events
func printed(t *testing.T, events ...any) string {
	t.Helper()
	file, err := os.Create(filepath.Join(t.TempDir(), "ui.log"))
	if err != nil {
		t.Fatal(err)
	}
	u := New(context.Background(), WithSilent, WithLog(file))
	for _, event := range events {
		u.Event(event)
	}
	if err := file.Close(); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(file.Name())
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

// A build in sst dev says how long it took, as resources do, when it's more
// than a second.
func TestDevBuildDuration(t *testing.T) {
	for duration, want := range map[time.Duration]string{
		0:                       "|  Build       Fn",
		800 * time.Millisecond:  "|  Build       Fn",
		1500 * time.Millisecond: "|  Build       Fn (1.5s)",
		time.Minute:             "|  Build       Fn (60.0s)",
	} {
		got := printed(t, &aws.FunctionBuildEvent{FunctionID: "Fn", Duration: duration})
		if strings.TrimSpace(got) != want {
			t.Errorf("%v: got %q, want %q", duration, got, want)
		}
	}
}

// A deploy says so only for a build that takes more than a second, or it would
// print a line for every function it has.
func TestDeployBuildDuration(t *testing.T) {
	for duration, want := range map[time.Duration]string{
		0:                       "",
		800 * time.Millisecond:  "",
		time.Second:             "",
		1500 * time.Millisecond: "|  Build       src/api.handler (1.5s)",
	} {
		got := printed(t, &runtime.BuildEvent{FunctionID: "Fn", Handler: "./src/api.handler", Duration: duration})
		if strings.TrimSpace(got) != want {
			t.Errorf("%v: got %q, want %q", duration, got, want)
		}
	}
}

// A deploy that runs a preview first, as with a policy, checks or a move, runs
// the program, and builds each function, in each phase. It says a function's
// build once.
func TestDeployBuildOncePerFunction(t *testing.T) {
	got := printed(t,
		&runtime.BuildEvent{FunctionID: "Fn", Handler: "./src/api.handler", Duration: 800 * time.Millisecond},
		&runtime.BuildEvent{FunctionID: "Fn", Handler: "./src/api.handler", Duration: 1500 * time.Millisecond},
		&runtime.BuildEvent{FunctionID: "Fn", Handler: "./src/api.handler", Duration: 1600 * time.Millisecond},
		&runtime.BuildEvent{FunctionID: "Other", Handler: "./src/other.handler", Duration: 2 * time.Second},
		&runtime.BuildEvent{FunctionID: "Other", Handler: "./src/other.handler", Duration: 2 * time.Second},
	)
	want := "|  Build       src/api.handler (1.5s)\n|  Build       src/other.handler (2.0s)"
	if strings.TrimSpace(got) != want {
		t.Errorf("got %q, want %q", got, want)
	}
}

// The next command starts the list again: its builds say so, as the ones of
// the command before did.
func TestDeployBuildOncePerCommand(t *testing.T) {
	got := printed(t,
		&runtime.BuildEvent{FunctionID: "Fn", Handler: "./src/api.handler", Duration: 1500 * time.Millisecond},
		&project.StackCommandEvent{Command: "deploy"},
		&runtime.BuildEvent{FunctionID: "Fn", Handler: "./src/api.handler", Duration: 1600 * time.Millisecond},
	)
	builds := []string{}
	for _, line := range strings.Split(got, "\n") {
		if strings.Contains(line, "Build") {
			builds = append(builds, strings.TrimSpace(line))
		}
	}
	want := []string{"|  Build       src/api.handler (1.5s)", "|  Build       src/api.handler (1.6s)"}
	if strings.Join(builds, "\n") != strings.Join(want, "\n") {
		t.Errorf("got %q, want %q", builds, want)
	}
}
