package ui

import (
	"strings"
	"testing"

	"github.com/sst/sst/v3/pkg/journal"
)

// A deploy prints the journaling backend's lines among its own, under Journal.
func TestJournalLines(t *testing.T) {
	got := printed(t,
		&journal.ReportEvent{Message: "backend on 127.0.0.1:40000, 1 resources read (0.00s)"},
		&journal.ReportEvent{Message: "Pulumi is not journaling: every step rewrites the whole state"},
	)
	want := "|  Journal     backend on 127.0.0.1:40000, 1 resources read (0.00s)\n" +
		"|  Journal     Pulumi is not journaling: every step rewrites the whole state"
	if strings.TrimSpace(got) != want {
		t.Errorf("got %q, want %q", got, want)
	}
}
