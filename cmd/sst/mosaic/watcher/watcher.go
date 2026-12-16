package watcher

import (
	"context"
	"fmt"
	"io/fs"
	"log/slog"
	"math"
	"os"
	pathpkg "path"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/fsnotify/fsnotify"
	"github.com/sst/sst/v3/pkg/bus"
	"github.com/sst/sst/v3/pkg/flag"
	"github.com/sst/sst/v3/pkg/project"
)

// FilesChangedEvent lists the files that changed, once nothing in the project
// has changed for a while (see changeLimiter): one event for a save, an
// agent's edits or a checkout, however many files they wrote.
type FilesChangedEvent struct {
	Paths []string
}

// WarningEvent is something about the watched files that the person running
// sst dev should know: files that keep changing, which build and deploy again
// and again, or an SST_WATCHER_DEBOUNCE that can't be read.
type WarningEvent struct {
	Message string
}

type WatchConfig struct {
	Root  string
	Watch project.Watch
}

// defaultQuiet is how long nothing in the project has to change before sst
// dev publishes the changes, unless SST_WATCHER_DEBOUNCE says otherwise.
const defaultQuiet = time.Second

// devQuiet is the window of sst dev, from SST_WATCHER_DEBOUNCE. debounceErr
// is why its value was ignored, which Start logs.
var devQuiet, debounceErr = debounce(flag.SST_WATCHER_DEBOUNCE)

// debounce reads SST_WATCHER_DEBOUNCE: a whole number of milliseconds, 0 or
// more, that a time.Duration holds. Unset, or anything else, the window is
// defaultQuiet.
func debounce(value string) (time.Duration, error) {
	if value == "" {
		return defaultQuiet, nil
	}
	ms, err := strconv.ParseInt(value, 10, 64)
	if err != nil || ms < 0 || ms > math.MaxInt64/int64(time.Millisecond) {
		return defaultQuiet, fmt.Errorf("SST_WATCHER_DEBOUNCE is %q, not a number of milliseconds", value)
	}
	return time.Duration(ms) * time.Millisecond, nil
}

// DebounceWarning is the warning about an SST_WATCHER_DEBOUNCE that can't be
// read, or nil, for the UI to show when sst dev starts. Start logs it too, but
// on the bus it would come before the UI listens.
func DebounceWarning() *WarningEvent {
	if debounceErr == nil {
		return nil
	}
	return &WarningEvent{Message: fmt.Sprintf("%v: sst dev waits %d ms.", debounceErr, defaultQuiet.Milliseconds())}
}

// quiet is the window the watcher uses: devQuiet, which the tests shorten.
// A test sets it before it starts a watcher, and the tests don't run in
// parallel, so no watcher reads it while it changes.
var quiet = devQuiet

// changeLimiter publishes the files that changed once nothing has changed for
// a window: every change, to any file, starts the window again. A save that
// truncates the file and then writes it, a formatter that rewrites it right
// after, an agent that edits fifty files, or a checkout that rewrites
// thousands, give one publish, of every file as it ends up, so sst dev builds
// and deploys once, after the last change, not once per write and not from a
// version in between. One publish for them all also keeps a checkout's
// thousands of files from overflowing the bus, which drops what a subscriber
// hasn't taken. A file the walk discovers is one more change, so its
// content written right after joins the same publish.
//
// What it costs: sst dev starts a build a window after the last change, not
// at the first. Files that never stop changing, such as a database, a log or
// a bundler's output inside the watched paths, would hold back every publish.
// So once the changes have been held back for warnAfter windows, the limiter
// publishes what changed, and again every warnAfter windows while they go on,
// and names what keeps changing, once, so it can go into watch.ignore.
type changeLimiter struct {
	mu     sync.Mutex
	window time.Duration
	// the files changed since the last publish, in the order they first
	// changed, and how many times each changed
	files   []string
	changes map[string]int
	// when the first and the last of those changes came, and whether a timer
	// waits for the window to end
	first   time.Time
	last    time.Time
	waiting bool
	publish func(paths []string)
	// warn is told what keeps changing, once the changes have been held back
	// for warnAfter windows, and once until they stop
	warn   func(churn)
	warned bool
	closed bool
	// now and afterFunc are time.Now and time.AfterFunc, which a test replaces
	// with a clock of its own
	now       func() time.Time
	afterFunc func(time.Duration, func())
}

