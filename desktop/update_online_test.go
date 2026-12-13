package main

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

type onlineTestTransport map[string]string

func (routes onlineTestTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	body, ok := routes[req.URL.String()]
	status := http.StatusOK
	if !ok {
		status = http.StatusNotFound
	}
	return &http.Response{
		Request: req, StatusCode: status, ContentLength: -1, Body: io.NopCloser(strings.NewReader(body)),
	}, nil
}

func onlineFixture(body string) updateManifest {
	return updateManifest{
		Product: appName, Platform: "darwin", Arch: runtime.GOARCH, Version: "1.2.3",
		Build: 42, Bytes: int64(len(body)), SHA256: fmt.Sprintf("%x", sha256.Sum256([]byte(body))),
		CDHash: strings.Repeat("a", 40),
	}
}

func TestLatestOnline(t *testing.T) {
	// Deterministic test-only key. Retain whitespace in the signed payload.
	private := ed25519.NewKeyFromSeed(make([]byte, ed25519.SeedSize))
	key := private.Public().(ed25519.PublicKey)
	sign := func(m updateManifest) string {
		raw, _ := json.MarshalIndent(m, "", " ")
		envelope, _ := json.Marshal(map[string]any{"payload": string(raw), "signature": ed25519.Sign(private, raw)})
		return string(envelope)
	}
	m := onlineFixture("test")
	list := onlineReleases + "?per_page=30&page=1"
	manifest := onlineAssets + "v1.2.3/" + onlineManifest
	assets := fmt.Sprintf(`[{"name":%q},{"name":%q}]`, onlineManifest, onlineArchive(m.Version))
	skip := fmt.Sprintf(`{"tag_name":"v1.2.2","assets":[]},
		{"tag_name":"v1.2.3","draft":true,"assets":%s},
		{"tag_name":"v1.2.3","prerelease":true,"assets":%s},
		{"tag_name":"other","assets":%s}`, assets, assets, assets)
	routes := onlineTestTransport{list: "[" + skip + "]", manifest: sign(m)}
	client := &http.Client{Transport: routes}
	check := func(current int64) (*updateManifest, error) { return latestOnline(t.Context(), client, key, current) }
	if got, err := check(1); err != nil || got != nil {
		t.Fatalf("expected no stable desktop release: %v, %v", got, err)
	}
	routes[list] = fmt.Sprintf(`[%s,{"tag_name":"v1.2.3","assets":%s}]`, skip, assets)
	if got, err := check(41); err != nil || got == nil || *got != m {
		t.Fatalf("expected valid update: %v, %v", got, err)
	}
	for _, current := range []int64{42, 43} {
		if got, err := check(current); err != nil || got != nil {
			t.Fatalf("offered update to build %d: %v, %v", current, got, err)
		}
	}
	wrongTag, wrongArch := m, m
	wrongTag.Version = "2.0.0"
	wrongArch.Arch = "invalid"
	for name, body := range map[string]string{
		"signature": strings.Replace(sign(m), `"payload":"{`, `"payload":" {`, 1),
		"tag":       sign(wrongTag),
		"arch":      sign(wrongArch),
		"oversize":  sign(m) + strings.Repeat(" ", 16<<10),
	} {
		routes[manifest] = body
		if got, err := check(1); err == nil || got != nil {
			t.Errorf("accepted invalid %s: %v", name, got)
		}
	}
	delete(routes, manifest)
	if got, err := check(1); err == nil || got != nil {
		t.Error("missing manifest was treated as a successful check")
	}
}

func TestDownloadOnline(t *testing.T) {
	body := strings.Repeat("abc", 100000)
	m := onlineFixture(body)
	dir := filepath.Join(t.TempDir(), "cache")
	path := filepath.Join(dir, "42-"+m.SHA256+".zip")
	url := onlineAssets + "v1.2.3/" + onlineArchive(m.Version)
	routes := onlineTestTransport{}
	client := &http.Client{Transport: routes}
	for _, invalid := range []string{body[:90], body + "x", strings.Repeat("x", len(body))} {
		routes[url] = invalid
		if got, err := downloadOnline(t.Context(), client, m, dir, nil); err == nil || got != "" {
			t.Fatal("accepted invalid archive")
		}
		if files, err := os.ReadDir(dir); err != nil || len(files) != 0 {
			t.Fatalf("partial files left behind: %v, %v", files, err)
		}
	}
	if err := os.WriteFile(path, bytes.Repeat([]byte("x"), len(body)), 0600); err != nil {
		t.Fatal(err)
	}
	routes[url] = body
	last := -1
	progress := func(n int) {
		if n < 0 || n <= last || n > 100 {
			t.Errorf("invalid progress: %d after %d", n, last)
		}
		if n == 100 && verifyArchive(path, m) != nil {
			t.Error("download completed before valid archive was cached")
		}
		last = n
	}
	if got, err := downloadOnline(t.Context(), client, m, dir, progress); err != nil || got != path || last != 100 {
		t.Fatalf("download: %q, %v, progress %d", got, err, last)
	}
	delete(routes, url)
	if got, err := downloadOnline(t.Context(), client, m, dir, nil); err != nil || got != path {
		t.Fatalf("cache reuse: %q, %v", got, err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	_, err := downloadOnline(ctx, &http.Client{Transport: onlineTestTransport{url: body}}, m, t.TempDir(), func(int) { cancel() })
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("expected cancellation, got %v", err)
	}
}
