package project

import (
	"context"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

func TestEventLogRestarted(t *testing.T) {
	path := filepath.Join(t.TempDir(), "eventlog.json")
	// Pulumi's timestamps are in seconds, so a preview and an update can start
	// with the same line
	first := "{\"sequence\":0,\"timestamp\":1,\"policyLoadEvent\":{}}\n"
	planned := "{\"sequence\":1,\"timestamp\":1,\"resourcePreEvent\":{\"metadata\":{\"op\":\"create\"},\"planning\":true}}\n"
	done := "{\"sequence\":2,\"timestamp\":1,\"summaryEvent\":{\"isPreview\":true}}\n"
	preview := first + planned + done
	if err := os.WriteFile(path, []byte(preview), 0644); err != nil {
		t.Fatal(err)
	}
	file, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	read := int64(len(preview))
	previewStart := []byte(first + planned)

	update := first + "{\"sequence\":1,\"timestamp\":1,\"resourcePreEvent\":{\"metadata\":{\"op\":\"create\"}}}\n"
	cases := []struct {
		name, log string
		want      bool
	}{
		{"the preview's log", preview, false},
		{"emptied for the update", "", true},
		{"shorter than what was read", first, true},
		{"from another second", strings.Replace(preview, "\"timestamp\":1", "\"timestamp\":2", 1), true},
		{"longer, from the same second", update + strings.Repeat(update[len(first):], 3), true},
	}
	for _, c := range cases {
		if err := os.WriteFile(path, []byte(c.log), 0644); err != nil {
			t.Fatal(err)
		}
		if got := eventLogRestarted(file, read, previewStart); got != c.want {
			t.Errorf("%s: got %v, want %v", c.name, got, c.want)
		}
	}

	// Read before the preview's first planned step, it's told apart only
	// while it's shorter. Longer, the loop tells by the update's first step.
	read = int64(len(first))
	for _, c := range []struct {
		name, log string
		want      bool
	}{
		{"emptied, before the planned step was read", "", true},
		{"longer, before the planned step was read", update, false},
	} {
		if err := os.WriteFile(path, []byte(c.log), 0644); err != nil {
			t.Fatal(err)
		}
		if got := eventLogRestarted(file, read, []byte(first)); got != c.want {
			t.Errorf("%s: got %v, want %v", c.name, got, c.want)
		}
	}
}

// An interrupted deploy can be killed while Pulumi winds down, so its state is
// pushed at the interrupt, and after it as Pulumi goes on.
func TestPushPartialsWhenInterrupted(t *testing.T) {
	interrupted := make(chan struct{})
	stopped := make(chan struct{})
	requests := make(chan int, 1)
	pushes := make(chan struct{}, 100)
	returned := make(chan struct{})
	go func() {
		pushPartials(interrupted, stopped, requests, func() { pushes <- struct{}{} })
		close(returned)
	}()
	// Well under the few seconds after which the state is pushed anyway
	pushed := func(when string) {
		t.Helper()
		select {
		case <-pushes:
		case <-time.After(2 * time.Second):
			t.Fatalf("the state wasn't pushed %s", when)
		}
	}

	close(interrupted)
	pushed("at the interrupt")
	select {
	case <-pushes:
		t.Fatal("the interrupt pushed the state more than once")
	case <-time.After(100 * time.Millisecond):
	}

	requests <- 1
	pushed("on a request after the interrupt")

	close(stopped)
	select {
	case <-returned:
	case <-time.After(2 * time.Second):
		t.Fatal("the pushes didn't stop")
	}
}

// The event loop asks for a push before it hands an event to the UI, so it
// can't wait while a slow push is going on.
func TestRequestPartialDoesNotWait(t *testing.T) {
	requests := make(chan int, 1)
	asked := make(chan struct{})
	go func() {
		for range 3 {
			requestPartial(requests)
		}
		close(asked)
	}()
	select {
	case <-asked:
	case <-time.After(2 * time.Second):
		t.Fatal("asking for a push waited for the one before it")
	}
	// The state is read when it's pushed, so one covers them all
	if len(requests) != 1 {
		t.Errorf("got %d pending requests, want 1", len(requests))
	}
}

// Requests made while a push runs lead to one more push, not one each: a push
// reads the state as it is when it runs, so the next one covers them all. And
// asking never waits on the push that's running.
func TestRequestsDuringAPushLeadToOneMore(t *testing.T) {
	// as run makes it
	requests := make(chan int, 1)
	stopped := make(chan struct{})
	running := make(chan struct{})
	finish := make(chan struct{})
	returned := make(chan struct{})
	go func() {
		pushPartials(nil, stopped, requests, func() {
			running <- struct{}{}
			<-finish
		})
		close(returned)
	}()
	// Well under the few seconds after which the state is pushed anyway
	started := func(when string) {
		t.Helper()
		select {
		case <-running:
		case <-time.After(2 * time.Second):
			t.Fatalf("no push %s", when)
		}
	}

	requestPartial(requests)
	started("on the first request")
	asked := make(chan struct{})
	go func() {
		for range 2000 {
			requestPartial(requests)
		}
		close(asked)
	}()
	select {
	case <-asked:
	case <-time.After(2 * time.Second):
		t.Fatal("asking for a push waited on the push that was running")
	}
	finish <- struct{}{}
	started("for the requests made during the first")
	finish <- struct{}{}
	select {
	case <-running:
		t.Fatal("the requests made during a push led to more than one push")
	case <-time.After(200 * time.Millisecond):
	}

	close(stopped)
	select {
	case <-returned:
	case <-time.After(2 * time.Second):
		t.Fatal("the pushes didn't stop")
	}
}

// Pulumi checks the state's integrity again when it completes an update, after
// the summary: a state that fails it fails Pulumi with no error in the events,
// only in what Pulumi printed.
func TestACorruptedStateIsAnErrorOfTheRun(t *testing.T) {
	stderr := "Logging in using access token from PULUMI_ACCESS_TOKEN\n" +
		"error: failed to complete update: [500] failed to verify snapshot: snapshot integrity error: " +
		"resource urn:pulumi:dev::app::random:index/randomId:RandomId::A refers to missing dependency\n"
	step := Error{URN: "urn:pulumi:dev::app::random:index/randomId:RandomId::A", Message: "post-step event returned an error"}
	corrupted := stateCorrupted()
	cases := []struct {
		name   string
		errors []Error
		stderr string
		want   []Error
	}{
		{"with no other error", []Error{}, stderr, []Error{corrupted}},
		{"after the steps' errors", []Error{step}, stderr, []Error{step, corrupted}},
		{"already in the errors", []Error{corrupted}, stderr, []Error{corrupted}},
		{"for another failure", []Error{}, "error: update failed\n", []Error{}},
	}
	for _, c := range cases {
		got := withCorruptedState(c.errors, c.stderr)
		if !reflect.DeepEqual(got, c.want) {
			t.Errorf("%s: got %+v, want %+v", c.name, got, c.want)
		}
	}
	if corrupted.Message != "Your app state is corrupted." || len(corrupted.Help) != 2 || !strings.Contains(corrupted.Help[0], "sst state repair") {
		t.Errorf("the error isn't the one SST gives a corrupted state: %+v", corrupted)
	}
}

func TestWithUnreportedFailure(t *testing.T) {
	diagnostic := Error{Message: "resource update failed"}
	cases := []struct {
		name          string
		errors        []Error
		exitCode      int
		finished      bool
		policyFailure bool
		cancelled     bool
		want          []Error
		wantFinished  bool
	}{
		{"successful run", nil, 0, true, false, false, nil, true},
		{"structured error", []Error{diagnostic}, 1, true, false, false, []Error{diagnostic}, true},
		{"interrupted run", nil, 1, false, false, true, nil, false},
		{"cancelled after summary", nil, 1, true, false, true, nil, false},
		{"policy failure", nil, 1, true, true, false, nil, true},
		{
			"failed run without diagnostic",
			nil,
			1,
			true,
			false,
			false,
			[]Error{{
				Message: "Pulumi failed with exit code 1 but reported no error.",
				Help:    []string{"For more details, check .sst/log/pulumi.log and .sst/log/pulumi.err.log."},
			}},
			true,
		},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got, finished := withUnreportedFailure(
				c.errors,
				c.exitCode,
				c.finished,
				c.policyFailure,
				c.cancelled,
			)
			if !reflect.DeepEqual(got, c.want) || finished != c.wantFinished {
				t.Errorf("got errors=%+v finished=%t, want errors=%+v finished=%t", got, finished, c.want, c.wantFinished)
			}
		})
	}
}

