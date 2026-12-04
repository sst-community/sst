package provider

import (
	"bytes"
	"io"
	"testing"
)

func TestGzipEncodeRoundTrip(t *testing.T) {
	t.Parallel()

	input := bytes.Repeat([]byte(`{"resource":"value","nested":{"enabled":true}}`), 1024)
	encoded, err := gzipEncode(bytes.NewReader(input))
	if err != nil {
		t.Fatalf("gzipEncode returned error: %v", err)
	}
	encodedBytes, err := io.ReadAll(encoded)
	if err != nil {
		t.Fatalf("reading encoded data failed: %v", err)
	}
	if len(encodedBytes) >= len(input) {
		t.Fatalf("expected gzip output to be smaller than input, got raw=%d encoded=%d", len(input), len(encodedBytes))
	}

	decoded, err := gzipDecode(bytes.NewReader(encodedBytes))
	if err != nil {
		t.Fatalf("gzipDecode returned error: %v", err)
	}
	got, err := io.ReadAll(decoded)
	if err != nil {
		t.Fatalf("reading decoded data failed: %v", err)
	}
	if !bytes.Equal(got, input) {
		t.Fatal("round-tripped payload did not match original input")
	}
}

func TestGzipEncodeProducesGzipMagic(t *testing.T) {
	t.Parallel()

	encoded, err := gzipEncode(bytes.NewReader([]byte("hello")))
	if err != nil {
		t.Fatalf("gzipEncode returned error: %v", err)
	}
	encodedBytes, err := io.ReadAll(encoded)
	if err != nil {
		t.Fatalf("reading encoded data failed: %v", err)
	}
	if len(encodedBytes) < 2 || encodedBytes[0] != 0x1f || encodedBytes[1] != 0x8b {
		t.Fatalf("expected output to start with gzip magic bytes, got % x", encodedBytes)
	}
}

func TestGzipEncodeEmpty(t *testing.T) {
	t.Parallel()

	encoded, err := gzipEncode(bytes.NewReader(nil))
	if err != nil {
		t.Fatalf("gzipEncode returned error: %v", err)
	}
	encodedBytes, err := io.ReadAll(encoded)
	if err != nil {
		t.Fatalf("reading encoded data failed: %v", err)
	}

	decoded, err := gzipDecode(bytes.NewReader(encodedBytes))
	if err != nil {
		t.Fatalf("gzipDecode returned error: %v", err)
	}
	got, err := io.ReadAll(decoded)
	if err != nil {
		t.Fatalf("reading decoded data failed: %v", err)
	}
	if len(got) != 0 {
		t.Fatalf("expected empty payload, got %d bytes", len(got))
	}
}

func TestGzipDecodePlainPassthrough(t *testing.T) {
	t.Parallel()

	plain := []byte(`{"legacy":"state","compressed":false}`)
	decoded, err := gzipDecode(bytes.NewReader(plain))
	if err != nil {
		t.Fatalf("gzipDecode returned error: %v", err)
	}
	got, err := io.ReadAll(decoded)
	if err != nil {
		t.Fatalf("reading decoded data failed: %v", err)
	}
	if !bytes.Equal(got, plain) {
		t.Fatal("plain payload did not pass through unchanged")
	}
}

func TestGzipDecodeInvalidGzipPassesThrough(t *testing.T) {
	t.Parallel()

	// Starts with the gzip magic bytes but is not a valid gzip stream, as an
	// encrypted secret's random nonce can. It is handed back unchanged.
	invalid := []byte{0x1f, 0x8b, 0x00, 0x00}
	decoded, err := gzipDecode(bytes.NewReader(invalid))
	if err != nil {
		t.Fatalf("gzipDecode returned error: %v", err)
	}
	got, _ := io.ReadAll(decoded)
	if !bytes.Equal(got, invalid) {
		t.Fatalf("got % x, want % x", got, invalid)
	}
}

// The SDKs send a body again when they retry a write, so it has to rewind.
func TestGzipEncodeCanRewind(t *testing.T) {
	t.Parallel()
	encoded, err := gzipEncode(bytes.NewReader([]byte(`{"a":1}`)))
	if err != nil {
		t.Fatal(err)
	}
	first, _ := io.ReadAll(encoded)
	seeker, ok := encoded.(io.Seeker)
	if !ok {
		t.Fatalf("gzipEncode returned a %T, which can't rewind", encoded)
	}
	if _, err := seeker.Seek(0, io.SeekStart); err != nil {
		t.Fatal(err)
	}
	second, _ := io.ReadAll(encoded)
	if !bytes.Equal(first, second) || len(first) == 0 {
		t.Fatalf("read %d bytes, then %d after rewinding", len(first), len(second))
	}
}
