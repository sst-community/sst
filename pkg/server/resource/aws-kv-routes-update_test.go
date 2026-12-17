package resource

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"testing"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/credentials"
	"github.com/aws/aws-sdk-go-v2/service/cloudfrontkeyvaluestore"
	"github.com/stretchr/testify/require"
)

const testStore = "arn:aws:cloudfront::test:key-value-store/routes"

// fakeKvStore answers the CloudFront KeyValueStore calls the routes and keys
// resources make (DescribeKeyValueStore, GetKey, ListKeys, UpdateKeys) from
// an in-memory map
type fakeKvStore struct {
	keys map[string]string
	etag int
	// fail answers every call for these store ARNs except ListKeys with an
	// AWS error type and status, like a store that is missing or deleted.
	// listFail does the same for ListKeys; a store with no entry there lists
	// its keys as usual.
	fail     map[string]fakeErr
	listFail map[string]fakeErr
	// strict makes UpdateKeys check If-Match against the current ETag, as AWS
	// does, and answer a stale one with "Pre-Condition failed"
	strict bool
	// before runs before each call is answered, with the call's name, outside
	// the fake's lock, as a slow network or another writer would
	before func(call string)
	// calls counts the calls answered, by name
	calls map[string]int
	mu    sync.Mutex
}

type fakeErr struct {
	status int
	kind   string
}

