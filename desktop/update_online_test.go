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
	"time"
)

type onlineTestTransport map[string]string

type limitedReleaseList struct{ onlineTestTransport }

func (r limitedReleaseList) RoundTrip(req *http.Request) (*http.Response, error) {
	if req.URL.Hostname() == "api.github.com" {
		h := make(http.Header)
		h.Set("X-RateLimit-Remaining", "0")
		return &http.Response{Request: req, StatusCode: 403, Header: h, Body: http.NoBody}, nil
	}
	return r.onlineTestTransport.RoundTrip(req)
}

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

func TestManualUpdateCheck(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	u := &desktopUpdater{ctx: ctx, current: 41, percent: -1}
	g := &Gateway{updates: u}
	if g.CheckForUpdates() == nil || g.UpdateStatus().OnlineCheck != "offline" {
		t.Fatal("offline mode must block manual checks")
	}
	u.check = make(chan struct{}, 1)
	for range 3 {
		if err := g.CheckForUpdates(); err != nil {
			t.Fatal(err)
		}
	}
	if len(u.check) != 1 || g.UpdateStatus().OnlineCheck != "checking" {
		t.Fatal("checks must coalesce")
	}
	private := ed25519.NewKeyFromSeed(make([]byte, ed25519.SeedSize))
	m := onlineFixture("test")
	payload, _ := json.Marshal(m)
	envelope, _ := json.Marshal(map[string]any{"payload": string(payload), "signature": ed25519.Sign(private, payload)})
	list := onlineReleases + "?per_page=30&page=1"
	routes := onlineTestTransport{
		list: fmt.Sprintf(`[{"tag_name":"v1.2.3","assets":[{"name":%q},{"name":%q}]}]`, onlineManifest, onlineArchive(m.Version)),
		onlineAssets + "v1.2.3/" + onlineManifest: string(envelope),
	}
	go u.watchOnline(&http.Client{Transport: routes}, private.Public().(ed25519.PublicKey))
	wait := func(want string) updateStatus {
		t.Helper()
		deadline := time.Now().Add(2 * time.Second)
		for time.Now().Before(deadline) {
			if s := g.UpdateStatus(); s.OnlineCheck == want {
				return s
			}
			time.Sleep(time.Millisecond)
		}
		t.Fatalf("expected %s, got %+v", want, g.UpdateStatus())
		return updateStatus{}
	}
	if s := wait("checked"); s.OnlineVersion != m.Version || !s.Available || s.AutoDownload {
		t.Fatalf("expected a verified update without downloading: %+v", s)
	}
	delete(routes, list)
	_ = g.CheckForUpdates()
	if s := wait("failed"); !s.Available || s.OnlineVersion != m.Version {
		t.Fatal("a failed refresh must preserve the verified update")
	}
	routes[list] = "[]"
	_ = g.CheckForUpdates()
	if s := wait("checked"); s.Available || s.OnlineVersion != "" {
		t.Fatal("no compatible release expected")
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
	client.Transport = limitedReleaseList{routes}
	routes[onlineLatest+onlineManifest] = sign(m)
	if got, err := check(41); err != nil || got == nil || *got != m {
		t.Fatalf("stable download after API rate limit: %v %v", got, err)
	}
	if got, err := check(42); err != nil || got != nil {
		t.Fatal("fallback must not offer the current build")
	}
	for _, invalid := range []string{sign(wrongArch), strings.Replace(sign(m), "1.2.3", "1.2.4", 1)} {
		routes[onlineLatest+onlineManifest] = invalid
		if got, err := check(1); err == nil || got != nil {
			t.Fatal("accepted invalid fallback manifest")
		}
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
