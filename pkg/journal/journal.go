// Package journal is a Pulumi state backend that keeps a journal.
//
// SST runs Pulumi against a DIY backend: a state file on disk, which SST pulls
// from its bucket before an update and pushes back while it runs. A DIY
// backend persists the state by rewriting the whole file after every resource
// it changes, one write at a time, so the cost of each step grows with the
// size of the stack. On a stack with ten thousand resources that is about two
// seconds per step, whatever the step does, and every parallel worker queues
// behind the same write.
//
// Pulumi Cloud does not pay this: the CLI sends it one small journal entry per
// step instead of the whole state. That protocol is Pulumi's public HTTP API,
// and nothing ties it to Pulumi Cloud, so this package serves the slice of it
// that `pulumi up`, `refresh` and `destroy` use, on 127.0.0.1, for the length
// of one update. Pulumi then journals. The entries are applied with Pulumi's
// own replayer, and the state file SST pushes is rebuilt from them whenever SST
// is about to push it, so what lands in the bucket, and when, is what landed
// there before.
package journal

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/pulumi/pulumi/pkg/v3/backend"
	stacksnapshot "github.com/pulumi/pulumi/pkg/v3/resource/stack/snapshot"
	"github.com/pulumi/pulumi/sdk/v3/go/common/apitype"
	utilenv "github.com/pulumi/pulumi/sdk/v3/go/common/util/env"
)

// Options say which state the backend serves.
type Options struct {
	// StatePath is the checkpoint file SST pulled, and the one it pushes.
	StatePath string
	// Org, Project and Stack name the stack as `--stack` does.
	Org, Project, Stack string
	// Dir is where Pulumi may keep the credentials it stores for this backend.
	// It should be the update's own working directory, which SST removes.
	Dir string
	// Report has the backend tell the UI what it does, as
	// SST_PULUMI_JOURNALING_LOGS asks. Without it its lines are in sst.log only.
	Report bool
}

// Server is the backend for one update.
type Server struct {
	opts   Options
	token  string
	log    *slog.Logger
	report reporter
	ln     net.Listener
	srv    *http.Server
	start  time.Time

	// mu guards the journal (the replayer, what it was fed, and whether the
	// file on disk is behind it) and the stack as the API describes it.
	mu       sync.Mutex
	state    *state
	replayer *backend.JournalReplayer
	dirty    bool
	// elided is set when entries that changed nothing came since the last
	// save: only the final save writes them.
	elided bool
	elide  *elision
	// whole is the last whole checkpoint, when Pulumi sends those instead of
	// journal entries.
	whole *snapshot
	// failed is why the journal takes no more entries: one the replayer
	// refused, or a state it could not rebuild.
	failed error
	// saveErr is why the last save failed, until one goes through.
	saveErr error
	// closeErr is the final save's error, for Err.
	closeErr error
	stats    stats
	stackID  string
	version  int
	tags     map[apitype.StackTagName]string
	updates  map[string]*update
	latest   *update

	// saveMu lets one save run at a time, and owns buf.
	saveMu sync.Mutex
	buf    bytes.Buffer

	closeOnce sync.Once
}

type stats struct {
	batches  int
	entries  int
	bytesIn  int64
	applying time.Duration
	events   int
	skipped  int
	saves    int
	// savedAt is how many entries the last save had.
	savedAt int
	saving  time.Duration
	slowest time.Duration
}

// Start reads the state and starts serving it.
func Start(opts Options) (*Server, error) {
	s := &Server{
		opts:   opts,
		log:    slog.Default().With("service", "journal"),
		report: reporter{on: opts.Report},
		start:  time.Now(),
		// The same stack always gets the same ID.
		stackID: uuid.NewSHA1(uuid.NameSpaceURL,
			[]byte(opts.Org+"/"+opts.Project+"/"+opts.Stack)).String(),
		tags:    map[apitype.StackTagName]string{},
		updates: map[string]*update{},
	}

	read := time.Now()
	st, err := readState(opts.StatePath)
	if err != nil {
		return nil, err
	}
	s.state = st
	s.replayer = backend.NewJournalReplayer(st.base)
	s.elide = newElision(st.base)
	took := time.Since(read)

	s.token, err = newToken()
	if err != nil {
		return nil, err
	}

	s.ln, err = net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	// No ReadHeaderTimeout: its deadline starts when a connection is accepted,
	// before any byte arrives, and the same timeout in pkg/server hung up on
	// real calls in large deploys (#377). Close closes a stalled connection.
	s.srv = &http.Server{Handler: s.routes()}
	go func() {
		if err := s.srv.Serve(s.ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
			s.log.Error("backend stopped serving", "err", err)
		}
	}()

	s.log.Info("backend started", "url", s.URL(), "resources", len(st.base.Resources), "read", took)
	s.report.printf("backend on %s, %s read (%s)", s.ln.Addr(), count(len(st.base.Resources), "resource", "resources"), seconds(took))
	return s, nil
}