// warnAfter is how many windows the changes are held back, ten seconds in sst
// dev, before the limiter publishes them anyway and warns, and how many times a
// file has to change for the warning to name it rather than its directory.
const warnAfter = 10

// churn is what keeps the changes from stopping: a file, or a directory where
// file after file changes, like a bundler's output with new names every build.
type churn struct {
	path string
	dir  bool
	// how many times the file changed, or how many files in the directory did
	count int
	over  time.Duration
}

// churnMessage is the warning about what keeps changing, which names it
// relative to root, the project's. The project root itself is never named:
// "." in watch.ignore would leave out every file.
func churnMessage(root string, c churn) string {
	name := c.path
	if rel, err := filepath.Rel(root, c.path); err == nil {
		name = rel
	}
	over := c.over.Round(time.Millisecond)
	if over >= time.Second {
		over = over.Round(time.Second)
	}
	const advice = " To avoid a build and deploy loop, add %s to watch.ignore and restart sst dev."
	switch {
	case !c.dir:
		return fmt.Sprintf("%s keeps changing (%d times in %s)."+advice, name, c.count, over, name)
	case name == ".":
		return fmt.Sprintf("Files in the project root keep changing (%d in %s)."+advice, c.count, over, "them")
	default:
		return fmt.Sprintf("Files in %s keep changing (%d in %s)."+advice, name, c.count, over, name)
	}
}

func newChangeLimiter(window time.Duration, publish func(paths []string)) *changeLimiter {
	return &changeLimiter{
		window:    window,
		changes:   map[string]int{},
		publish:   publish,
		warn:      func(churn) {},
		now:       time.Now,
		afterFunc: func(d time.Duration, f func()) { time.AfterFunc(d, f) },
	}
}

func (l *changeLimiter) change(path string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.closed {
		return
	}
	if l.changes[path] == 0 {
		l.files = append(l.files, path)
	}
	l.changes[path]++
	l.last = l.now()
	if !l.waiting {
		l.waiting = true
		l.first = l.last
		l.afterFunc(l.window, l.flush)
	}
}

// flush publishes the changed files when the window has passed since the last
// change, or waits for the rest of it.
func (l *changeLimiter) flush() {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.closed {
		return
	}
	now := l.now()
	if rest := l.last.Add(l.window).Sub(now); rest > 0 {
		if held := now.Sub(l.first); held >= warnAfter*l.window {
			if !l.warned {
				l.warned = true
				l.warn(l.whatChurns(held))
			}
			// the changes go on: publish those so far, and hold the next ones
			// back for as long at most
			l.first = now
			l.publishChanges()
		}
		l.afterFunc(rest, l.flush)
		return
	}
	l.waiting, l.warned = false, false
	l.publishChanges()
}

// publishChanges publishes the files changed since the last publish, if any.
func (l *changeLimiter) publishChanges() {
	if len(l.files) == 0 {
		return
	}
	files := l.files
	l.files, l.changes = nil, map[string]int{}
	l.publish(files)
}

// whatChurns is what kept the changes from stopping since the last publish:
// the file that changed most, when it changed warnAfter times, or else the
// directory where the most files changed. A tie goes to the first to get
// there.
func (l *changeLimiter) whatChurns(over time.Duration) churn {
	most := ""
	for _, path := range l.files {
		if most == "" || l.changes[path] > l.changes[most] {
			most = path
		}
	}
	if l.changes[most] >= warnAfter {
		return churn{path: most, count: l.changes[most], over: over}
	}
	files := map[string]int{}
	most = ""
	for _, path := range l.files {
		dir := filepath.Dir(path)
		files[dir]++
		if most == "" || files[dir] > files[most] {
			most = dir
		}
	}
	return churn{path: most, dir: true, count: files[most], over: over}
}

// close stops publishing, including from a window still waiting to end, so a
// watcher that has stopped publishes nothing more.
func (l *changeLimiter) close() {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.closed = true
}

// hasGlobMeta reports whether a watch.paths entry is a glob, which only the
// legacy array form expands.
func hasGlobMeta(path string) bool {
	return strings.ContainsAny(path, "*?[")
}

