package provider

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"io"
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
		data, err := io.ReadAll(br)
		if err != nil {
			return nil, err
		}
		if decoded, err := gunzip(data); err == nil {
			return bytes.NewReader(decoded), nil
		}
		// Not gzip after all: an encrypted secret whose random nonce happens
		// to start with the same two bytes. Hand it back as it is.
		return bytes.NewReader(data), nil
	}
	return br, nil
}

func gunzip(data []byte) ([]byte, error) {
	gr, err := gzip.NewReader(bytes.NewReader(data))
	if err != nil {
		return nil, err
	}
	defer gr.Close()
	return io.ReadAll(gr)
}
