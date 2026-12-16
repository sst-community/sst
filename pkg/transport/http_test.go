package transport

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptrace"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/sst/sst/v3/cmd/sst/mosaic/aws/bridge"
	"github.com/sst/sst/v3/cmd/sst/mosaic/aws/bridge/transporttest"
	"github.com/sst/sst/v3/cmd/sst/mosaic/aws/httpbus"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// The HTTP transport passes the suite every transport does: sst dev's side
// from Connect, and each other connection the way a stub makes its own.
func TestHTTPTransportSuite(t *testing.T) {
	h := NewHTTP(filepath.Join(t.TempDir(), "dev.transport.json"))
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	dev, err := h.Connect(ctx)
	require.NoError(t, err)
	settings, err := h.settings()
	require.NoError(t, err)
	first := true
	var mu sync.Mutex
	transporttest.Run(t, transporttest.Options{
		Connect: func(t *testing.T) bridge.Conn {
			mu.Lock()
			defer mu.Unlock()
			if first {
				first = false
				return dev
			}
			conn, err := httpbus.Dial(fmt.Sprintf("http://127.0.0.1:%d", settings.Port), settings.Token)
			require.NoError(t, err)
			return conn
		},
		Reconnect: func(t *testing.T, conn bridge.Conn) {
			conn.(*httpbus.Connection).Reconnect(context.Background())
		},
	})
}

func TestHTTPTransport(t *testing.T) {
	path := filepath.Join(t.TempDir(), "dev.transport.json")
	ctx := context.Background()

	t.Run("gives the stub the same address and token each run", func(t *testing.T) {
		first, err := NewHTTP(path).Stub(ctx)
		require.NoError(t, err)
		second, err := NewHTTP(path).Stub(ctx)
		require.NoError(t, err)
		assert.Equal(t, first, second)
		assert.Regexp(t, `^http://host\.docker\.internal:\d+$`, first.Environment[EnvHTTPAddress])
		assert.Len(t, first.Environment[EnvHTTPToken], 64)
		assert.Empty(t, first.Permissions)
		info, err := os.Stat(path)
		require.NoError(t, err)
		assert.Equal(t, os.FileMode(0600), info.Mode().Perm(), "only the developer reads the token")
	})

	t.Run("two processes at once make one", func(t *testing.T) {
		other := filepath.Join(t.TempDir(), "dev.transport.json")
		results := make([]map[string]string, 8)
		var wg sync.WaitGroup
		for i := range results {
			wg.Add(1)
			go func() {
				defer wg.Done()
				stub, err := NewHTTP(other).Stub(ctx)
				assert.NoError(t, err)
				results[i] = stub.Environment
			}()
		}
		wg.Wait()
		for _, result := range results[1:] {
			assert.Equal(t, results[0], result)
		}
	})

	// Each case that starts sst dev's side has a port of its own: a server is
	// closed a moment after its context is, so the next case on the same port
	// could find it still listening
	t.Run("turns down a request without the token", func(t *testing.T) {
		h := NewHTTP(filepath.Join(t.TempDir(), "dev.transport.json"))
		ctx, cancel := context.WithCancel(ctx)
		defer cancel()
		_, err := h.Connect(ctx)
		require.NoError(t, err)
		settings, err := h.settings()
		require.NoError(t, err)
		for _, token := range []string{"", "Bearer wrong"} {
			req, _ := http.NewRequest("POST", fmt.Sprintf("http://127.0.0.1:%d/publish?channel=/sst/app/stage/in", settings.Port), nil)
			if token != "" {
				req.Header.Set("Authorization", token)
			}
			resp, err := http.DefaultClient.Do(req)
			require.NoError(t, err)
			resp.Body.Close()
			assert.Equal(t, http.StatusUnauthorized, resp.StatusCode)
		}
	})

	t.Run("says when its port is taken", func(t *testing.T) {
		own := filepath.Join(t.TempDir(), "dev.transport.json")
		h := NewHTTP(own)
		ctx, cancel := context.WithCancel(ctx)
		defer cancel()
		_, err := h.Connect(ctx)
		require.NoError(t, err)
		_, err = NewHTTP(own).Connect(ctx)
		require.Error(t, err)
		assert.Contains(t, err.Error(), "in use")
	})

	t.Run("forgets them on remove", func(t *testing.T) {
		require.NoError(t, NewHTTP(path).Remove(ctx))
		_, err := os.Stat(path)
		assert.True(t, os.IsNotExist(err))
		assert.NoError(t, NewHTTP(path).Remove(ctx), "nothing to remove is no error")
	})
}

// The 10s ReadHeaderTimeout on the transport bounds reading a request's
// headers, from when a new connection is accepted or a reused one's next
// request starts to arrive. Go's client, in the stub and in sst dev, sends a
// request as soon as it connects. An idle keep-alive connection and a quiet
// subscription stream stay open past it, so they're never hung up on between
// events (#387).
func TestHTTPTransportKeepsIdleConnectionsPastTheHeaderTimeout(t *testing.T) {
	if testing.Short() {
		t.Skip("waits 15 seconds")
	}
	t.Parallel()
	h := NewHTTP(filepath.Join(t.TempDir(), "dev.transport.json"))
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	_, err := h.Connect(ctx)
	require.NoError(t, err)
	settings, err := h.settings()
	require.NoError(t, err)
	address := fmt.Sprintf("http://127.0.0.1:%d", settings.Port)

	var streams atomic.Int32
	subscriber, err := httpbus.Dial(address, settings.Token)
	require.NoError(t, err)
	events, err := subscriber.Subscribe(httptrace.WithClientTrace(ctx, &httptrace.ClientTrace{
		GotConn: func(httptrace.GotConnInfo) { streams.Add(1) },
	}), "/sst/idle")
	require.NoError(t, err)

	publisher, err := httpbus.Dial(address, settings.Token)
	require.NoError(t, err)
	require.NoError(t, publisher.Publish(ctx, "/sst/idle", "before"))
	require.Equal(t, `"before"`, nextEvent(t, events, "the first publish"))

	time.Sleep(15 * time.Second)

	var reused bool
	trace := httptrace.WithClientTrace(ctx, &httptrace.ClientTrace{
		GotConn: func(info httptrace.GotConnInfo) { reused = info.Reused },
	})
	require.NoError(t, publisher.Publish(trace, "/sst/idle", "after"), "a publish on a connection idle for 15s")
	assert.True(t, reused, "the publish reused the idle connection")
	assert.Equal(t, `"after"`, nextEvent(t, events, "a publish after 15s without events"))
	assert.Equal(t, int32(1), streams.Load(), "the subscription kept its first stream")
}

// nextEvent is the subscription's next event, failing the test if none comes
// within 5s.
func nextEvent(t *testing.T, events chan string, what string) string {
	t.Helper()
	select {
	case event := <-events:
		return event
	case <-time.After(5 * time.Second):
		t.Fatalf("the subscription got nothing within 5s of %s", what)
		return ""
	}
}
