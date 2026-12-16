package watcher

import (
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

const testWindow = 100 * time.Millisecond

// published keeps what the limiter publishes, one list of files each time.
type published struct {
	mu      sync.Mutex
	batches [][]string
}

func (p *published) add(paths []string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.batches = append(p.batches, paths)
}

func (p *published) count() int {
	p.mu.Lock()
	defer p.mu.Unlock()
	return len(p.batches)
}

func (p *published) all() [][]string {
	p.mu.Lock()
	defer p.mu.Unlock()
	return append([][]string(nil), p.batches...)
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

func newTestLimiter(t *testing.T) (*changeLimiter, *published, *testClock) {
	t.Helper()
	p := &published{}
	clock := &testClock{now: time.Unix(1_700_000_000, 0)}
	l := newChangeLimiter(testWindow, p.add)
	l.now, l.afterFunc = clock.Now, clock.AfterFunc
	t.Cleanup(l.close)
	return l, p, clock
}

func TestChangeLimiterPublishesOnceNothingChangesForTheWindow(t *testing.T) {
	l, p, clock := newTestLimiter(t)
	l.change("handler.ts")
	assert.Equal(t, 0, p.count(), "not at once")
	clock.advance(testWindow - time.Millisecond)
	assert.Equal(t, 0, p.count(), "not before the window ends")
	clock.advance(time.Millisecond)
	assert.Equal(t, [][]string{{"handler.ts"}}, p.all())
}

// A save that truncates the file and then writes it reports two changes: one
// publish, after the write.
func TestChangeLimiterPublishesATruncatingSaveOnce(t *testing.T) {
	l, p, clock := newTestLimiter(t)
	l.change("handler.ts")
	clock.advance(5 * time.Millisecond)
	l.change("handler.ts")
	clock.advance(3 * testWindow)
	assert.Equal(t, [][]string{{"handler.ts"}}, p.all())
}

// Changes that keep coming, however long for, are published once, a window
// after the last.
func TestChangeLimiterStartsTheWindowAgainAtEveryChange(t *testing.T) {
	l, p, clock := newTestLimiter(t)
	for range 20 {
		l.change("handler.ts")
		clock.advance(testWindow / 2)
	}
	assert.Equal(t, 0, p.count(), "nothing while the changes keep coming")
	clock.advance(testWindow / 2)
	assert.Equal(t, 1, p.count(), "one publish once they stop")
	clock.advance(3 * testWindow)
	assert.Equal(t, 1, p.count())
}

// The window is the whole project's: changes to many files, one after the
// other, are published together after the last, in one list with each file
// once, in the order they first changed.
func TestChangeLimiterWaitsForEveryFile(t *testing.T) {
	l, p, clock := newTestLimiter(t)
	for i := range 30 {
		l.change(fmt.Sprintf("f%d.ts", i))
		l.change("index.ts")
		clock.advance(testWindow / 2)
	}
	assert.Equal(t, 0, p.count(), "nothing while any file keeps changing")
	clock.advance(testWindow / 2)
	require.Equal(t, 1, p.count(), "one publish for all the files")
	files := p.all()[0]
	assert.Len(t, files, 31)
	assert.Equal(t, "f0.ts", files[0])
	assert.Equal(t, "index.ts", files[1])
	assert.Equal(t, "f29.ts", files[30])
}

// Whether a change falls in the window is the limiter's clock's, not how long
// the machine took between them: a slow CI runner once took longer than the
// window between two changes, and the test saw a second publish (#389).
func TestChangeLimiterWindowFollowsItsClock(t *testing.T) {
	l, p, _ := newTestLimiter(t)
	l.change("handler.ts")
	time.Sleep(testWindow + 50*time.Millisecond)
	l.change("handler.ts")
	assert.Equal(t, 0, p.count(), "the window waits for the clock")
}

func TestChangeLimiterStartsAgainAfterAPublish(t *testing.T) {
	l, p, clock := newTestLimiter(t)
	l.change("handler.ts")
	clock.advance(testWindow)
	l.change("handler.ts")
	assert.Equal(t, 1, p.count(), "the next change waits for its own window")
	clock.advance(testWindow)
	assert.Equal(t, 2, p.count())
}

func TestChangeLimiterPublishesNothingAfterClose(t *testing.T) {
	l, p, clock := newTestLimiter(t)
	l.change("handler.ts") // waits for the window
	l.close()
	clock.advance(3 * testWindow)
	l.change("handler.ts")
	clock.advance(3 * testWindow)
	assert.Equal(t, 0, p.count(), "neither the waiting window nor a new change publishes")
}

// A long sst dev session changes many files. Once published they are
// forgotten, so the limiter doesn't keep every file changed in the session.
func TestChangeLimiterForgetsWhatItPublished(t *testing.T) {
	l, p, clock := newTestLimiter(t)
	for i := range 100 {
		l.change(fmt.Sprintf("f%d.ts", i))
	}
	clock.advance(testWindow)
	require.Equal(t, 1, p.count())
	assert.Len(t, p.all()[0], 100)
	l.mu.Lock()
	defer l.mu.Unlock()
	assert.Empty(t, l.files)
	assert.Empty(t, l.changed)
}