func (f *fakeKvStore) RoundTrip(req *http.Request) (*http.Response, error) {
	reply := func(status int, header http.Header, body string) (*http.Response, error) {
		if header == nil {
			header = http.Header{}
		}
		header.Set("Content-Type", "application/json")
		return &http.Response{
			StatusCode: status,
			Header:     header,
			Body:       io.NopCloser(strings.NewReader(body)),
			Request:    req,
		}, nil
	}
	path := req.URL.EscapedPath()
	// every KeyValueStore call has the store ARN as its first path segment,
	// escaped by the SDK (":" as %3A, "/" as %2F)
	segment, rest, _ := strings.Cut(strings.TrimPrefix(path, "/key-value-stores/"), "/")
	// ListKeys is GET /key-value-stores/<arn>/keys; GetKey is
	// GET /key-value-stores/<arn>/keys/<key>, even for a key named "keys"
	listKeys := req.Method == http.MethodGet && rest == "keys"
	call := "UpdateKeys"
	switch {
	case listKeys:
		call = "ListKeys"
	case req.Method == http.MethodGet && strings.Contains(path, "/keys/"):
		call = "GetKey"
	case req.Method == http.MethodGet:
		call = "DescribeKeyValueStore"
	}
	if f.before != nil {
		f.before(call)
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.calls == nil {
		f.calls = map[string]int{}
	}
	f.calls[call]++
	etag := http.Header{"Etag": []string{fmt.Sprint(f.etag)}}
	if arn, err := url.PathUnescape(segment); err == nil {
		fail := f.fail
		if listKeys {
			fail = f.listFail
		}
		if e, ok := fail[arn]; ok {
			h := http.Header{"X-Amzn-Errortype": []string{e.kind}}
			return reply(e.status, h, `{"Message":"failed"}`)
		}
	}
	switch {
	case listKeys:
		// ListKeys, one page
		items := []map[string]string{}
		for k, v := range f.keys {
			items = append(items, map[string]string{"Key": k, "Value": v})
		}
		body, _ := json.Marshal(map[string]any{"Items": items})
		return reply(http.StatusOK, nil, string(body))
	case req.Method == http.MethodGet && strings.Contains(path, "/keys/"):
		key, _ := url.PathUnescape(path[strings.LastIndex(path, "/")+1:])
		value, ok := f.keys[key]
		if !ok {
			h := http.Header{"X-Amzn-Errortype": []string{"ResourceNotFoundException"}}
			return reply(http.StatusNotFound, h, `{"message":"not found"}`)
		}
		body, _ := json.Marshal(map[string]any{"Key": key, "Value": value, "ItemCount": len(f.keys), "TotalSizeInBytes": 0})
		return reply(http.StatusOK, etag, string(body))
	case req.Method == http.MethodGet:
		return reply(http.StatusOK, etag, `{"ItemCount":0,"TotalSizeInBytes":0}`)
	case req.Method == http.MethodPost && strings.HasSuffix(path, "/keys"):
		if f.strict && req.Header.Get("If-Match") != fmt.Sprint(f.etag) {
			h := http.Header{"X-Amzn-Errortype": []string{"ValidationException"}}
			return reply(http.StatusBadRequest, h, `{"Message":"Pre-Condition failed"}`)
		}
		var in struct {
			Puts    []struct{ Key, Value string }
			Deletes []struct{ Key string }
		}
		body, _ := io.ReadAll(req.Body)
		if err := json.Unmarshal(body, &in); err != nil {
			return nil, err
		}
		for _, d := range in.Deletes {
			delete(f.keys, d.Key)
		}
		for _, p := range in.Puts {
			f.keys[p.Key] = p.Value
		}
		f.etag++
		// the new ETag comes in the ETag header, as from AWS
		h := http.Header{"Etag": []string{fmt.Sprint(f.etag)}}
		return reply(http.StatusOK, h, fmt.Sprintf(`{"ItemCount":%d,"TotalSizeInBytes":0}`, len(f.keys)))
	}
	return nil, fmt.Errorf("unexpected request %s %s", req.Method, path)
}

// routes reads the route list stored at key, joining chunks like getRoutes.
// nil means the key is not there.
func (f *fakeKvStore) routes(t *testing.T, key string) []string {
	value, ok := f.keys[key]
	if !ok {
		return nil
	}
	var meta map[string]int
	if json.Unmarshal([]byte(value), &meta) == nil && meta["parts"] > 0 {
		value = ""
		for i := 0; i < meta["parts"]; i++ {
			value += f.keys[fmt.Sprintf("%s:%d", key, i)]
		}
	}
	routes := []string{}
	require.NoError(t, json.Unmarshal([]byte(value), &routes))
	return routes
}

func newFakeKvRoutes(t *testing.T, existing []string) (*KvRoutesUpdate, *fakeKvStore) {
	f := &fakeKvStore{keys: map[string]string{}}
	r := &KvRoutesUpdate{NewAwsResource(context.Background(), func() (aws.Config, error) {
		return aws.Config{
			Region:           "us-east-1",
			Credentials:      credentials.NewStaticCredentialsProvider("AKID", "SECRET", ""),
			HTTPClient:       &http.Client{Transport: f},
			RetryMaxAttempts: 1,
		}, nil
	})}
	if existing != nil {
		// store the starting list the way setRoutes does, chunks included
		client := mustKvClient(t, r)
		require.NoError(t, r.setRoutes(client, testStore, "0", "ns:routes", existing, 1))
	}
	return r, f
}

func mustKvClient(t *testing.T, r *KvRoutesUpdate) *cloudfrontkeyvaluestore.Client {
	cfg, err := r.config()
	require.NoError(t, err)
	return cloudfrontkeyvaluestore.NewFromConfig(cfg)
}

func manyRoutes(n int) []string {
	routes := make([]string, n)
	for i := range routes {
		routes[i] = fmt.Sprintf("/route-%03d-padding-to-make-the-list-long", i)
	}
	return routes
}

// TestKvRoutesCreate pins which entry lists Create leaves in the store
func TestKvRoutesCreate(t *testing.T) {
	long := manyRoutes(60)
	cases := []struct {
		name     string
		existing []string // nil: the key does not exist yet
		entry    string
		want     []string
	}{
		{"missing key", nil, "/a", []string{"/a"}},
		{"empty list", []string{}, "/a", []string{"/a"}},
		{"new entry goes last", []string{"/b", "/a"}, "/c", []string{"/b", "/a", "/c"}},
		{"exact match is not added again", []string{"/b", "/a"}, "/a", []string{"/b", "/a"}},
		{"duplicates are kept as they are", []string{"/a", "/a"}, "/a", []string{"/a", "/a"}},
		{"prefix is not a match", []string{"/api"}, "/api/v2", []string{"/api", "/api/v2"}},
		{"longer entry is not a match", []string{"/api/v2"}, "/api", []string{"/api/v2", "/api"}},
		{"case matters", []string{"/API"}, "/api", []string{"/API", "/api"}},
		{"trailing space matters", []string{"/a "}, "/a", []string{"/a ", "/a"}},
		{"empty entry is added", []string{"/a"}, "", []string{"/a", ""}},
		{"empty entry matches empty entry", []string{""}, "", []string{""}},
		{"chunked list, existing entry", long, long[30], long},
		{"chunked list, new entry", long, "/new", append(append([]string{}, long...), "/new")},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			r, f := newFakeKvRoutes(t, tc.existing)
			var out CreateResult[KvRoutesUpdateOutputs]
			require.NoError(t, r.Create(&KvRoutesUpdateInputs{Store: testStore, Namespace: "ns", Key: "routes", Entry: tc.entry}, &out))
			require.Equal(t, tc.want, f.routes(t, "ns:routes"))
			require.Equal(t, testStore+":ns:routes", out.ID)
		})
	}
}

