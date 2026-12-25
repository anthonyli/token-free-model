package main

import (
	"archive/zip"
	"bytes"
	"context"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func TestVerifyUpdateArchive(t *testing.T) {
	path := filepath.Join(t.TempDir(), "update.zip")
	m := onlineFixture("body")
	for _, body := range []string{"bod", "bodys", "copy", "body"} {
		if err := os.WriteFile(path, []byte(body), 0600); err != nil {
			t.Fatal(err)
		}
		if err := verifyArchive(path, m); (err == nil) != (body == "body") {
			t.Fatalf("verifyArchive(%s): %v", body, err)
		}
	}
	if err := os.Symlink(path, path+".link"); err != nil {
		t.Fatal(err)
	}
	if verifyArchive(path+".link", m) == nil || verifyArchive(filepath.Dir(path), m) == nil {
		t.Fatal("accepted symlink or directory as archive")
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if err := unpackUpdate(ctx, path, t.TempDir(), m); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected cancellation: %v", err)
	}
}

func TestExtractUpdate(t *testing.T) {
	const file = updateBundle + "/Contents/MacOS/" + appName
	makeZip := func(name string, mode fs.FileMode) []byte {
		t.Helper()
		var data bytes.Buffer
		w := zip.NewWriter(&data)
		header := zip.FileHeader{Name: name}
		header.SetMode(mode)
		entry, err := w.CreateHeader(&header)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := entry.Write([]byte("test")); err != nil {
			t.Fatal(err)
		}
		if err := w.Close(); err != nil {
			t.Fatal(err)
		}
		return data.Bytes()
	}
	read := func(data []byte) *zip.Reader {
		t.Helper()
		z, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
		// Exercise our own path restrictions even under GODEBUG=zipinsecurepath=0.
		if err != nil && !errors.Is(err, zip.ErrInsecurePath) {
			t.Fatal(err)
		}
		return z
	}
	dest := t.TempDir()
	data := makeZip(file, 0755)
	z := read(data)
	if err := extractUpdate(t.Context(), z, dest); err != nil {
		t.Fatal(err)
	}
	if info, err := os.Stat(filepath.Join(dest, file)); err != nil || !info.Mode().IsRegular() || runtime.GOOS != "windows" && info.Mode()&0100 == 0 {
		t.Fatal("missing executable")
	}
	if extractUpdate(t.Context(), z, dest) == nil {
		t.Fatal("overwrote existing file")
	}
	for _, tc := range []struct {
		name string
		mode fs.FileMode
	}{
		{"another.app/Contents/foo", 0644}, {updateBundle + "/../outside", 0644},
		{updateBundle + "/bad\\path", 0644}, {file, fs.ModeSymlink}, {file, fs.ModeNamedPipe},
	} {
		if extractUpdate(t.Context(), read(makeZip(tc.name, tc.mode)), t.TempDir()) == nil {
			t.Fatalf("accepted invalid entry: %+v", tc)
		}
	}
	z.File[0].UncompressedSize64 = maxUpdateBytes + 1
	if extractUpdate(t.Context(), z, t.TempDir()) == nil {
		t.Fatal("accepted oversized archive")
	}
	z.File = make([]*zip.File, maxUpdateEntries+1)
	if extractUpdate(t.Context(), z, t.TempDir()) == nil {
		t.Fatal("accepted too many entries")
	}
	path := filepath.Join(t.TempDir(), "unsigned.zip")
	if err := os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
	if unpackUpdate(t.Context(), path, t.TempDir(), onlineFixture(string(data))) == nil {
		t.Fatal("accepted unsigned application")
	}
}
