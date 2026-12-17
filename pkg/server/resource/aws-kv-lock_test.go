package resource

import (
	"context"
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
)

// noKvBackoff makes withKvStore retry at once for the length of a test
func noKvBackoff(t *testing.T) {
	backoff := kvBackoff
	kvBackoff = func(int) time.Duration { return 0 }
	t.Cleanup(func() { kvBackoff = backoff })
}

// TestKvWritersTakeTurns pins that the KeyValueStore writers of one process
// don't race each other: 20 routes and 10 sites written at once, against a
// store that checks If-Match and answers slowly, all land, and each makes the
// fewest calls it can (DescribeKeyValueStore, GetKey and UpdateKeys for a
// route; DescribeKeyValueStore and UpdateKeys for a site's keys), with no
// write rejected for a stale ETag.
func TestKvWritersTakeTurns(t *testing.T) {
	noKvBackoff(t)
	r, f := newFakeKvRoutes(t, nil)
	f.strict = true
	f.before = func(string) { time.Sleep(2 * time.Millisecond) }
	f.calls = nil
	keys := &KvKeys{r.AwsResource}

	const routes, sites = 20, 10
	var wg sync.WaitGroup
	errs := make(chan error, routes+sites)
	for i := range routes {
		wg.Go(func() {
			var out CreateResult[KvRoutesUpdateOutputs]
			errs <- r.Create(&KvRoutesUpdateInputs{Store: testStore, Namespace: "ns", Key: "routes", Entry: fmt.Sprintf("/r%02d", i)}, &out)
		})
	}
	for i := range sites {
		wg.Go(func() {
			var out CreateResult[KvKeysOutputs]
			errs <- keys.Create(&KvKeysInputs{Store: testStore, Namespace: fmt.Sprintf("site%d", i), Entries: map[string]string{"metadata": "{}"}}, &out)
		})
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		require.NoError(t, err)
	}

	require.Len(t, f.routes(t, "ns:routes"), routes)
	for i := range sites {
		require.Equal(t, "{}", f.keys[fmt.Sprintf("site%d:metadata", i)])
	}
	require.Equal(t, map[string]int{
		"DescribeKeyValueStore": routes + sites,
		"GetKey":                routes,
		"UpdateKeys":            routes + sites,
	}, f.calls)
}

// TestKvWriteRetriesAnOutsideWrite pins that a write that loses the race to a
// writer in another process, which changes the ETag between the read and the
// write, reads the store again and lands on the next attempt
func TestKvWriteRetriesAnOutsideWrite(t *testing.T) {
	noKvBackoff(t)

	t.Run("route", func(t *testing.T) {
		r, f := newFakeKvRoutes(t, []string{"/a"})
		f.strict = true
		f.calls = nil
		outside := 1
		f.before = func(call string) {
			if call == "UpdateKeys" && outside > 0 {
				outside--
				f.mu.Lock()
				f.keys["ns:routes"] = `["/a","/other"]`
				f.etag++
				f.mu.Unlock()
			}
		}
		var out CreateResult[KvRoutesUpdateOutputs]
		require.NoError(t, r.Create(&KvRoutesUpdateInputs{Store: testStore, Namespace: "ns", Key: "routes", Entry: "/b"}, &out))
		// the other writer's route is kept
		require.Equal(t, []string{"/a", "/other", "/b"}, f.routes(t, "ns:routes"))
		require.Equal(t, 2, f.calls["UpdateKeys"])
	})

	t.Run("keys", func(t *testing.T) {
		r, f := newFakeKvRoutes(t, nil)
		f.strict = true
		f.calls = nil
		outside := 1
		f.before = func(call string) {
			if call == "UpdateKeys" && outside > 0 {
				outside--
				f.mu.Lock()
				f.etag++
				f.mu.Unlock()
			}
		}
		keys := &KvKeys{r.AwsResource}
		var out CreateResult[KvKeysOutputs]
		require.NoError(t, keys.Create(&KvKeysInputs{Store: testStore, Namespace: "site", Entries: map[string]string{"metadata": "{}"}}, &out))
		require.Equal(t, "{}", f.keys["site:metadata"])
		require.Equal(t, 2, f.calls["DescribeKeyValueStore"])
		require.Equal(t, 2, f.calls["UpdateKeys"])
	})
}

