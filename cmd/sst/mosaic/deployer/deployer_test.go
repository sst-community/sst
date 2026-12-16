package deployer

import (
	"context"
	"log/slog"
	"reflect"
	"testing"
	"time"

	"github.com/sst/sst/v3/cmd/sst/mosaic/watcher"
	"github.com/sst/sst/v3/pkg/bus"
	"github.com/sst/sst/v3/pkg/project"
	"github.com/sst/sst/v3/pkg/server"
)

// A deploy starts when asked for, or when the files that changed together
// include one the config reads; changes to other files don't start one.
func TestDeploys(t *testing.T) {
	watched := map[string]bool{"/app/sst.config.ts": true, "/app/infra/api.ts": true}
	cases := []struct {
		name string
		evt  interface{}
		want bool
	}{
		{"asked for", &DeployRequestedEvent{}, true},
		{"a file the config reads", &watcher.FilesChangedEvent{Paths: []string{"/app/infra/api.ts"}}, true},
		{"one of many files the config reads", &watcher.FilesChangedEvent{Paths: []string{"/app/src/a.ts", "/app/src/b.ts", "/app/sst.config.ts"}}, true},
		{"only files the config doesn't read", &watcher.FilesChangedEvent{Paths: []string{"/app/src/a.ts", "/app/src/b.ts"}}, false},
		{"no files", &watcher.FilesChangedEvent{}, false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if got := deploys(c.evt, watched); got != c.want {
				t.Errorf("deploys = %v, want %v", got, c.want)
			}
		})
	}
}

type publishInner struct {
	Ptr *int
	Num int
}

type publishOuter struct {
	First *string
	Inner publishInner
	Nil   *string
	Text  string
	Last  []int
}

// publishFields publishes, in order, each set pointer, slice, map, channel,
// func or interface field, going into nested structs, and a non-struct as is.
func TestPublishFields(t *testing.T) {
	s := "a"
	n := 7
	last := []int{1}

	cases := []struct {
		name string
		in   interface{}
		want []interface{}
	}{
		{"nested", &publishOuter{First: &s, Inner: publishInner{Ptr: &n, Num: 3}, Text: "x", Last: last}, []interface{}{&s, &n, last}},
		{"empty", publishOuter{}, nil},
		{"non-struct", 5, []interface{}{5}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			ch := bus.SubscribeAll()
			defer bus.Unsubscribe(ch)
			publishFields(tc.in)
			var got []interface{}
			for len(ch) > 0 {
				got = append(got, <-ch)
			}
			if !reflect.DeepEqual(got, tc.want) {
				t.Fatalf("got %#v, want %#v", got, tc.want)
			}
		})
	}
}

// fakeProgram stands in for the app: each deploy says it started, then waits
// for the test to end it.
type fakeProgram struct {
	project.Program
	started chan time.Time
	finish  chan struct{}
}

func (f *fakeProgram) Run(ctx context.Context, input *project.StackInput) error {
	f.started <- time.Now()
	select {
	case <-f.finish:
	case <-ctx.Done():
	}
	return nil
}

// startLoop runs the deployer on events the test sends, with the config built
// from files.
func startLoop(t *testing.T, files ...string) (chan<- interface{}, *fakeProgram) {
	t.Helper()
	srv, err := server.New()
	if err != nil {
		t.Fatal(err)
	}
	p := &fakeProgram{started: make(chan time.Time, 100), finish: make(chan struct{})}
	events := make(chan interface{}, 100)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		_ = loop(ctx, slog.Default(), p, srv, "", events)
	}()
	t.Cleanup(func() {
		cancel()
		<-done
	})
	events <- &project.BuildSuccessEvent{Files: files, Hash: "hash"}
	return events, p
}

// waitDeploy is the time the next deploy starts, failing past a deadline.
func waitDeploy(t *testing.T, p *fakeProgram) time.Time {
	t.Helper()
	select {
	case at := <-p.started:
		return at
	case <-time.After(5 * time.Second):
		t.Fatal("no deploy started")
		return time.Time{}
	}
}

// noDeploy fails when a deploy starts within wait.
func noDeploy(t *testing.T, p *fakeProgram, wait time.Duration) {
	t.Helper()
	select {
	case <-p.started:
		t.Fatal("a deploy started that covers nothing new")
	case <-time.After(wait):
	}
}

// readWhileDeploying waits for the deployer to read the events sent while a
// deploy runs, as it does in sst dev, where they come at least a watcher
// window apart. It fails when the deployer doesn't read them.
func readWhileDeploying(t *testing.T, events chan<- interface{}) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for len(events) > 0 {
		if time.Now().After(deadline) {
			t.Fatal("the deployer doesn't read the events while a deploy runs")
		}
		time.Sleep(time.Millisecond)
	}
	time.Sleep(200 * time.Millisecond)
}

// startsAtOnce fails when the next deploy starts later than 400 ms after sent:
// the deployer waits for nothing, the watcher already waited for the files to
// stop changing. A wait of its own, like the 500 ms it once had, fails it.
func startsAtOnce(t *testing.T, p *fakeProgram, sent time.Time) {
	t.Helper()
	if after := waitDeploy(t, p).Sub(sent); after > 400*time.Millisecond {
		t.Errorf("the deploy started %s after it was due", after)
	}
}

var configFiles = []string{"/app/infra/a.ts", "/app/infra/b.ts", "/app/infra/c.ts", "/app/infra/d.ts", "/app/infra/e.ts"}

// A checkout changes many of the files the config reads at once, which the
// watcher reports together: one deploy covers them all.
func TestManyChangesAtOnceDeployOnce(t *testing.T) {
	events, p := startLoop(t, configFiles...)
	sent := time.Now()
	events <- &watcher.FilesChangedEvent{Paths: configFiles}
	startsAtOnce(t, p, sent)
	p.finish <- struct{}{}
	noDeploy(t, p, 500*time.Millisecond)
}

// The changes made while a deploy runs give one more deploy, not one each.
func TestChangesDuringADeployDeployOnceMore(t *testing.T) {
	events, p := startLoop(t, configFiles...)
	events <- &watcher.FilesChangedEvent{Paths: []string{configFiles[0]}}
	waitDeploy(t, p)
	for _, file := range configFiles {
		events <- &watcher.FilesChangedEvent{Paths: []string{file}}
	}
	readWhileDeploying(t, events)
	p.finish <- struct{}{}
	waitDeploy(t, p)
	p.finish <- struct{}{}
	noDeploy(t, p, 500*time.Millisecond)
}

// A deploy asked for, rather than a change, starts at once.
func TestDeployRequestedStartsAtOnce(t *testing.T) {
	events, p := startLoop(t, configFiles...)
	sent := time.Now()
	events <- &DeployRequestedEvent{}
	startsAtOnce(t, p, sent)
	p.finish <- struct{}{}
}

// A change to a file the config doesn't read deploys nothing.
func TestChangeOutsideTheConfigDeploysNothing(t *testing.T) {
	events, p := startLoop(t, configFiles...)
	events <- &watcher.FilesChangedEvent{Paths: []string{"/app/frontend/src/sst-env.d.ts"}}
	noDeploy(t, p, 300*time.Millisecond)
}