// listedRoots resolves the watch.paths entries written out without a glob.
// skipDir watches these even when they are hidden or named node_modules. A
// legacy array glob such as "*" can match node_modules or .git, and those
// stay skipped.
func listedRoots(root string, watch project.Watch) ([]string, error) {
	var paths []string
	for _, path := range watch.Paths {
		if !hasGlobMeta(path) {
			paths = append(paths, path)
		}
	}
	if len(paths) == 0 {
		return nil, nil
	}
	return resolvePaths(root, paths, watch.UsesLegacyArray())
}

// resolvePaths turns watch.paths entries into the directories to walk, for
// both resolveWatch and listedRoots: it expands the legacy array form, then
// resolves each entry against root. With no entries it returns root.
func resolvePaths(root string, paths []string, legacy bool) ([]string, error) {
	root = filepath.Clean(root)
	if legacy {
		var err error
		paths, err = expandLegacyPaths(root, paths)
		if err != nil {
			return nil, err
		}
	}
	return resolveRoots(root, paths)
}

func resolveWatch(root string, watch project.Watch) ([]string, []string, error) {
	roots, err := resolvePaths(root, watch.Paths, watch.UsesLegacyArray())
	if err != nil {
		return nil, nil, err
	}

	ignore := make([]string, 0, len(watch.Ignore))
	for _, path := range watch.Ignore {
		ignore = append(ignore, normalizePath(path))
	}

	return roots, ignore, nil
}

func expandLegacyPaths(root string, paths []string) ([]string, error) {
	expanded := make([]string, 0, len(paths))
	seen := map[string]bool{}
	for _, path := range paths {
		matches := []string{path}
		if hasGlobMeta(path) {
			resolved, err := filepath.Glob(filepath.Join(root, filepath.FromSlash(path)))
			if err != nil {
				return nil, err
			}
			matches = nil
			for _, match := range resolved {
				watchPath, err := legacyWatchPath(root, match)
				if err != nil {
					return nil, err
				}
				matches = append(matches, watchPath)
			}
		}

		for _, match := range matches {
			match = filepath.ToSlash(filepath.Clean(match))
			if seen[match] {
				continue
			}
			seen[match] = true
			expanded = append(expanded, match)
		}
	}

	return expanded, nil
}

func legacyWatchPath(root string, path string) (string, error) {
	resolved := path
	if !filepath.IsAbs(resolved) {
		resolved = filepath.Join(root, filepath.FromSlash(path))
	}

	info, err := os.Stat(resolved)
	if err == nil && !info.IsDir() {
		resolved = filepath.Dir(resolved)
	}
	if err != nil && !os.IsNotExist(err) {
		return "", err
	}

	rel, err := filepath.Rel(root, resolved)
	if err != nil {
		return "", err
	}

	return filepath.ToSlash(rel), nil
}

func resolveRoots(root string, paths []string) ([]string, error) {
	if len(paths) == 0 {
		paths = []string{"."}
	}

	seen := map[string]bool{}
	var roots []string

	for _, path := range paths {
		resolved := filepath.Clean(filepath.Join(root, filepath.FromSlash(path)))
		if seen[resolved] {
			continue
		}

		info, err := os.Stat(resolved)
		if err != nil {
			if os.IsNotExist(err) {
				continue
			}
			return nil, err
		}

		if !info.IsDir() {
			continue
		}

		seen[resolved] = true
		roots = append(roots, resolved)
	}

	return roots, nil
}

// dirEntry is the part of os.FileInfo and fs.DirEntry that shouldSkipDir needs.
type dirEntry interface {
	Name() string
	IsDir() bool
}

// skippedByName holds the built-in rules, for the walk (skipDir) and for the
// recursive backend (inSkippedDir) alike. They skip a directory by its own
// name: hidden, or with node_modules in it, which also catches copies such as
// node_modules.old that can be as big. A directory listed by name in
// watch.paths (see listedRoots) is exempt, and so are the directories on the
// way to it, such as .config for .config/types, as the walk has to pass
// through them. Directories under a listed one aren't exempt, so a listed
// packages/api still skips its node_modules.
func skippedByName(path string, listed []string) bool {
	name := filepath.Base(path)
	if !strings.HasPrefix(name, ".") && !strings.Contains(name, "node_modules") {
		return false
	}
	for _, r := range listed {
		if isWithinPath(path, r) {
			return false
		}
	}
	return true
}