// TestKvWriteGivesUp pins that a write that loses the race every time, as to
// a store that something else keeps writing to, stops after kvAttempts tries
// with an error that names the store, where it used to retry forever
func TestKvWriteGivesUp(t *testing.T) {
	noKvBackoff(t)
	outsider := func(f *fakeKvStore) func(string) {
		return func(call string) {
			if call == "UpdateKeys" {
				f.mu.Lock()
				f.etag++
				f.mu.Unlock()
			}
		}
	}

	t.Run("route", func(t *testing.T) {
		r, f := newFakeKvRoutes(t, nil)
		f.strict = true
		f.calls = nil
		f.before = outsider(f)
		var out CreateResult[KvRoutesUpdateOutputs]
		err := r.Create(&KvRoutesUpdateInputs{Store: testStore, Namespace: "ns", Key: "routes", Entry: "/a"}, &out)
		require.ErrorContains(t, err, testStore)
		require.ErrorContains(t, err, fmt.Sprintf("each of %d attempts", kvAttempts))
		require.ErrorContains(t, err, "Pre-Condition failed")
		require.Equal(t, kvAttempts, f.calls["UpdateKeys"])
	})

	t.Run("keys", func(t *testing.T) {
		r, f := newFakeKvRoutes(t, nil)
		f.strict = true
		f.calls = nil
		f.before = outsider(f)
		keys := &KvKeys{r.AwsResource}
		var out CreateResult[KvKeysOutputs]
		err := keys.Create(&KvKeysInputs{Store: testStore, Namespace: "site", Entries: map[string]string{"metadata": "{}"}}, &out)
		require.ErrorContains(t, err, testStore)
		require.Equal(t, kvAttempts, f.calls["UpdateKeys"])
		require.NotContains(t, f.keys, "site:metadata")
	})
}

// TestKvBackoff pins the wait between attempts: it grows with each attempt and
// stays between 50ms and 5s
func TestKvBackoff(t *testing.T) {
	for attempt := 1; attempt <= 20; attempt++ {
		for range 200 {
			d := kvBackoff(attempt)
			require.GreaterOrEqual(t, d, 50*time.Millisecond)
			require.Less(t, d, 50*time.Millisecond+min(100*time.Millisecond<<min(attempt-1, 6), 5*time.Second))
		}
	}
}

// TestKvKeysBatches pins an upload of more than 50 keys: it goes in batches of
// 50, each against the ETag the batch before returned, with the lock held
// for all of them, so the other writers of the process don't get in between.
// When a writer from outside the process changes the store in the middle, only
// the batch it beat is written again.
func TestKvKeysBatches(t *testing.T) {
	noKvBackoff(t)
	entries := map[string]string{}
	for i := range 120 {
		entries[fmt.Sprintf("k%03d", i)] = "v"
	}

	t.Run("with other writers", func(t *testing.T) {
		r, f := newFakeKvRoutes(t, nil)
		f.strict = true
		f.before = func(string) { time.Sleep(time.Millisecond) }
		f.calls = nil
		keys := &KvKeys{r.AwsResource}
		var wg sync.WaitGroup
		errs := make(chan error, 11)
		wg.Go(func() {
			var out CreateResult[KvKeysOutputs]
			errs <- keys.Create(&KvKeysInputs{Store: testStore, Namespace: "site", Entries: entries}, &out)
		})
		for i := range 10 {
			wg.Go(func() {
				var out CreateResult[KvRoutesUpdateOutputs]
				errs <- r.Create(&KvRoutesUpdateInputs{Store: testStore, Namespace: "ns", Key: "routes", Entry: fmt.Sprintf("/r%d", i)}, &out)
			})
		}
		wg.Wait()
		close(errs)
		for err := range errs {
			require.NoError(t, err)
		}
		for k := range entries {
			require.Equal(t, "v", f.keys["site:"+k])
		}
		require.Len(t, f.routes(t, "ns:routes"), 10)
		// 3 batches on one ETag read, and the 10 routes
		require.Equal(t, map[string]int{
			"DescribeKeyValueStore": 1 + 10,
			"GetKey":                10,
			"UpdateKeys":            3 + 10,
		}, f.calls)
	})

	t.Run("outside write before the second batch", func(t *testing.T) {
		r, f := newFakeKvRoutes(t, nil)
		f.strict = true
		f.calls = nil
		updates := 0
		f.before = func(call string) {
			if call == "UpdateKeys" {
				updates++
				if updates == 2 {
					f.mu.Lock()
					f.etag++
					f.mu.Unlock()
				}
			}
		}
		keys := &KvKeys{r.AwsResource}
		var out CreateResult[KvKeysOutputs]
		require.NoError(t, keys.Create(&KvKeysInputs{Store: testStore, Namespace: "site", Entries: entries}, &out))
		require.Len(t, f.keys, 120)
		// the second batch is rejected once, then written on a fresh ETag
		require.Equal(t, 2, f.calls["DescribeKeyValueStore"])
		require.Equal(t, 4, f.calls["UpdateKeys"])
	})
}

