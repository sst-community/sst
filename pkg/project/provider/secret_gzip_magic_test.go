package provider

import (
	"bytes"
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/credentials"
)

// Secrets are AES-GCM sealed behind a random nonce, so about one write in
// 65,536 starts with 1f 8b, the bytes gzip starts with. The homes that gunzip
// what they read must still hand those back as they are.

// gzipMagicNonces are nonces that start like a gzip stream: one whose header
// is wrong after the magic bytes, and one whose header is right and whose
// deflate data is not.
var gzipMagicNonces = [][]byte{
	{0x1f, 0x8b, 0x30, 0x51, 0x02, 0x9c, 0x44, 0x7a, 0x10, 0xee, 0x03, 0x5d},
	{0x1f, 0x8b, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xff, 0x03, 0x5d},
}

// sealWithNonce writes the stage's secrets as putJSON does, with the nonce
// given instead of a random one.
func sealWithNonce(t *testing.T, home Home, app, stage string, nonce []byte, secrets map[string]string) {
	t.Helper()
	gcm, err := stageCipher(home, app, stage, true)
	if err != nil {
		t.Fatal(err)
	}
	if len(nonce) != gcm.NonceSize() {
		t.Fatalf("the nonce is %d bytes, the cipher takes %d", len(nonce), gcm.NonceSize())
	}
	plain := []byte(`{"Token":"` + secrets["Token"] + `"}`)
	sealed := gcm.Seal(append([]byte{}, nonce...), nonce, plain, nil)
	if err := home.Put(context.TODO(), Key{Kind: "secret", App: app, Stage: stage}, sealed, PutOptions{}); err != nil {
		t.Fatal(err)
	}
}

func TestSecretsWhoseNonceLooksGzippedRead(t *testing.T) {
	homes := map[string]func(t *testing.T) Home{
		"cloudflare plain":      func(t *testing.T) Home { return newFakeCloudflareHome(t, &fakeR2{objects: map[string][]byte{}}, false) },
		"cloudflare compressed": func(t *testing.T) Home { return newFakeCloudflareHome(t, &fakeR2{objects: map[string][]byte{}}, true) },
		"local":                 func(t *testing.T) Home { return NewLocalHomeAt(t.TempDir()) },
	}
	for name, newHome := range homes {
		for i, nonce := range gzipMagicNonces {
			t.Run(fmt.Sprintf("%s/nonce %d % x", name, i, nonce[:3]), func(t *testing.T) {
				home := newHome(t)
				app := "gzip-magic-" + randomHex(t, 4)
				sealWithNonce(t, home, app, "dev", nonce, map[string]string{"Token": "abc"})
				secrets, err := GetSecrets(home, app, "dev")
				if err != nil {
					t.Fatalf("nonce %d (% x): reading the secrets: %v", i, nonce[:3], err)
				}
				if secrets["Token"] != "abc" {
					t.Fatalf("nonce %d: got %v", i, secrets)
				}
				// sst secret set reads, then writes; it has to work from here
				secrets["Other"] = "def"
				if err := PutSecrets(home, app, "dev", secrets); err != nil {
					t.Fatal(err)
				}
				again, err := GetSecrets(home, app, "dev")
				if err != nil || again["Token"] != "abc" || again["Other"] != "def" {
					t.Fatalf("after setting another secret: %v, %v", again, err)
				}
			})
		}
	}
}