// shouldSkipDir is skipDir with nothing listed in watch.paths.
func shouldSkipDir(root string, ignore []string, path string, info dirEntry) bool {
	return skipDir(root, nil, ignore, path, info)
}

func isIgnored(root string, ignore []string, path string) bool {
	if len(ignore) == 0 {
		return false
	}

	rel, err := filepath.Rel(root, path)
	if err != nil {
		return false
	}

	rel = normalizePath(rel)
	for _, prefix := range ignore {
		if matchesIgnore(prefix, rel) {
			return true
		}
	}

	return false
}

func matchesIgnore(pattern string, path string) bool {
	if pattern == "." {
		return true
	}

	if strings.Contains(pattern, "/") {
		return path == pattern || strings.HasPrefix(path, pattern+"/")
	}

	for part := range strings.SplitSeq(path, "/") {
		matched, err := pathpkg.Match(pattern, part)
		if err == nil && matched {
			return true
		}
	}

	return false
}

// skipDir reports whether the walk and the event loop skip a directory: by
// the built-in rules (skippedByName), or by watch.ignore, which applies to
// listed paths too. The walk skips a directory before entering it, so nothing
// below one is reached. The project root itself is always watched, whatever
// it or the directories above it are called. On the way to a listed path,
// shouldWatchDir still prunes everything else, so .config/other isn't watched
// for a listed .config/types.
func skipDir(root string, listed []string, ignore []string, path string, info dirEntry) bool {
	if !info.IsDir() {
		return false
	}
	if filepath.Clean(path) != filepath.Clean(root) && skippedByName(path, listed) {
		return true
	}
	return isIgnored(root, ignore, path)
}

func isWatchedPath(roots []string, path string) bool {
	for _, root := range roots {
		if isWithinPath(root, path) {
			return true
		}
	}

	return false
}

func shouldWatchDir(projectRoot string, roots []string, path string) bool {
	if filepath.Clean(path) == filepath.Clean(projectRoot) {
		return true
	}
	if isWatchedPath(roots, path) {
		return true
	}
	if !isWithinPath(projectRoot, path) {
		return false
	}

	for _, root := range roots {
		if isWithinPath(path, root) {
			return true
		}
	}

	return false
}

func normalizePath(path string) string {
	path = filepath.ToSlash(filepath.Clean(path))
	if path == "./" {
		return "."
	}
	return strings.TrimPrefix(path, "./")
}

func Start(ctx context.Context, config WatchConfig) error {
	log := slog.Default().With("service", "watcher")
	log.Info("starting", "root", config.Root)
	defer log.Info("done")

	roots, ignore, err := resolveWatch(config.Root, config.Watch)
	if err != nil {
		return err
	}
	listed, err := listedRoots(config.Root, config.Watch)
	if err != nil {
		return err
	}

	// The project root plus any watched path outside it. A recursive backend
	// watches these trees whole; a per-directory backend walks them.
	trees := []string{filepath.Clean(config.Root)}
	for _, match := range roots {
		if !isWithinPath(config.Root, match) {
			trees = append(trees, match)
		}
	}

	headFile := filepath.Join(config.Root, ".git/HEAD")
	b, err := newBackend(trees, roots, listed, headFile, log)
	if err != nil {
		return err
	}
	defer b.Close()
	log.Info("watching", "backend", b.Name(), "recursive", b.Recursive(), "debounce", quiet)
	if debounceErr != nil {
		log.Warn("ignoring SST_WATCHER_DEBOUNCE, using the default", "err", debounceErr, "debounce", defaultQuiet)
	}

	limiter := newChangeLimiter(quiet, func(paths []string) {
		bus.Publish(&FilesChangedEvent{Paths: paths})
	})
	limiter.warn = func(c churn) {
		log.Warn("files keep changing, publishing them anyway", "path", c.path, "dir", c.dir, "count", c.count, "over", c.over)
		bus.Publish(&WarningEvent{Message: churnMessage(config.Root, c)})
	}
	defer limiter.close()
	publishChange := limiter.change

	// watchTree walks a directory tree. It adds each directory to a
	// per-directory backend, and when publish is set it reports the files it
	// finds, which covers a directory that is created or moved in with files
	// already inside it. WalkDir reads entry types from the directory listing,
	// so it doesn't stat every file.
	watchTree := func(path string, publish bool) error {
		return filepath.WalkDir(path, func(path string, d fs.DirEntry, err error) error {
			if err != nil {
				if os.IsNotExist(err) {
					return nil
				}
				return err
			}

			if d.IsDir() {
				if skipDir(config.Root, listed, ignore, path, d) {
					return filepath.SkipDir
				}
				if !shouldWatchDir(config.Root, roots, path) {
					return filepath.SkipDir
				}
				if b.Recursive() {
					return nil
				}

				log.Info("watching", "path", path)
				return b.Add(path)
			}

			if publish && isWatchedPath(roots, path) && !isIgnored(config.Root, ignore, path) {
				log.Info("discovered new file in directory", "path", path)
				publishChange(path)
			}

			return nil
		})
	}

	if !b.Recursive() {
		if err := b.Add(config.Root); err != nil {
			return err
		}
		for _, tree := range trees {
			if err := watchTree(tree, false); err != nil {
				return err
			}
		}
		b.Add(headFile)
	}

	return watchLoop(ctx, b.Events(), b.Errors(), log, config.Root, roots, listed, ignore, watchTree, publishChange)
}