func newToken() (string, error) {
	token := make([]byte, 16)
	if _, err := rand.Read(token); err != nil {
		return "", err
	}
	return hex.EncodeToString(token), nil
}

// URL is where the backend listens.
func (s *Server) URL() string {
	return "http://" + s.ln.Addr().String()
}

// Env is what points a Pulumi CLI at this backend. Appended after the DIY
// backend's own variables, these win.
func (s *Server) Env() []string {
	return []string{
		"PULUMI_BACKEND_URL=" + s.URL(),
		"PULUMI_ACCESS_TOKEN=" + s.token,
		// Pulumi stores the account it logs in with. Keep it out of the
		// shared PULUMI_HOME (global.CacheDir): the URL and the token change
		// on every update.
		"PULUMI_CREDENTIALS_PATH=" + s.opts.Dir,
		// The secrets keep being encrypted with SST's passphrase, which the
		// state records. Without this an HTTP backend defaults to Pulumi
		// Cloud's own secrets manager.
		"PULUMI_FALLBACK_TO_STATE_SECRETS_MANAGER=true",
	}
}

// Save writes the state the journal has reached, if it moved since the last
// save. SST calls it before every push.
func (s *Server) Save() error {
	_, err := s.save(false)
	return err
}

// flush writes the state the journal has reached when the update ends, the
// entries that changed nothing included, as Pulumi flushes its elided writes.
func (s *Server) flush() error {
	_, err := s.save(true)
	return err
}

// save reports whether it wrote the state.
func (s *Server) save(final bool) (bool, error) {
	s.saveMu.Lock()
	defer s.saveMu.Unlock()

	// A journal that broke still saves what it applied: Pulumi was told those
	// steps are safe.
	s.mu.Lock()
	if !s.dirty && (!final || !s.elided) {
		s.mu.Unlock()
		return false, nil
	}
	entries, since := s.stats.entries, s.stats.entries-s.stats.savedAt
	start := time.Now()
	next, err := s.reached()
	if err == nil {
		s.dirty, s.elided = false, false
	}
	s.mu.Unlock()
	if err != nil {
		return false, s.fail(fmt.Errorf("rebuilding the state: %w", err))
	}
	// Checked outside the lock, as the state is encoded below: the check only
	// reads what the deployment shares with the replayer.
	invalid := verify(next)
	built := time.Now()

	// Encoding happens outside the lock, so Pulumi's next entries are not held
	// up by it. The deployment shares slices and maps with the replayer, which
	// only the batches journalEntries applies under saveMu rewrite in place.
	if err := s.state.encode(&s.buf, next); err != nil {
		return false, s.unsaved(fmt.Errorf("encoding the state: %w", err))
	}
	encoded := time.Now()
	if err := writeFile(s.opts.StatePath, s.buf.Bytes()); err != nil {
		return false, s.unsaved(fmt.Errorf("writing the state: %w", err))
	}
	written := time.Now()

	took := written.Sub(start)
	s.mu.Lock()
	s.saveErr = nil
	s.stats.savedAt = entries
	s.stats.saves++
	s.stats.saving += took
	s.stats.slowest = max(s.stats.slowest, took)
	s.mu.Unlock()

	s.log.Info("state saved",
		"entries", entries, "new", since, "resources", next.resources, "bytes", s.buf.Len(),
		"build", built.Sub(start), "encode", encoded.Sub(built), "write", written.Sub(encoded))
	s.report.printf("saved %s, %s, after %s, %d new (build %s, encode %s, write %s)",
		count(next.resources, "resource", "resources"), kilobytes(s.buf.Len()), count(entries, "entry", "entries"), since,
		seconds(built.Sub(start)), seconds(encoded.Sub(built)), seconds(written.Sub(encoded)))
	if invalid != nil {
		// Pulumi fails the update at the step that broke the state. Here the
		// journal fails, and refuses Pulumi's next batch and its completion.
		// Pulumi's wording, and its name for the error, which SST looks for in
		// Pulumi's output to tell the user the state is corrupted.
		return true, s.fail(fmt.Errorf("failed to verify snapshot: snapshot integrity error: %w", invalid))
	}
	return true, nil
}

