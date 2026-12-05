package provider

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"io"
	"log/slog"
)

func gzipEncode(r io.Reader) (io.Reader, error) {
	var buf bytes.Buffer
	gw := gzip.NewWriter(&buf)
	if _, err := io.Copy(gw, r); err != nil {
		gw.Close()
		return nil, err
	}
	if err := gw.Close(); err != nil {
		return nil, err
	}
	// A reader that can seek, so the SDK can send it again when it retries.
	return bytes.NewReader(buf.Bytes()), nil
}

func gzipDecode(r io.Reader) (io.Reader, error) {
	br := bufio.NewReader(r)
	head, err := br.Peek(2)
	if err != nil && err != io.EOF {
		return nil, err
	}
	if len(head) == 2 && head[0] == 0x1f && head[1] == 0x8b {
		return gzip.NewReader(br)
	}
	return br, nil
}

// readObject reads an object a home stored, gunzipping it if it was
// compressed. A secrets file is AES-GCM sealed behind a random nonce, so about
// one in 65,536 starts with the gzip magic bytes without being gzip; it is
// handed back as it is, for the decryption to check.
func readObject(key Key, r io.Reader) ([]byte, error) {
	if key.Kind != "secret" {
		reader, err := gzipDecode(r)
		if err != nil {
			return nil, err
		}
		return io.ReadAll(reader)
	}
	raw, err := io.ReadAll(r)
	if err != nil {
		return nil, err
	}
	reader, err := gzipDecode(bytes.NewReader(raw))
	if err == nil {
		var data []byte
		if data, err = io.ReadAll(reader); err == nil {
			return data, nil
		}
	}
	// Logged so a compressed file that is corrupt can be told apart from a
	// sealed one that only starts like gzip, when the decryption refuses it.
	slog.Info("secrets file starts like gzip but does not decompress, reading it as it is", "app", key.App, "stage", key.Stage, "err", err)
	return raw, nil
}
