package journal

import (
	"bytes"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/pulumi/pulumi/sdk/v3/go/common/apitype"
	"github.com/pulumi/pulumi/sdk/v3/go/common/resource"
)

func bucketIDs(t *testing.T, path string) []resource.ID {
	t.Helper()
	var ids []resource.ID
	for _, r := range readLatest(t, path).Latest.Resources {
		if r.Type == bucket(0).Type {
			ids = append(ids, r.ID)
		}
	}
	return ids
}

// send is a journal call that waits at most 5 seconds for its answer, and
// can be made outside the test's goroutine.
func send(s *Server, path, lease string, body any) (int, error) {
	data, err := json.Marshal(body)
	if err != nil {
		return 0, err
	}
	req, err := http.NewRequest("PATCH", s.URL()+path, bytes.NewReader(data))
	if err != nil {
		return 0, err
	}
	req.Header.Set("Authorization", lease)
	req.Header.Set("Content-Type", "application/json")
	resp, err := (&http.Client{Timeout: 5 * time.Second}).Do(req)
	if err != nil {
		return 0, err
	}
	return resp.StatusCode, resp.Body.Close()
}

// readOnly makes the state's folder read-only for the duration of a call, as
// a full disk or a lost permission would.
func readOnly(t *testing.T, statePath string, call func()) {
	t.Helper()
	dir := filepath.Dir(statePath)
	if err := os.Chmod(dir, 0o555); err != nil {
		t.Fatal(err)
	}
	defer func() {
		if err := os.Chmod(dir, 0o755); err != nil {
			t.Error(err)
		}
	}()
	call()
}

// A save that cannot be written is tried again: the entries Pulumi was told
// are safe reach the file once it can be written, and a completion that
// failed on it can be retried.
func TestAFailedSaveIsTriedAgain(t *testing.T) {
	s, statePath := startOn(t)
	path, lease := begin(t, s, "update")
	code, body := call(t, s, "PATCH", path+"/journalentries", lease, creation(bucket(0)), false)
	expect(t, "the first bucket", code, http.StatusNoContent, body)
	if err := s.Save(); err != nil {
		t.Fatal(err)
	}

	second := bucket(1)
	more := apitype.JournalEntries{Entries: []apitype.JournalEntry{
		{Version: 2, Kind: apitype.JournalEntryKindBegin, SequenceID: 4, OperationID: 2,
			Operation: &apitype.OperationV2{Resource: second, Type: apitype.OperationTypeCreating}},
		{Version: 2, Kind: apitype.JournalEntryKindSuccess, SequenceID: 5, OperationID: 2, State: &second},
	}}
	code, body = call(t, s, "PATCH", path+"/journalentries", lease, more, false)
	expect(t, "the second bucket", code, http.StatusNoContent, body)

	readOnly(t, statePath, func() {
		if err := s.Save(); err == nil {
			t.Fatal("a save into a read-only folder succeeded")
		}
		code, body = call(t, s, "POST", path+"/complete", lease, map[string]any{"status": "succeeded"}, false)
		expect(t, "completing while the state cannot be written", code, http.StatusInternalServerError, body)
	})
	if got := bucketIDs(t, statePath); len(got) != 1 {
		t.Fatalf("buckets in the file before the retry: %v, want the first only", got)
	}

	// The CLI retries the completion.
	code, body = call(t, s, "POST", path+"/complete", lease, map[string]any{"status": "succeeded"}, false)
	expect(t, "completing again", code, http.StatusNoContent, body)
	if got := bucketIDs(t, statePath); !slices.Equal(got, []resource.ID{bucket(0).ID, bucket(1).ID}) {
		t.Errorf("buckets in the file: %v, want both", got)
	}
	s.Close()
	if err := s.Err(); err != nil {
		t.Errorf("Err after a save that went through: %v", err)
	}
}

// A final save that cannot be written is reported, so SST does not take the
// file for the update's result.
func TestAFailedFinalSaveIsReported(t *testing.T) {
	s, statePath := startOn(t)
	path, lease := begin(t, s, "update")
	code, body := call(t, s, "PATCH", path+"/journalentries", lease, creation(bucket(0)), false)
	expect(t, "a bucket", code, http.StatusNoContent, body)
	readOnly(t, statePath, s.Close)
	if s.Err() == nil {
		t.Error("Err is nil after a final save that could not be written")
	}
}