// verify checks the integrity of a state the journal rebuilt, as Pulumi checks
// every state it writes (SnapshotJournaler.saveSnapshot in its backend
// package), and records the result in the state the same way: the error, or
// none, which clears a record carried over from the state the update started
// from. As in Pulumi, the error is raised once the state is written. A whole
// checkpoint is left as Pulumi sent it: Pulumi checked it before sending it.
func verify(next snapshot) error {
	deployment, ok := next.deployment.(*apitype.DeploymentV3)
	if !ok {
		return nil
	}
	err := stacksnapshot.VerifyIntegrity(deployment)
	if err == nil {
		deployment.Metadata.IntegrityErrorMetadata = nil
		return nil
	}
	deployment.Metadata.IntegrityErrorMetadata = &apitype.SnapshotIntegrityErrorMetadataV1{
		Version: strconv.Itoa(next.version),
		Command: strings.Join(os.Args, " "),
		Error:   err.Error(),
		EnvVars: utilenv.ConfiguredVariables(),
	}
	return err
}

// reached is the state the journal has reached. Callers hold s.mu.
func (s *Server) reached() (snapshot, error) {
	// A whole checkpoint is saved as Pulumi sent it: rebuilt by the replayer,
	// it would keep only the pending creates of its base.
	if s.whole != nil {
		return *s.whole, nil
	}
	var deployment apitype.TypedDeployment
	err := guarded(func() (err error) {
		deployment, err = s.replayer.GenerateDeployment()
		return err
	})
	if err != nil {
		return snapshot{}, err
	}
	return snapshot{
		version:    deployment.Version,
		features:   deployment.Features,
		deployment: deployment.Deployment,
		resources:  len(deployment.Deployment.Resources),
	}, nil
}

// saveOwed saves the state before a call is acknowledged, when the last save
// failed: Pulumi must not take a step as safe while the state cannot record
// it. It answers 500 itself when the save fails again, and the CLI retries
// the call, which tries the save again.
func (s *Server) saveOwed(w http.ResponseWriter) bool {
	s.mu.Lock()
	owed := s.saveErr != nil
	s.mu.Unlock()
	if !owed {
		return true
	}
	if _, err := s.save(false); err != nil {
		s.error(w, http.StatusInternalServerError, fmt.Sprintf("saving the state: %v", err))
		return false
	}
	return true
}

// Close stops the backend and saves what is left. The update may have ended
// without telling the backend, killed or crashed: the state still gets
// everything the journal received. Only the first call does anything, and a
// save that fails is reported like any other.
func (s *Server) Close() {
	s.closeOnce.Do(s.close)
}

func (s *Server) close() {
	// Stopped first, so no call is acknowledged after the last save.
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := s.srv.Shutdown(ctx); err != nil {
		s.log.Warn("stopping the backend", "err", err)
		// Shutdown leaves open the connections it waited for in vain, such as
		// one stalled in its headers.
		if err := s.srv.Close(); err != nil {
			s.log.Warn("closing the backend's connections", "err", err)
		}
	}
	if err := s.flush(); err != nil {
		s.log.Error("saving the state on close", "err", err)
		s.mu.Lock()
		s.closeErr = err
		s.mu.Unlock()
	}

	s.mu.Lock()
	st := s.stats
	status := "not completed"
	if u := s.latest; u != nil {
		switch {
		case u.timedOut:
			status = "timed out"
		case u.status != apitype.StatusRunning && u.status != apitype.StatusNotStarted:
			status = string(u.status)
		}
	}
	s.mu.Unlock()
	s.log.Info("backend stopped",
		"status", status, "batches", st.batches, "entries", st.entries, "bytes", st.bytesIn,
		"applying", st.applying, "skipped", st.skipped, "events", st.events, "saves", st.saves, "saving", st.saving,
		"slowest", st.slowest, "total", time.Since(s.start))
	s.report.printf("update %s: %s in %s, applied in %s, %d left the state as it was; %s in %s, slowest %s",
		status, count(st.entries, "entry", "entries"), count(st.batches, "batch", "batches"), seconds(st.applying),
		st.skipped, count(st.saves, "save", "saves"), seconds(st.saving), seconds(st.slowest))
}

// unsaved reports a save that could not be written, the disk full or the
// folder not writable. It is not final: the state is still owed, so the next
// save tries again with everything applied by then, and until one goes
// through no call is acknowledged without a save of its own (saveOwed).
func (s *Server) unsaved(err error) error {
	s.mu.Lock()
	s.dirty = true
	s.saveErr = err
	s.mu.Unlock()
	s.log.Error("state not saved", "err", err)
	s.report.errorf("not saved, will try again: %v", err)
	return err
}

// Err is why the final save failed, once the server is closed. The state file
// then lags behind what Pulumi did, and is not the update's result.
func (s *Server) Err() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.closeErr
}

func (s *Server) fail(err error) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.failed == nil {
		s.failed = err
		s.log.Error("backend failed", "err", err)
		s.report.errorf("failed: %v", err)
	}
	return s.failed
}