// TestKvRoutesUpdate pins the entry lists Update leaves when only the entry
// changes: the old entry is dropped everywhere, the new one goes last unless
// it is already there
func TestKvRoutesUpdate(t *testing.T) {
	long := manyRoutes(60)
	cases := []struct {
		name     string
		existing []string
		old, new string
		want     []string
	}{
		{"replace", []string{"/a", "/b"}, "/a", "/c", []string{"/b", "/c"}},
		{"same entry moves last", []string{"/a", "/b"}, "/a", "/a", []string{"/b", "/a"}},
		{"new entry already there", []string{"/a", "/b"}, "/a", "/b", []string{"/b"}},
		{"old duplicates all go", []string{"/a", "/b", "/a"}, "/a", "/c", []string{"/b", "/c"}},
		{"new duplicates are kept", []string{"/b", "/a", "/b"}, "/a", "/b", []string{"/b", "/b"}},
		{"old entry not there", []string{"/b"}, "/a", "/c", []string{"/b", "/c"}},
		{"only entry replaced", []string{"/a"}, "/a", "/c", []string{"/c"}},
		{"missing key", nil, "/a", "/c", []string{"/c"}},
		{"prefix is not a match", []string{"/api/v2"}, "/x", "/api", []string{"/api/v2", "/api"}},
		{"case matters", []string{"/API"}, "/x", "/api", []string{"/API", "/api"}},
		{"chunked list", long, long[0], long[1], long[1:]},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			r, f := newFakeKvRoutes(t, tc.existing)
			olds := KvRoutesUpdateOutputs{Store: testStore, Namespace: "ns", Key: "routes", Entry: tc.old}
			news := KvRoutesUpdateInputs{Store: testStore, Namespace: "ns", Key: "routes", Entry: tc.new}
			var out UpdateResult[KvRoutesUpdateOutputs]
			require.NoError(t, r.Update(&UpdateInput[KvRoutesUpdateInputs, KvRoutesUpdateOutputs]{ID: testStore + ":ns:routes", News: news, Olds: olds}, &out))
			require.Equal(t, tc.want, f.routes(t, "ns:routes"))
			require.Equal(t, tc.new, out.Outs.Entry)
		})
	}
}

