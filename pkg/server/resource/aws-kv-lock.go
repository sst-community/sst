package resource

import (
	"context"
	"errors"
	"fmt"
	"math/rand"
	"strings"
	"sync"
	"time"

	"github.com/aws/aws-sdk-go-v2/service/cloudfrontkeyvaluestore/types"
)

// A KeyValueStore write is a read-modify-write against the ETag of the whole
// store: every writer reads the ETag, then calls UpdateKeys with IfMatch, and
// a writer that loses the race has to start over. All the KvKeys and
// KvRoutesUpdate resources of a deploy run in one process, so they take turns
// on a lock per store, and only a write from outside the process, such as
// another stage's deploy on a shared Router, can still change the ETag. Those
// are retried with backoff, a limited number of times.

var kvStoreLocks sync.Map // store ARN -> *sync.Mutex

func lockKvStore(store string) func() {
	m, _ := kvStoreLocks.LoadOrStore(store, &sync.Mutex{})
	mu := m.(*sync.Mutex)
	mu.Lock()
	return mu.Unlock
}

// errKvStoreChanged is what an attempt returns when it read the store in the
// middle of another writer's change, so it has to read it again
var errKvStoreChanged = errors.New("the key-value store changed while it was read")

// kvAttempts is how many times a write is tried before it fails
var kvAttempts = 12

// kvBackoff is how long to wait before the next try after attempt (from 1) lost
// the race: a random time up to 100ms doubled each attempt, at most 5s, and at
// least 50ms
var kvBackoff = func(attempt int) time.Duration {
	ceiling := 100 * time.Millisecond << min(attempt-1, 6)
	ceiling = min(ceiling, 5*time.Second)
	return 50*time.Millisecond + time.Duration(rand.Int63n(int64(ceiling)))
}

// isKvConflict is whether err means another writer changed the store first
func isKvConflict(err error) bool {
	if errors.Is(err, errKvStoreChanged) {
		return true
	}
	var validation *types.ValidationException
	return errors.As(err, &validation) &&
		validation.Message != nil &&
		strings.Contains(*validation.Message, "Pre-Condition failed")
}

// withKvStore runs attempt with the store's lock held, again after a backoff
// while another writer changes the store first, up to kvAttempts times. The
// lock is not held during the wait, so the other writers of the process go on.
// attempt must not call withKvStore itself.
func withKvStore(ctx context.Context, store string, attempt func() error) error {
	locked := func() error {
		defer lockKvStore(store)()
		return attempt()
	}
	for n := 1; ; n++ {
		err := locked()
		if err == nil || !isKvConflict(err) {
			return err
		}
		if n == kvAttempts {
			return fmt.Errorf("the CloudFront KeyValueStore %s changed during each of %d attempts to write to it, so SST stopped trying. Something else is writing to it at the same time, such as another deploy that uses the same Router. Deploy again when that's done: %w", store, kvAttempts, err)
		}
		wait := time.NewTimer(kvBackoff(n))
		select {
		case <-ctx.Done():
			wait.Stop()
			return fmt.Errorf("stopped writing to the CloudFront KeyValueStore %s: %w", store, ctx.Err())
		case <-wait.C:
		}
	}
}
