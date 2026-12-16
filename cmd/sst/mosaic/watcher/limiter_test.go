package watcher

import (
	"fmt"
	"path/filepath"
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

// Changes that keep coming, for less than ten windows, are published once, a
// window after the last.
func TestChangeLimiterStartsTheWindowAgainAtEveryChange(t *testing.T) {
	l, p, clock := newTestLimiter(t)
	for range 19 {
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
	for i := range 19 {
		l.change(fmt.Sprintf("f%d.ts", i))
		l.change("index.ts")
		clock.advance(testWindow / 2)
	}
	assert.Equal(t, 0, p.count(), "nothing while any file keeps changing")
	clock.advance(testWindow / 2)
	require.Equal(t, 1, p.count(), "one publish for all the files")
	files := p.all()[0]
	assert.Len(t, files, 20)
	assert.Equal(t, "f0.ts", files[0])
	assert.Equal(t, "index.ts", files[1])
	assert.Equal(t, "f18.ts", files[19])
}

// Whether a change falls in the window is up to the limiter's clock, not to how
// long the machine took between the changes, so a slow CI runner can't split
// one window in two (#389).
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
	assert.Empty(t, l.changes)
}

// warnings keeps what the limiter warns about.
type warnings struct {
	mu   sync.Mutex
	list []warning
}

type warning struct {
	over time.Duration
	most []fileChanges
}

func (w *warnings) add(over time.Duration, most []fileChanges) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.list = append(w.list, warning{over, most})
}

func (w *warnings) all() []warning {
	w.mu.Lock()
	defer w.mu.Unlock()
	return append([]warning(nil), w.list...)
}

// A file that keeps changing holds the window open. Once it has been open for
// ten windows, the limiter publishes what changed and warns, once, with the
// files that changed most.
func TestChangeLimiterWarnsAboutAFileThatKeepsChanging(t *testing.T) {
	l, p, clock := newTestLimiter(t)
	w := &warnings{}
	l.warn = w.add
	l.change("handler.ts")
	for range 30 {
		l.change("dev.db")
		clock.advance(testWindow / 2)
	}
	require.Len(t, w.all(), 1, "one warning, however long it goes on")
	assert.Equal(t, warning{10 * testWindow, []fileChanges{{"dev.db", 20}, {"handler.ts", 1}}}, w.all()[0])
	assert.Equal(t, [][]string{{"handler.ts", "dev.db"}}, p.all(), "what changed, after ten windows")
}

// Changes that never stop are published every ten windows, and once more when
// they stop, with no empty publish after.
func TestChangeLimiterPublishesEveryTenWindowsWhileChangesGoOn(t *testing.T) {
	l, p, clock := newTestLimiter(t)
	w := &warnings{}
	l.warn = w.add
	for range 50 {
		l.change("dev.db")
		clock.advance(testWindow / 2)
	}
	assert.Equal(t, 2, p.count(), "after ten and twenty windows")
	clock.advance(testWindow)
	assert.Equal(t, 3, p.count(), "and once they stop")
	clock.advance(3 * testWindow)
	assert.Equal(t, [][]string{{"dev.db"}, {"dev.db"}, {"dev.db"}}, p.all())
	assert.Len(t, w.all(), 1)
}

// Files that change once each but keep coming, like an agent's edits or a
// bundler's output with new names every build, are published after ten
// windows too, and the rest once they stop.
func TestChangeLimiterPublishesFilesThatChangeOnce(t *testing.T) {
	l, p, clock := newTestLimiter(t)
	w := &warnings{}
	l.warn = w.add
	for i := range 30 {
		l.change(fmt.Sprintf("src/f%02d.ts", i))
		clock.advance(testWindow / 2)
	}
	require.Len(t, w.all(), 1)
	assert.Len(t, w.all()[0].most, 5, "the five that changed most")
	require.Equal(t, 1, p.count(), "what changed, after ten windows")
	assert.Len(t, p.all()[0], 20)
	clock.advance(testWindow)
	require.Equal(t, 2, p.count(), "and the rest once they stop")
	assert.Len(t, p.all()[1], 10)
}