// watchLoop runs the fsnotify event loop. It drains both the Events and
// Errors channels: in fsnotify v1.7.0 the Errors channel is unbuffered, so
// an unread error blocks the reader goroutine and silently stops delivery
// of all further events.
func watchLoop(
	ctx context.Context,
	events <-chan fsnotify.Event,
	errs <-chan error,
	log *slog.Logger,
	root string,
	roots []string,
	listed []string,
	ignore []string,
	watchTree func(path string, publish bool) error,
	publishChange func(path string),
) error {
	for {
		select {
		case event, ok := <-events:
			if !ok {
				return nil
			}
			if event.Op&(fsnotify.Write|fsnotify.Create) == 0 {
				log.Info("ignoring file event", "path", event.Name, "op", event.Op)
				continue
			}
			if event.Op&fsnotify.Create != 0 {
				info, err := os.Stat(event.Name)
				if err != nil && !os.IsNotExist(err) {
					return err
				}
				if err == nil && info.IsDir() {
					if skipDir(root, listed, ignore, event.Name, info) || !shouldWatchDir(root, roots, event.Name) {
						log.Info("ignoring created directory", "path", event.Name)
						continue
					}

					err = watchTree(event.Name, true)
					if err != nil {
						return err
					}

					// Catch nested dirs/files created while fsnotify attaches to the new dir.
					select {
					case <-time.After(50 * time.Millisecond):
					case <-ctx.Done():
						return nil
					}
					err = watchTree(event.Name, true)
					if err != nil {
						return err
					}
					continue
				}
			}
			if !isWatchedPath(roots, event.Name) {
				log.Info("ignoring unwatched file event", "path", event.Name, "op", event.Op)
				continue
			}
			if isIgnored(root, ignore, event.Name) {
				log.Info("ignoring ignored file event", "path", event.Name, "op", event.Op)
				continue
			}
			log.Info("file event", "path", event.Name, "op", event.Op)
			publishChange(event.Name)
		case err, ok := <-errs:
			if !ok {
				return nil
			}
			// Drain the error channel. fsnotify's sendError blocks until the
			// error is read, so leaving it unread wedges the reader goroutine
			// and silently stops all further events.
			log.Error("watcher error", "err", err)
		case <-ctx.Done():
			return nil
		}
	}
}

func isWithinPath(root string, path string) bool {
	rel, err := filepath.Rel(root, path)
	if err != nil {
		return false
	}

	rel = normalizePath(rel)
	return rel == "." || (!strings.HasPrefix(rel, "../") && rel != "..")
}

// inSkippedDir reports whether path is inside a directory the per-directory
// walk never enters, for the recursive backend, which watches whole trees.
// It applies skippedByName to each directory between tree and path, as the
// walk does from the root down; tree itself is always watched. watch.ignore
// is left to the loop.
func inSkippedDir(tree string, listed []string, path string) bool {
	tree = filepath.Clean(tree)
	for dir := filepath.Dir(filepath.Clean(path)); dir != tree && isWithinPath(tree, dir); dir = filepath.Dir(dir) {
		if skippedByName(dir, listed) {
			return true
		}
	}
	return false
}