// The CLI cancels its context with ErrInterrupted on Ctrl-C, and with no cause
// when its local server exits. A run that fails after its summary while the
// server exits is a failure: it gets the fallback error, not "Interrupted".
func TestOnlyAnInterruptKeepsAFailedRunInterrupted(t *testing.T) {
	fallback := []Error{{
		Message: "Pulumi failed with exit code 1 but reported no error.",
		Help:    []string{"For more details, check .sst/log/pulumi.log and .sst/log/pulumi.err.log."},
	}}

	serverExit, cancel := context.WithCancelCause(context.Background())
	cancel(nil)
	run, stop := context.WithCancel(serverExit)
	defer stop()
	if interrupted(run) {
		t.Error("a context cancelled when the local server exits counts as an interrupt")
	}
	got, finished := withUnreportedFailure(nil, 1, true, false, interrupted(run))
	if !reflect.DeepEqual(got, fallback) || !finished {
		t.Errorf("server exit: got errors=%+v finished=%t, want the fallback error and finished", got, finished)
	}

	interrupt, cancel := context.WithCancelCause(context.Background())
	cancel(ErrInterrupted)
	run, stop = context.WithCancel(interrupt)
	defer stop()
	if !interrupted(run) {
		t.Error("a context cancelled by an interrupt doesn't count as one")
	}
	got, finished = withUnreportedFailure(nil, 1, true, false, interrupted(run))
	if len(got) != 0 || finished {
		t.Errorf("interrupt: got errors=%+v finished=%t, want no errors and not finished", got, finished)
	}

	if interrupted(context.Background()) {
		t.Error("a context that isn't cancelled counts as an interrupt")
	}
}
