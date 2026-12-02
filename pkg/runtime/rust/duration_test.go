package rust

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strconv"
	"sync"
	"testing"
	"time"

	"github.com/sst/sst/v3/pkg/runtime"
)

// A build's duration is its own, and leaves out the wait for the others.
func TestBuildDurationLeavesOutTheWait(t *testing.T) {
	// a `cargo` that takes a while
	bin := t.TempDir()
	if err := os.WriteFile(filepath.Join(bin, "cargo"), []byte("#!/bin/sh\nsleep 0.5\n"), 0755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "Cargo.toml"), []byte("[package]\nname = \"fn\"\n"), 0644); err != nil {
		t.Fatal(err)
	}
	// what cargo would have built
	if err := os.MkdirAll(filepath.Join(dir, "target", "debug"), 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "target", "debug", "fn"), []byte("binary"), 0755); err != nil {
		t.Fatal(err)
	}

	r := New()
	// they run one at a time, so a duration with the wait would be 1.5s or more
	// for the last ones
	durations := make([]time.Duration, 4)
	var wg sync.WaitGroup
	for i := range durations {
		wg.Go(func() {
			output, err := r.Build(context.Background(), &runtime.BuildInput{
				CfgPath:    filepath.Join(dir, "sst.config.ts"),
				FunctionID: "fn" + strconv.Itoa(i),
				Handler:    filepath.Join(dir, "main.fn"),
				Runtime:    "rust",
				Dev:        true,
				Properties: json.RawMessage(`{}`),
			})
			if err != nil || len(output.Errors) > 0 {
				t.Errorf("build: %v %v", err, output)
				return
			}
			durations[i] = output.Duration
		})
	}
	wg.Wait()
	for _, d := range durations {
		if d < 500*time.Millisecond || d >= 1500*time.Millisecond {
			t.Errorf("a build that takes 0.5s says it took %v", d)
		}
	}
}
