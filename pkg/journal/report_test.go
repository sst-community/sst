package journal

import (
	"net/http"
	"regexp"
	"testing"

	"github.com/pulumi/pulumi/sdk/v3/go/common/apitype"
	"github.com/sst/sst/v3/pkg/bus"
)

// reports returns what the backend reported to the UI so far, a line an
// event. A line the backend reports as an error starts with "error: ".
func reports(t *testing.T) func() []string {
	t.Helper()
	events := bus.Subscribe(&ReportEvent{})
	t.Cleanup(func() { bus.Unsubscribe(events) })
	return func() []string {
		var lines []string
		for {
			select {
			case event := <-events:
				report := event.(*ReportEvent)
				line := report.Message
				if report.Error {
					line = "error: " + line
				}
				lines = append(lines, line)
			default:
				return lines
			}
		}
	}
}

// startReportingOn is startOn, with the backend telling the UI what it does
// when report is set.
func startReportingOn(t *testing.T, report bool) (*Server, string) {
	t.Helper()
	return startReporting(t, apitype.DeploymentV3{
		Resources: []apitype.ResourceV3{{URN: stackURN, Type: "pulumi:pulumi:Stack"}},
	}, report)
}

// expectLines fails unless each line matches the pattern at its position.
func expectLines(t *testing.T, got []string, want ...string) {
	t.Helper()
	if len(got) != len(want) {
		t.Fatalf("got %d lines, want %d: %q", len(got), len(want), got)
	}
	for i, pattern := range want {
		if !regexp.MustCompile("^" + pattern + "$").MatchString(got[i]) {
			t.Errorf("line %d is %q, want it to match %q", i, got[i], pattern)
		}
	}
}

const took = `\d+\.\d\ds`

// updates are three updates, each on a backend of its own, which between them
// give the backend something to say at every point it has a line for, with
// what it reports in each, a pattern a line.
var updates = []struct {
	name  string
	run   func(t *testing.T, report bool)
	lines []string
}{
	{
		name: "journals, saves and succeeds",
		run: func(t *testing.T, report bool) {
			s, _ := startReportingOn(t, report)
			path, lease := begin(t, s, "update")
			code, body := call(t, s, "PATCH", path+"/journalentries", lease, creation(bucket(0)), false)
			expect(t, "journal entries", code, http.StatusNoContent, body)
			if err := s.Save(); err != nil {
				t.Fatal(err)
			}
			code, body = call(t, s, "POST", path+"/complete", lease, map[string]any{"status": "succeeded"}, false)
			expect(t, "completing", code, http.StatusNoContent, body)
			s.Close()
		},
		lines: []string{
			`backend on 127\.0\.0\.1:\d+, 1 resource read \(` + took + `\)`,
			`saved 2 resources, \d+ KB, after 3 entries, 3 new \(build ` + took + `, encode ` + took + `, write ` + took + `\)`,
			`update succeeded: 3 entries in 1 batch, applied in ` + took + `, 0 left the state as it was; 1 save in ` + took + `, slowest ` + took,
		},
	},
	{
		name: "its CLI doesn't journal",
		run: func(t *testing.T, report bool) {
			s, _ := startReportingOn(t, report)
			code, body := call(t, s, "POST", stackPath+"/update", user(s), program, false)
			expect(t, "creating an update", code, http.StatusOK, body)
			var created apitype.UpdateProgramResponse
			decodeInto(t, body, &created)
			code, body = call(t, s, "POST", stackPath+"/update/"+created.UpdateID, user(s), apitype.StartUpdateRequest{}, false)
			expect(t, "starting an update that doesn't journal", code, http.StatusOK, body)
			s.Close()
		},
		lines: []string{
			`backend on 127\.0\.0\.1:\d+, 1 resource read \(` + took + `\)`,
			`Pulumi is not journaling: every step rewrites the whole state`,
			`update not completed: 0 entries in 0 batches, applied in ` + took + `, 0 left the state as it was; 0 saves in ` + took + `, slowest ` + took,
		},
	},
	{
		name: "a save can't be written and an entry can't be applied",
		run: func(t *testing.T, report bool) {
			s, statePath := startReportingOn(t, report)
			path, lease := begin(t, s, "update")
			code, body := call(t, s, "PATCH", path+"/journalentries", lease, creation(bucket(0)), false)
			expect(t, "journal entries", code, http.StatusNoContent, body)
			readOnly(t, statePath, func() {
				if err := s.Save(); err == nil {
					t.Fatal("a save into a read-only folder succeeded")
				}
			})
			bad := apitype.JournalEntries{Entries: []apitype.JournalEntry{{Version: 99, Kind: apitype.JournalEntryKindBegin, SequenceID: 4}}}
			code, body = call(t, s, "PATCH", path+"/journalentries", lease, bad, false)
			expect(t, "an entry the replayer refuses", code, http.StatusInternalServerError, body)
			s.Close()
		},
		lines: []string{
			`backend on 127\.0\.0\.1:\d+, 1 resource read \(` + took + `\)`,
			`error: not saved, will try again: writing the state: .+`,
			`error: failed: applying a journal entry: .+`,
			`saved 2 resources, \d+ KB, after 3 entries, 3 new \(build ` + took + `, encode ` + took + `, write ` + took + `\)`,
			// The batch the journal refused counts for nothing.
			`update not completed: 3 entries in 1 batch, applied in ` + took + `, 0 left the state as it was; 1 save in ` + took + `, slowest ` + took,
		},
	},
}

// Without Options.Report the backend says what it does in sst.log only:
// nothing of it reaches the UI.
func TestNoReportWithoutTheOption(t *testing.T) {
	for _, update := range updates {
		t.Run(update.name, func(t *testing.T) {
			reported := reports(t)
			update.run(t, false)
			if lines := reported(); len(lines) > 0 {
				t.Errorf("the backend reported %q without Options.Report", lines)
			}
		})
	}
}

// With Options.Report the backend reports when it starts, each save with what
// it carries, what goes wrong, as errors, and a summary of the update at the
// end.
func TestWhatTheBackendReports(t *testing.T) {
	for _, update := range updates {
		t.Run(update.name, func(t *testing.T) {
			reported := reports(t)
			update.run(t, true)
			expectLines(t, reported(), update.lines...)
		})
	}
}

func TestKilobytes(t *testing.T) {
	cases := map[int]string{0: "0 KB", 511: "0 KB", 512: "1 KB", 1023: "1 KB", 34490369: "33,682 KB", 43194702: "42,182 KB", 1 << 30: "1,048,576 KB"}
	for n, want := range cases {
		if got := kilobytes(n); got != want {
			t.Errorf("kilobytes(%d) = %q, want %q", n, got, want)
		}
	}
}
