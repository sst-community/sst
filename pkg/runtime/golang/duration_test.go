package golang

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/sst/sst/v3/pkg/flag"
	"github.com/sst/sst/v3/pkg/runtime"
)

// A build's duration is its own, and leaves out the time it waits for a slot.
func TestBuildDurationLeavesOutTheWait(t *testing.T) {
	// a `go` that runs while its module has a `hold` file
	bin := t.TempDir()
	script := "#!/bin/sh\ntouch started\nwhile [ -f hold ]; do sleep 0.05; done\n"
	if err := os.WriteFile(filepath.Join(bin, "go"), []byte(script), 0755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))

	// one slot, so the second build waits for the first
	function, all := flag.SST_BUILD_CONCURRENCY_FUNCTION, flag.SST_BUILD_CONCURRENCY
	t.Cleanup(func() {
		flag.SST_BUILD_CONCURRENCY_FUNCTION, flag.SST_BUILD_CONCURRENCY = function, all
	})
	flag.SST_BUILD_CONCURRENCY_FUNCTION, flag.SST_BUILD_CONCURRENCY = "1", ""
	r := New()

	type done struct {
		output *runtime.BuildOutput
		at     time.Time
	}
	build := func(id string, held bool) (string, chan done) {
		dir := t.TempDir()
		if err := os.WriteFile(filepath.Join(dir, "go.mod"), []byte("module example.com/fn\n\ngo 1.21\n"), 0644); err != nil {
			t.Fatal(err)
		}
		if held {
			if err := os.WriteFile(filepath.Join(dir, "hold"), nil, 0644); err != nil {
				t.Fatal(err)
			}
		}
		result := make(chan done, 1)
		go func() {
			output, err := r.Build(context.Background(), &runtime.BuildInput{
				CfgPath:    filepath.Join(dir, "sst.config.ts"),
				FunctionID: id,
				Handler:    dir,
				Runtime:    "go",
				Properties: json.RawMessage(`{}`),
			})
			if err != nil || len(output.Errors) > 0 {
				t.Errorf("build %v: %v %v", id, err, output)
			}
			result <- done{output, time.Now()}
		}()
		return dir, result
	}

	first, firstDone := build("first", true)
	for start := time.Now(); ; time.Sleep(10 * time.Millisecond) {
		if _, err := os.Stat(filepath.Join(first, "started")); err == nil {
			break
		}
		if time.Since(start) > 30*time.Second {
			t.Fatal("the first build didn't start")
		}
	}
	_, secondDone := build("second", false)
	// the second one waits for the slot meanwhile
	time.Sleep(time.Second)
	released := time.Now()
	if err := os.Remove(filepath.Join(first, "hold")); err != nil {
		t.Fatal(err)
	}
	<-firstDone
	second := <-secondDone
	if second.output == nil {
		return
	}
	// it can't have started before the first one let go of the slot
	if took, since := second.output.Duration, second.at.Sub(released); took <= 0 || took >= since {
		t.Errorf("the second build says it took %v, and it had %v from when the slot was let go", took, since)
	}
}