// TestKvLockNotHeldDuringBackoff pins that a writer waiting to try again
// doesn't hold the store's lock: another write of the process, made from the
// wait itself, goes through instead of waiting for it forever
func TestKvLockNotHeldDuringBackoff(t *testing.T) {
	r, f := newFakeKvRoutes(t, nil)
	f.strict = true
	outside := 1
	f.before = func(call string) {
		if call == "UpdateKeys" && outside > 0 {
			outside--
			f.mu.Lock()
			f.etag++
			f.mu.Unlock()
		}
	}
	backoff := kvBackoff
	t.Cleanup(func() { kvBackoff = backoff })
	waited := 0
	var during error
	kvBackoff = func(int) time.Duration {
		waited++
		var out CreateResult[KvRoutesUpdateOutputs]
		during = r.Create(&KvRoutesUpdateInputs{Store: testStore, Namespace: "ns", Key: "routes", Entry: "/during"}, &out)
		return 0
	}
	done := make(chan error, 1)
	go func() {
		var out CreateResult[KvRoutesUpdateOutputs]
		done <- r.Create(&KvRoutesUpdateInputs{Store: testStore, Namespace: "ns", Key: "routes", Entry: "/a"}, &out)
	}()
	select {
	case err := <-done:
		require.NoError(t, err)
	case <-time.After(10 * time.Second):
		t.Fatal("the write waited for the lock it held itself")
	}
	require.Equal(t, 1, waited)
	require.NoError(t, during)
	require.Equal(t, []string{"/during", "/a"}, f.routes(t, "ns:routes"))
}

// TestKvRoutesMoveDoesNotDeadlock pins Update when the namespace changes on
// the same store: it deletes the old entry and creates the new one, each
// taking the store's lock in turn
func TestKvRoutesMoveDoesNotDeadlock(t *testing.T) {
	r, f := newFakeKvRoutes(t, []string{"/a"})
	f.strict = true
	done := make(chan error, 1)
	go func() {
		olds := KvRoutesUpdateOutputs{Store: testStore, Namespace: "ns", Key: "routes", Entry: "/a"}
		news := KvRoutesUpdateInputs{Store: testStore, Namespace: "ns2", Key: "routes", Entry: "/a"}
		var out UpdateResult[KvRoutesUpdateOutputs]
		done <- r.Update(&UpdateInput[KvRoutesUpdateInputs, KvRoutesUpdateOutputs]{ID: testStore + ":ns:routes", News: news, Olds: olds}, &out)
	}()
	select {
	case err := <-done:
		require.NoError(t, err)
	case <-time.After(10 * time.Second):
		t.Fatal("Update deadlocked on the store's lock")
	}
	require.Nil(t, f.routes(t, "ns:routes"))
	require.Equal(t, []string{"/a"}, f.routes(t, "ns2:routes"))
}

// TestKvWriteStopsOnCancel pins that a write waiting to try again stops when
// the deploy is cancelled, with the store in the error
func TestKvWriteStopsOnCancel(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	r, f := newFakeKvRoutes(t, nil)
	r.AwsResource = NewAwsResource(ctx, r.AwsResource.load)
	f.strict = true
	f.calls = nil
	f.before = func(call string) {
		if call == "UpdateKeys" {
			f.mu.Lock()
			f.etag++
			f.mu.Unlock()
		}
	}
	backoff := kvBackoff
	t.Cleanup(func() { kvBackoff = backoff })
	kvBackoff = func(int) time.Duration {
		cancel()
		return time.Hour
	}
	var out CreateResult[KvRoutesUpdateOutputs]
	start := time.Now()
	err := r.Create(&KvRoutesUpdateInputs{Store: testStore, Namespace: "ns", Key: "routes", Entry: "/a"}, &out)
	require.ErrorIs(t, err, context.Canceled)
	require.ErrorContains(t, err, testStore)
	require.Less(t, time.Since(start), 10*time.Second)
	require.Equal(t, 1, f.calls["UpdateKeys"])
}
