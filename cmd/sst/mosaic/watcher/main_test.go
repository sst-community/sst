package watcher

import (
	"os"
	"testing"
	"time"
)

// The tests that start the watcher wait for its changes, so they shorten the
// window it waits for the project to stop changing. A test that counts the
// publishes of one change uses sst dev's window (useDevQuiet). limiter_test.go
// tests the window itself, on a clock of its own.
func TestMain(m *testing.M) {
	quiet = 50 * time.Millisecond
	os.Exit(m.Run())
}
