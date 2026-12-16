package deployer

import (
	"reflect"
	"testing"

	"github.com/sst/sst/v3/cmd/sst/mosaic/watcher"
	"github.com/sst/sst/v3/pkg/bus"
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
