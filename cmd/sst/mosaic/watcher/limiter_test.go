package watcher

import (
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

const testWindow = 100 * time.Millisecond

type published struct {
	mu    sync.Mutex
	paths []string
}

func (p *published) add(path string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.paths = append(p.paths, path)
}

func (p *published) count() int {
	p.mu.Lock()
	defer p.mu.Unlock()
	return len(p.paths)
}

// testClock is the limiter's clock in a test: it moves only when the test
// advances it, so whether changes fall in one window doesn't depend on how
// fast the machine runs the test.
type testClock struct {
	mu     sync.Mutex
	now    time.Time
	timers []testTimer
}

type testTimer struct {
	at time.Time
	f  func()
}

func (c *testClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}

func (c *testClock) AfterFunc(d time.Duration, f func()) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.timers = append(c.timers, testTimer{at: c.now.Add(d), f: f})
}

// advance moves the clock on by d and runs the timers that are then due.
func (c *testClock) advance(d time.Duration) {
	c.mu.Lock()
	c.now = c.now.Add(d)
	due, waiting := []func(){}, []testTimer{}
	for _, timer := range c.timers {
		if timer.at.After(c.now) {
			waiting = append(waiting, timer)
		} else {
			due = append(due, timer.f)
		}
	}
	c.timers = waiting
	c.mu.Unlock()
	for _, f := range due {
		f()
	}
}

func newTestLimiter(t *testing.T) (*changeLimiter, *published, string, *testClock) {
	t.Helper()
	p := &published{}
	path := filepath.Join(t.TempDir(), "handler.ts")
	require.NoError(t, os.WriteFile(path, []byte("v1"), 0644))
	clock := &testClock{now: time.Unix(1_700_000_000, 0)}
	l := newChangeLimiter(testWindow, p.add)
	l.now, l.afterFunc = clock.Now, clock.AfterFunc
	return l, p, path, clock
}

// Write content of a new length, so the size changes even when the
// modification time's resolution is coarse.
func rewrite(t *testing.T, path string, n int) {
	t.Helper()
	require.NoError(t, os.WriteFile(path, make([]byte, n), 0644))
}

func TestChangeLimiterPublishesFirstChangeAtOnce(t *testing.T) {
	l, p, path, _ := newTestLimiter(t)
	l.change(path, false)
	assert.Equal(t, 1, p.count())
}

// A save right after another isn't lost: it's published when the window
// ends, once, however many changes came in it.
func TestChangeLimiterPublishesChangesInTheWindowOnceAtTheEnd(t *testing.T) {
	l, p, path, clock := newTestLimiter(t)
	l.change(path, false)
	for i := range 3 {
		clock.advance(testWindow / 10)
		rewrite(t, path, 10+i)
		l.change(path, false)
	}
	assert.Equal(t, 1, p.count(), "nothing more until the window ends")
	clock.advance(testWindow)
	assert.Equal(t, 2, p.count(), "the window's changes are published when it ends")
	clock.advance(2 * testWindow)
	assert.Equal(t, 2, p.count(), "one publish for the whole window")
}

// Whether changes fall in one window is the limiter's clock's, not how long
// the machine took between them: a slow CI runner once took longer than the
// window to write the file three times, and the test saw a second publish
// (#389).
func TestChangeLimiterWindowFollowsItsClock(t *testing.T) {
	l, p, path, _ := newTestLimiter(t)
	l.change(path, false)
	time.Sleep(testWindow + 50*time.Millisecond)
	rewrite(t, path, 15)
	l.change(path, false)
	assert.Equal(t, 1, p.count(), "a change before the clock passes the window waits for it")
}

// FSEvents can report one write as a create and then a modify. When the
// file is as it was at the last publish, the second report is dropped.
func TestChangeLimiterSkipsTheWindowWhenTheFileIsUnchanged(t *testing.T) {
	l, p, path, clock := newTestLimiter(t)
	l.change(path, false)
	l.change(path, false)
	clock.advance(3 * testWindow)
	assert.Equal(t, 1, p.count())
}

func TestChangeLimiterDropsDiscoveryInTheWindow(t *testing.T) {
	l, p, path, clock := newTestLimiter(t)
	l.change(path, false)
	rewrite(t, path, 20)
	l.change(path, true)
	clock.advance(3 * testWindow)
	assert.Equal(t, 1, p.count())
}

// The walk can report a new file before its content is written, and the
// write that follows is then a change: it's published when the window ends.
func TestChangeLimiterPublishesAWriteAfterDiscovery(t *testing.T) {
	l, p, path, clock := newTestLimiter(t)
	l.change(path, true)
	rewrite(t, path, 30)
	l.change(path, false)
	assert.Equal(t, 1, p.count(), "the write waits for the window")
	clock.advance(testWindow)
	assert.Equal(t, 2, p.count())
}

func TestChangeLimiterPublishesAtOnceAfterTheWindow(t *testing.T) {
	l, p, path, clock := newTestLimiter(t)
	l.change(path, false)
	clock.advance(testWindow + 20*time.Millisecond)
	rewrite(t, path, 40)
	l.change(path, false)
	assert.Equal(t, 2, p.count())
}

func TestChangeLimiterPublishesNothingAfterClose(t *testing.T) {
	l, p, path, clock := newTestLimiter(t)
	l.change(path, false)
	rewrite(t, path, 50)
	l.change(path, false) // waits for the window
	l.close()
	clock.advance(3 * testWindow)
	l.change(path, false)
	assert.Equal(t, 1, p.count(), "neither the waiting window nor a new change publishes")
}

// A long sst dev session changes many files. Those whose window has passed
// are forgotten, so the limiter doesn't keep one entry for every file ever
// changed, and a file still waiting for its window to end is kept.
func TestChangeLimiterForgetsFilesWhoseWindowPassed(t *testing.T) {
	l, p, path, clock := newTestLimiter(t)
	defer l.close()
	dir := filepath.Dir(path)
	for i := range 100 {
		l.change(filepath.Join(dir, fmt.Sprintf("old%d.ts", i)), false)
	}
	clock.advance(2 * testWindow)

	l.change(path, false)
	l.change(path, false) // pending until its window ends
	l.mu.Lock()
	kept := len(l.files)
	l.mu.Unlock()
	assert.Equal(t, 1, kept, "files whose window passed are forgotten")

	// a forgotten file's next change is still published at once
	l.change(filepath.Join(dir, "old0.ts"), false)
	assert.Equal(t, 102, p.count())
}