// TestKvRoutesDelete pins Delete: every copy of the entry goes, and the key
// itself goes with the last entry
func TestKvRoutesDelete(t *testing.T) {
	cases := []struct {
		name     string
		existing []string
		entry    string
		want     []string // nil: the key is gone
	}{
		{"remove one", []string{"/a", "/b"}, "/a", []string{"/b"}},
		{"remove duplicates", []string{"/a", "/b", "/a"}, "/a", []string{"/b"}},
		{"not there", []string{"/b"}, "/a", []string{"/b"}},
		{"prefix is not a match", []string{"/api/v2"}, "/api", []string{"/api/v2"}},
		{"last entry removes the key", []string{"/a"}, "/a", nil},
		{"last duplicates remove the key", []string{"/a", "/a"}, "/a", nil},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			r, f := newFakeKvRoutes(t, tc.existing)
			var out int
			require.NoError(t, r.Delete(&DeleteInput[KvRoutesUpdateOutputs]{ID: testStore + ":ns:routes", Outs: KvRoutesUpdateOutputs{Store: testStore, Namespace: "ns", Key: "routes", Entry: tc.entry}}, &out))
			require.Equal(t, tc.want, f.routes(t, "ns:routes"))
		})
	}
}

const goneStore = "arn:aws:cloudfront::test:key-value-store/gone"

// TestKvRoutesDeleteStoreGone pins Delete when the store itself is gone, as
// when the stage that owns a shared Router was removed first. A missing store
// answers ResourceNotFoundException. A store deleted recently answers
// ConflictException to DescribeKeyValueStore for a while, and
// ResourceNotFoundException to ListKeys, so Delete asks ListKeys for that one.
// Any other error, or a store that ListKeys still finds, still fails.
func TestKvRoutesDeleteStoreGone(t *testing.T) {
	notFound := fakeErr{http.StatusNotFound, "ResourceNotFoundException"}
	conflict := fakeErr{http.StatusConflict, "ConflictException"}
	denied := fakeErr{http.StatusForbidden, "AccessDeniedException"}
	cases := []struct {
		name     string
		fail     fakeErr
		listFail *fakeErr // nil: ListKeys finds the store
		wantErr  string
	}{
		{"missing store", notFound, &notFound, ""},
		{"deleted store", conflict, &notFound, ""},
		{"conflict on a store that is still there", conflict, nil, "ConflictException"},
		{"conflict and ListKeys fails", conflict, &denied, "ConflictException"},
		{"other error", denied, nil, "AccessDeniedException"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			r, f := newFakeKvRoutes(t, []string{"/a"})
			f.fail = map[string]fakeErr{goneStore: tc.fail}
			if tc.listFail != nil {
				f.listFail = map[string]fakeErr{goneStore: *tc.listFail}
			}
			var out int
			err := r.Delete(&DeleteInput[KvRoutesUpdateOutputs]{ID: goneStore + ":ns:routes", Outs: KvRoutesUpdateOutputs{Store: goneStore, Namespace: "ns", Key: "routes", Entry: "/a"}}, &out)
			if tc.wantErr == "" {
				require.NoError(t, err)
			} else {
				require.ErrorContains(t, err, tc.wantErr)
			}
			// the other store is never touched
			require.Equal(t, []string{"/a"}, f.routes(t, "ns:routes"))
		})
	}
}

// TestKvRoutesUpdateFromGoneStore pins Update when the route moves to a new
// store and the old store is gone: the entry lands in the new store.
func TestKvRoutesUpdateFromGoneStore(t *testing.T) {
	r, f := newFakeKvRoutes(t, nil)
	f.fail = map[string]fakeErr{goneStore: {http.StatusConflict, "ConflictException"}}
	f.listFail = map[string]fakeErr{goneStore: {http.StatusNotFound, "ResourceNotFoundException"}}
	olds := KvRoutesUpdateOutputs{Store: goneStore, Namespace: "ns", Key: "routes", Entry: "/a"}
	news := KvRoutesUpdateInputs{Store: testStore, Namespace: "ns", Key: "routes", Entry: "/a"}
	var out UpdateResult[KvRoutesUpdateOutputs]
	require.NoError(t, r.Update(&UpdateInput[KvRoutesUpdateInputs, KvRoutesUpdateOutputs]{ID: goneStore + ":ns:routes", News: news, Olds: olds}, &out))
	require.Equal(t, []string{"/a"}, f.routes(t, "ns:routes"))
	require.Equal(t, testStore, out.Outs.Store)
}
