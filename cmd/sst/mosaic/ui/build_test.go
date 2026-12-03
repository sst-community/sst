package ui

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/sst/sst/v3/cmd/sst/mosaic/aws"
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