// The AWS home hands back an object that starts with 1f 8b as it is, and
// still gunzips one it compressed.
func TestAwsHomeGetKeepsSealedBytesAndDecompressesGzip(t *testing.T) {
	compressed, err := gzipEncode(bytes.NewReader([]byte(`{"version":3}`)))
	if err != nil {
		t.Fatal(err)
	}
	compressedBytes, _ := io.ReadAll(compressed)
	sealed := append(append([]byte{}, gzipMagicNonces[0]...), 0x9a, 0x41, 0x07, 0xc3, 0x58, 0x6e)
	// what an AWS home with state.compress writes for a secrets file
	compressedSealed, err := gzipEncode(bytes.NewReader(sealed))
	if err != nil {
		t.Fatal(err)
	}
	compressedSealedBytes, _ := io.ReadAll(compressedSealed)
	objects := map[string]struct {
		body     []byte
		encoding string
		want     []byte
	}{
		"/secret/my-app/dev.json":  {sealed, "", sealed},
		"/secret/my-app/prod.json": {compressedSealedBytes, "gzip", sealed},
		"/app/my-app/dev.json":     {compressedBytes, "gzip", []byte(`{"version":3}`)},
	}
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		object, ok := objects[r.URL.Path]
		if r.Method != http.MethodGet || !ok {
			http.NotFound(w, r)
			return
		}
		if object.encoding != "" {
			w.Header().Set("Content-Encoding", object.encoding)
		}
		w.Write(object.body)
	}))
	defer server.Close()
	transport := &http.Transport{
		DialContext: func(ctx context.Context, network, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, network, server.Listener.Addr().String())
		},
		TLSClientConfig: &tls.Config{InsecureSkipVerify: true},
	}
	home := NewAwsHome(&AwsProvider{
		config: aws.Config{
			Region:       "us-east-1",
			Credentials:  credentials.NewStaticCredentialsProvider("id", "secret", ""),
			HTTPClient:   &http.Client{Transport: transport},
			BaseEndpoint: aws.String("https://s3.test"),
		},
		bootstrapCache: map[string]*AwsBootstrapData{"us-east-1": {State: "sst-state"}},
	}, false)
	for path, key := range map[string]Key{
		"/secret/my-app/dev.json":  {Kind: "secret", App: "my-app", Stage: "dev"},
		"/secret/my-app/prod.json": {Kind: "secret", App: "my-app", Stage: "prod"},
		"/app/my-app/dev.json":     {Kind: "app", App: "my-app", Stage: "dev"},
	} {
		got, err := home.Get(context.TODO(), key)
		if err != nil {
			t.Fatalf("%s: %v", path, err)
		}
		if !bytes.Equal(got, objects[path].want) {
			t.Fatalf("%s: got % x, want % x", path, got, objects[path].want)
		}
	}
}

// Objects other than secrets that start with the gzip header are gunzipped
// as before: a compressed state cut short fails in the home, with gzip's
// error, and pulling it writes nothing.
func TestTruncatedCompressedStateStillFails(t *testing.T) {
	fake := &fakeR2{objects: map[string][]byte{}}
	home := newFakeCloudflareHome(t, fake, true)
	key := Key{Kind: "app", App: "my-app", Stage: "dev"}
	if err := home.Put(context.TODO(), key, []byte(`{"version":3,"checkpoint":{}}`), PutOptions{}); err != nil {
		t.Fatal(err)
	}
	for k, v := range fake.objects {
		fake.objects[k] = v[:len(v)-6]
	}
	if _, err := home.Get(context.TODO(), key); !errors.Is(err, io.ErrUnexpectedEOF) {
		t.Fatalf("reading a truncated compressed state: %v, want %v", err, io.ErrUnexpectedEOF)
	}
	out := filepath.Join(t.TempDir(), "state.json")
	if err := PullState(home, "my-app", "dev", out); !errors.Is(err, io.ErrUnexpectedEOF) {
		t.Fatalf("pulling a truncated compressed state: %v", err)
	}
	if _, err := os.Stat(out); !os.IsNotExist(err) {
		t.Fatalf("pulling a truncated compressed state wrote %s: %v", out, err)
	}
}

// A compressed secrets file cut short is handed to the decryption, which
// refuses it.
func TestTruncatedCompressedSecretsFail(t *testing.T) {
	fake := &fakeR2{objects: map[string][]byte{}}
	home := newFakeCloudflareHome(t, fake, true)
	if err := PutSecrets(home, "my-app", "dev", map[string]string{"Token": "abc"}); err != nil {
		t.Fatal(err)
	}
	key := "secret/my-app/dev"
	fake.objects[key] = fake.objects[key][:len(fake.objects[key])-6]
	// gcm.Open's error is not exported and getJSON returns it as it is, so
	// match its text; a failure anywhere else, such as reading the
	// passphrase, must not pass.
	const openFailed = "cipher: message authentication failed"
	secrets, err := GetSecrets(home, "my-app", "dev")
	if err == nil {
		t.Fatalf("a truncated compressed secrets file read as %v", secrets)
	}
	if err.Error() != openFailed {
		t.Fatalf("reading a truncated compressed secrets file: %v, want %q", err, openFailed)
	}
}