// The warning has the five files that changed most, most first, a tie going
// to the first to change.
func TestChangeLimiterMostChanged(t *testing.T) {
	l, _, _ := newTestLimiter(t)
	for _, c := range []struct {
		path  string
		times int
	}{{"a", 1}, {"b", 3}, {"c", 2}, {"d", 3}, {"e", 1}, {"f", 5}, {"g", 2}} {
		for range c.times {
			l.change(c.path)
		}
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	assert.Equal(t, []fileChanges{{"f", 5}, {"b", 3}, {"d", 3}, {"c", 2}, {"g", 2}}, l.mostChanged(5))
	assert.Equal(t, []fileChanges{{"f", 5}, {"b", 3}}, l.mostChanged(2))
}

// Among many files that changed as many times, like a checkout's, the
// warning has the first to change.
func TestChangeLimiterMostChangedOfATie(t *testing.T) {
	l, _, _ := newTestLimiter(t)
	// every other file changes twice
	for i := range 40 {
		for range 1 + i%2 {
			l.change(fmt.Sprintf("f%02d", i))
		}
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	assert.Equal(t, []fileChanges{{"f01", 2}, {"f03", 2}, {"f05", 2}, {"f07", 2}, {"f09", 2}}, l.mostChanged(5))
}

// The log lists the files relative to the project, with how many times each
// changed.
func TestDescribeChanges(t *testing.T) {
	root := filepath.FromSlash("/app")
	got := describeChanges(root, []fileChanges{{filepath.FromSlash("/app/data/dev.db"), 101}, {filepath.FromSlash("/app/src/a.ts"), 2}})
	assert.Equal(t, filepath.FromSlash("data/dev.db")+" (101), "+filepath.FromSlash("src/a.ts")+" (2)", got)
}

// Changes that stop right after a publish of the ten windows leave nothing to
// publish when the window ends: no empty publish.
func TestChangeLimiterPublishesNothingEmpty(t *testing.T) {
	l, p, clock := newTestLimiter(t)
	for range 20 {
		l.change("dev.db")
		clock.advance(testWindow / 2)
	}
	clock.advance(3 * testWindow)
	assert.Equal(t, [][]string{{"dev.db"}}, p.all())
}

func TestChangeLimiterDoesNotWarnBeforeTenWindows(t *testing.T) {
	l, p, clock := newTestLimiter(t)
	w := &warnings{}
	l.warn = w.add
	for range 17 {
		l.change("dev.db")
		clock.advance(testWindow / 2)
	}
	clock.advance(testWindow)
	assert.Equal(t, 1, p.count())
	assert.Empty(t, w.all())
}

// SST_WATCHER_DEBOUNCE sets the window in milliseconds. Unset, or not a whole
// number of milliseconds, the window is a second, and a value that can't be
// read says so.
func TestDebounce(t *testing.T) {
	for value, want := range map[string]time.Duration{
		"":     time.Second,
		"500":  500 * time.Millisecond,
		"2000": 2 * time.Second,
		"0":    0,
	} {
		got, err := debounce(value)
		require.NoError(t, err, value)
		assert.Equal(t, want, got, value)
	}
	for _, value := range []string{"abc", "-5", "1.5", "500ms", "1s", " 500", "9300000000000", "9223372036854775807"} {
		got, err := debounce(value)
		assert.Error(t, err, value)
		assert.Equal(t, time.Second, got, value)
	}
}

// Once the changes stop, changes that go on again are warned about again.
func TestChangeLimiterWarnsAgainAfterTheChangesStop(t *testing.T) {
	l, p, clock := newTestLimiter(t)
	w := &warnings{}
	l.warn = w.add
	for round := range 2 {
		for range 25 {
			l.change("dev.db")
			clock.advance(testWindow / 2)
		}
		clock.advance(testWindow)
		assert.Equal(t, 2*(round+1), p.count(), "after ten windows, and once they stop")
		assert.Len(t, w.all(), round+1)
	}
}

// A value that can't be read gives a warning, which the UI shows when sst dev
// starts. The value is read then, so one set by .env, which the CLI loads
// first, counts.
func TestDebounceWarning(t *testing.T) {
	t.Setenv("SST_WATCHER_DEBOUNCE", "500ms")
	require.NotNil(t, DebounceWarning())
	assert.Equal(t, `SST_WATCHER_DEBOUNCE is "500ms", not a number of milliseconds: sst dev waits 1000 ms.`, DebounceWarning().Message)
	t.Setenv("SST_WATCHER_DEBOUNCE", "500")
	assert.Nil(t, DebounceWarning())
	window, err := devQuiet()
	require.NoError(t, err)
	assert.Equal(t, 500*time.Millisecond, window)
}
