package main

import (
	"reflect"
	"testing"

	"github.com/sst/sst/v3/internal/util"
	"github.com/sst/sst/v3/pkg/flag"
)

func TestParseCommand(t *testing.T) {
	tests := []struct {
		name    string
		command string
		want    []string
		wantErr bool
	}{
		{
			name:    "splits shell arguments",
			command: `npm run dev -- --name "my service"`,
			want:    []string{"npm", "run", "dev", "--", "--name", "my service"},
		},
		{
			name:    "rejects empty command",
			command: "",
			wantErr: true,
		},
		{
			name:    "rejects whitespace command",
			command: " \t ",
			wantErr: true,
		},
		{
			name:    "rejects malformed quoting",
			command: `npm run "dev`,
			wantErr: true,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, err := parseCommand(tt.command)
			if (err != nil) != tt.wantErr {
				t.Fatalf("parseCommand(%q) error = %v, wantErr %t", tt.command, err, tt.wantErr)
			}
			if !reflect.DeepEqual(got, tt.want) {
				t.Errorf("parseCommand(%q) = %q, want %q", tt.command, got, tt.want)
			}
		})
	}
}

func TestParseDevCommand(t *testing.T) {
	got, err := parseDevCommand("WebDev", "bun run dev")
	if err != nil {
		t.Fatalf("parseDevCommand returned an error: %v", err)
	}
	if want := []string{"bun", "run", "dev"}; !reflect.DeepEqual(got, want) {
		t.Errorf("parseDevCommand = %q, want %q", got, want)
	}

	_, err = parseDevCommand("WebDev", "")
	if err == nil {
		t.Fatal("parseDevCommand accepted an empty command")
	}
	if want := `invalid dev command for "WebDev": command is empty`; err.Error() != want {
		t.Errorf("error = %q, want %q", err.Error(), want)
	}
	// main prints a *util.ReadableError as it is, and anything else as
	// "Unexpected error occurred".
	if _, ok := err.(*util.ReadableError); !ok {
		t.Errorf("error is a %T, want *util.ReadableError", err)
	}
}

// sst dev gives the journaling backend's lines a pane of their own only when
// the backend runs and prints them.
func TestJournalPane(t *testing.T) {
	journaling, logs := flag.SST_PULUMI_JOURNALING, flag.SST_PULUMI_JOURNALING_LOGS
	t.Cleanup(func() {
		flag.SST_PULUMI_JOURNALING, flag.SST_PULUMI_JOURNALING_LOGS = journaling, logs
	})
	for _, c := range []struct{ journaling, logs, want bool }{
		{false, false, false},
		{true, false, false},
		{false, true, false},
		{true, true, true},
	} {
		flag.SST_PULUMI_JOURNALING, flag.SST_PULUMI_JOURNALING_LOGS = c.journaling, c.logs
		pane, ok := journalPane("/bin/sst")
		if ok != c.want {
			t.Errorf("SST_PULUMI_JOURNALING=%v SST_PULUMI_JOURNALING_LOGS=%v: pane %v, want %v", c.journaling, c.logs, ok, c.want)
		}
		if !ok {
			continue
		}
		if want := []string{"/bin/sst", "ui", "--filter=journal"}; !reflect.DeepEqual(pane.Args, want) {
			t.Errorf("the pane runs %q, want %q", pane.Args, want)
		}
		if pane.Key != "journal" || pane.Title != "Pulumi Backend" || pane.Icon != "≡" || !pane.Autostart {
			t.Errorf("the pane is %+v", pane)
		}
	}
}