// After the last save the file is SST's: a remove that didn't finish writes
// the marker of a stage on SST 5's components into it before the final push.
// A push that saves first, as a partial one does, leaves it as it is.
func TestASaveAfterCloseLeavesTheFile(t *testing.T) {
	s, statePath := startOn(t)
	path, lease := begin(t, s, "destroy")
	code, body := call(t, s, "PATCH", path+"/journalentries", lease, creation(bucket(0)), false)
	expect(t, "a bucket", code, http.StatusNoContent, body)
	s.Close()
	if err := s.Err(); err != nil {
		t.Fatal(err)
	}
	marked := []byte(`{"version":3,"checkpoint":{"stack":"organization/bench/dev","latest":{"marked":true}}}` + "\n")
	if err := os.WriteFile(statePath, marked, 0644); err != nil {
		t.Fatal(err)
	}
	if err := s.Save(); err != nil {
		t.Fatal(err)
	}
	got, err := os.ReadFile(statePath)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, marked) {
		t.Errorf("a save after Close rewrote the file:\n%s", got)
	}
}

// An entry that makes Pulumi's replayer panic stops the update with an error,
// and leaves the backend answering, instead of holding its lock forever.
func TestAPanickingEntryStopsTheUpdate(t *testing.T) {
	s, _ := startOn(t)
	path, lease := begin(t, s, "update")
	unknown := int64(99)
	bad := apitype.JournalEntries{Entries: []apitype.JournalEntry{
		// DeleteNew names an operation the replayer never saw.
		{Version: 2, Kind: apitype.JournalEntryKindSuccess, SequenceID: 1, OperationID: 1, DeleteNew: &unknown},
	}}
	code, err := send(s, path+"/journalentries", lease, bad)
	if err != nil {
		t.Fatalf("the request got no answer: %v", err)
	}
	if code != http.StatusInternalServerError {
		t.Errorf("a panicking entry got %d, want 500", code)
	}

	done := make(chan error, 1)
	go func() { done <- s.Save() }()
	select {
	case err := <-done:
		if err != nil {
			t.Errorf("Save after the panic: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("Save is still waiting: the lock was left held")
	}
	code, body := call(t, s, "GET", stackPath, user(s), nil, false)
	expect(t, "the stack after the panic", code, http.StatusOK, body)
}

// After a save that failed, a batch is acknowledged only once a save holds
// it: Pulumi stops, instead of going on with steps the state cannot record.
func TestEntriesWaitForAFailedSave(t *testing.T) {
	s, statePath := startOn(t)
	path, lease := begin(t, s, "update")
	second := bucket(1)
	more := apitype.JournalEntries{Entries: []apitype.JournalEntry{
		{Version: 2, Kind: apitype.JournalEntryKindBegin, SequenceID: 4, OperationID: 2,
			Operation: &apitype.OperationV2{Resource: second, Type: apitype.OperationTypeCreating}},
		{Version: 2, Kind: apitype.JournalEntryKindSuccess, SequenceID: 5, OperationID: 2, State: &second},
	}}
	readOnly(t, statePath, func() {
		code, body := call(t, s, "PATCH", path+"/journalentries", lease, creation(bucket(0)), false)
		expect(t, "the first bucket", code, http.StatusNoContent, body)
		if err := s.Save(); err == nil {
			t.Fatal("a save into a read-only folder succeeded")
		}
		code, body = call(t, s, "PATCH", path+"/journalentries", lease, more, false)
		expect(t, "a batch while the state cannot be written", code, http.StatusInternalServerError, body)
	})

	// The CLI sends the batch again.
	code, body := call(t, s, "PATCH", path+"/journalentries", lease, more, false)
	expect(t, "the batch sent again", code, http.StatusNoContent, body)
	if got := bucketIDs(t, statePath); !slices.Equal(got, []resource.ID{bucket(0).ID, bucket(1).ID}) {
		t.Errorf("buckets in the file: %v, want both", got)
	}
}

// An entry the replayer refuses stops the update, and the steps acknowledged
// before it are still saved.
func TestABrokenJournalKeepsWhatItAcknowledged(t *testing.T) {
	s, statePath := startOn(t)
	path, lease := begin(t, s, "update")
	code, body := call(t, s, "PATCH", path+"/journalentries", lease, creation(bucket(0)), false)
	expect(t, "an acknowledged bucket", code, http.StatusNoContent, body)
	bad := apitype.JournalEntries{Entries: []apitype.JournalEntry{
		{Version: 9, Kind: apitype.JournalEntryKindBegin, SequenceID: 10, OperationID: 5},
	}}
	code, body = call(t, s, "PATCH", path+"/journalentries", lease, bad, false)
	expect(t, "an entry the replayer refuses", code, http.StatusInternalServerError, body)
	code, body = call(t, s, "PATCH", path+"/journalentries", lease, creation(bucket(1)), false)
	expect(t, "a batch after the journal broke", code, http.StatusInternalServerError, body)

	completionFails(t, s, path, lease, "failed", "applying a journal entry")
	if got := bucketIDs(t, statePath); !slices.Equal(got, []resource.ID{bucket(0).ID}) {
		t.Errorf("buckets in the file: %v, want the acknowledged one", got)
	}
	s.Close()
	if err := s.Err(); err != nil {
		t.Errorf("Err after a final save that went through: %v", err)
	}
}

// completionFails checks that the update at path cannot complete with the
// given status once its journal failed: every call gets a 500 with the
// journal's error, the CLI's retries included, and the update stays in
// progress.
func completionFails(t *testing.T, s *Server, path, lease, status, why string) {
	t.Helper()
	for _, attempt := range []string{"completing the update whose journal failed", "completing it again, as the CLI retries"} {
		code, body := call(t, s, "POST", path+"/complete", lease, map[string]any{"status": status}, false)
		if code != http.StatusInternalServerError || !strings.Contains(string(body), why) {
			t.Errorf("%s: %d %s, want a 500 saying %q", attempt, code, body, why)
		}
	}
	code, body := call(t, s, "GET", stackPath, user(s), nil, false)
	expect(t, "the stack", code, http.StatusOK, body)
	var stack apitype.Stack
	decodeInto(t, body, &stack)
	if stack.CurrentOperation == nil {
		t.Error("the update whose journal failed counts as completed")
	}
}

// integrityError starts the error of a state that fails the integrity check.
const integrityError = "failed to verify snapshot: snapshot integrity error: "

// orphan is a bucket that depends on one the state does not have.
func orphan() apitype.ResourceV3 {
	b := bucket(0)
	b.Dependencies = append(b.Dependencies, bucket(9).URN)
	return b
}

// A state that fails Pulumi's integrity check is written with the error
// recorded in it, as Pulumi writes one, and then stops the update: the save
// reports the error, and the journal takes no more entries.
func TestAStateThatFailsTheIntegrityCheckStopsTheUpdate(t *testing.T) {
	s, statePath := startOn(t)
	path, lease := begin(t, s, "update")
	code, body := call(t, s, "PATCH", path+"/journalentries", lease, creation(orphan()), false)
	expect(t, "a bucket with a missing dependency", code, http.StatusNoContent, body)

	// Named as SST's check of Pulumi's output names it (pkg/project/run.go),
	// to tell the user the state is corrupted.
	err := s.Save()
	if err == nil || !strings.HasPrefix(err.Error(), integrityError) || !strings.Contains(err.Error(), "refers to missing dependency") {
		t.Fatalf("saving a state with a missing dependency: %v", err)
	}
	if got := bucketIDs(t, statePath); !slices.Equal(got, []resource.ID{orphan().ID}) {
		t.Errorf("buckets in the file: %v, want the one with the missing dependency", got)
	}
	record := readLatest(t, statePath).Latest.Metadata.IntegrityErrorMetadata
	if record == nil || !strings.Contains(record.Error, "refers to missing dependency") ||
		record.Version != strconv.Itoa(apitype.DeploymentSchemaVersionCurrent) || record.Command != strings.Join(os.Args, " ") {
		t.Errorf("the integrity error recorded in the state: %+v", record)
	}

	second := bucket(1)
	more := apitype.JournalEntries{Entries: []apitype.JournalEntry{
		{Version: 2, Kind: apitype.JournalEntryKindBegin, SequenceID: 4, OperationID: 2,
			Operation: &apitype.OperationV2{Resource: second, Type: apitype.OperationTypeCreating}},
	}}
	code, body = call(t, s, "PATCH", path+"/journalentries", lease, more, false)
	expect(t, "a batch after the check failed", code, http.StatusInternalServerError, body)
	completionFails(t, s, path, lease, "failed", "refers to missing dependency")
}

// When the completion is what saves such a state, the completion fails, and
// so does every retry of it: the update fails there, as it does without the
// journal. The state is written with the error recorded, and it is the
// update's result, so Err stays nil and SST pushes it.
func TestACompletionThatSavesAStateThatFailsTheIntegrityCheckFails(t *testing.T) {
	s, statePath := startOn(t)
	path, lease := begin(t, s, "update")
	code, body := call(t, s, "PATCH", path+"/journalentries", lease, creation(orphan()), false)
	expect(t, "a bucket with a missing dependency", code, http.StatusNoContent, body)
	completionFails(t, s, path, lease, "succeeded", integrityError+"resource")
	if record := readLatest(t, statePath).Latest.Metadata.IntegrityErrorMetadata; record == nil {
		t.Error("the state does not record the integrity error")
	}
	s.Close()
	if err := s.Err(); err != nil {
		t.Errorf("Err after a final save that went through: %v", err)
	}
}

// The record of an integrity error the state the update started from carries
// is cleared by a save that passes the check, as Pulumi clears it.
func TestASaveThatPassesTheIntegrityCheckClearsAnOldError(t *testing.T) {
	s, statePath := startWith(t, apitype.DeploymentV3{
		Resources: []apitype.ResourceV3{{URN: stackURN, Type: "pulumi:pulumi:Stack"}},
		Metadata: apitype.SnapshotMetadataV1{IntegrityErrorMetadata: &apitype.SnapshotIntegrityErrorMetadataV1{
			Version: "3", Command: "pulumi up", Error: "an error of an earlier update",
		}},
	})
	path, lease := begin(t, s, "update")
	code, body := call(t, s, "PATCH", path+"/journalentries", lease, creation(bucket(0)), false)
	expect(t, "a bucket", code, http.StatusNoContent, body)
	if err := s.Save(); err != nil {
		t.Fatal(err)
	}
	if record := readLatest(t, statePath).Latest.Metadata.IntegrityErrorMetadata; record != nil {
		t.Errorf("the state still records an integrity error: %+v", record)
	}
}

// A connection that never finishes its headers does not outlive the backend:
// Close closes it.
func TestAStalledConnectionIsClosed(t *testing.T) {
	s, _ := startOn(t)
	conn, err := net.Dial("tcp", s.ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.Close() }()
	if _, err := conn.Write([]byte("POST /api/user HTTP/1.1\r\nHost: backend\r\n")); err != nil {
		t.Fatal(err)
	}
	// Read by the server, the connection is active: Shutdown waits for it.
	time.Sleep(200 * time.Millisecond)
	s.Close()

	if err := conn.SetReadDeadline(time.Now().Add(time.Second)); err != nil {
		t.Fatal(err)
	}
	if _, err := conn.Read(make([]byte, 1)); errors.Is(err, os.ErrDeadlineExceeded) {
		t.Error("the connection is still open after Close")
	}
}

// A batch that makes the replayer rebuild the state waits for a save that is
// encoding, since the rebuild rewrites in place what the save's deployment
// shares with the replayer. Any other batch goes through meanwhile.
func TestARebuildWaitsForTheSave(t *testing.T) {
	s, _ := startOn(t)
	path, lease := begin(t, s, "refresh")
	s.saveMu.Lock() // a save, encoding
	code, body := call(t, s, "PATCH", path+"/journalentries", lease, creation(bucket(0)), false)
	expect(t, "a batch during the save", code, http.StatusNoContent, body)

	rebuilt := apitype.JournalEntries{Entries: []apitype.JournalEntry{
		{Version: 2, Kind: apitype.JournalEntryKindRebuiltBaseState, SequenceID: 50},
	}}
	done := make(chan int, 1)
	go func() {
		code, err := send(s, path+"/journalentries", lease, rebuilt)
		if err != nil {
			code = 0
		}
		done <- code
	}()
	select {
	case code := <-done:
		s.saveMu.Unlock()
		t.Fatalf("the rebuild was applied during the save, with %d", code)
	case <-time.After(200 * time.Millisecond):
	}
	s.saveMu.Unlock()
	if code := <-done; code != http.StatusNoContent {
		t.Errorf("the rebuild after the save got %d, want 204", code)
	}
}
