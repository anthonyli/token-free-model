package main

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func TestRefreshProvider(t *testing.T) {
	var commands strings.Builder
	g := &Gateway{stdin: &commands, last: map[string]any{"status": "ready", "sources": []any{map[string]any{"provider": "openrouter"}, map[string]any{"provider": "bad\nprepare-update"}}}}
	for _, id := range []string{"", "missing", "bad\nprepare-update", "openrouter\rrefresh"} {
		if g.RefreshProvider(id) == nil {
			t.Fatalf("accepted invalid id: %q", id)
		}
	}
	if g.RefreshProvider("openrouter") != nil || commands.String() != "refresh:openrouter\n" {
		t.Fatal("wrong refresh command")
	}
}

func TestUpdateSelection(t *testing.T) {
	dir := t.TempDir()
	u := &desktopUpdater{ctx: t.Context(), dir: dir, current: 41, auto: true, percent: -1}
	g := &Gateway{updates: u}
	if g.UpdateStatus().Available || g.InstallUpdate() == nil {
		t.Fatal("no update expected")
	}
	m := onlineFixture("zip")
	receipt, _ := json.Marshal(m)
	if err := os.WriteFile(filepath.Join(dir, "local.json"), receipt, 0600); err != nil {
		t.Fatal(err)
	}
	if u.readLocal() != nil {
		t.Fatal("missing archive offered")
	}
	if err := os.WriteFile(u.localPath(m.Build), []byte("zip"), 0600); err != nil {
		t.Fatal(err)
	}
	u.local = u.readLocal()
	u.online = &m
	if s := g.UpdateStatus(); !s.Available || s.Source != "本机" {
		t.Fatalf("prefer local: %+v", s)
	}
	g.publish(map[string]any{"busy": true})
	if !g.UpdateStatus().Busy || !errors.Is(g.InstallUpdate(), errUpdateBusy) {
		t.Fatal("must not restart during a request")
	}
	m.Build++
	if s := g.UpdateStatus(); s.Available || s.Source != "GitHub" {
		t.Fatalf("must wait for download: %+v", s)
	}
	if g.SetAutoDownload(false) != nil || !g.UpdateStatus().Available {
		t.Fatal("manual update unavailable")
	}
	if _, err := os.Stat(filepath.Join(dir, "manual")); err != nil {
		t.Fatal(err)
	}
	u.client = &http.Client{Transport: onlineTestTransport{onlineAssets + "v" + m.Version + "/" + onlineArchive(m.Version): "zip"}}
	if err := g.SetAutoDownload(true); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(2 * time.Second)
	for !g.UpdateStatus().Available && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	u.mu.Lock()
	defer u.mu.Unlock()
	if u.cached != m.SHA256 || u.failed != "" || u.percent != -1 {
		t.Fatal("archive was not verified and cached")
	}
	u.current = m.Build
	if u.readLocal() != nil {
		t.Fatal("older build offered")
	}
}

func TestUpdateSwapAndRollback(t *testing.T) {
	if runtime.GOOS != "darwin" {
		t.Skip("macOS bundle exchange")
	}
	root := t.TempDir()
	tmp, err := os.MkdirTemp(root, "stage-")
	if err != nil {
		t.Fatal(err)
	}
	app, staged := filepath.Join(root, updateBundle), filepath.Join(tmp, updateBundle)
	mkdir := func(path string) os.FileInfo {
		if err := os.Mkdir(path, 0700); err != nil {
			t.Fatal(err)
		}
		info, err := os.Stat(path)
		if err != nil {
			t.Fatal(err)
		}
		return info
	}
	old, next := mkdir(app), mkdir(staged)
	if err := swapUpdate(app, staged, old); err != nil {
		t.Fatal(err)
	}
	if err := swapUpdate(app, staged, old); err == nil {
		t.Fatal("concurrent replacement allowed")
	}
	attempts := 0
	err = reopen(app, staged, tmp, next, func(path string) error {
		attempts++
		if attempts == 1 {
			return errors.New("launch failed")
		}
		info, err := os.Stat(path)
		if err != nil || !os.SameFile(info, old) {
			t.Fatal("failed to restore previous app")
		}
		return nil
	})
	if err == nil || attempts != 2 {
		t.Fatal("expected rollback and relaunch")
	}
}

// Point at a local desktop:release output to test the actual signed artifacts
// without uploading a release, installing it, or contacting a live gateway.
func TestSignedDesktopBuild(t *testing.T) {
	dir := os.Getenv("TFM_TEST_RELEASE")
	if dir == "" {
		t.Skip("requires desktop:release output")
	}
	version := filepath.Base(dir)
	read := func(name string) string {
		b, err := os.ReadFile(filepath.Join(dir, name))
		if err != nil {
			t.Fatal(err)
		}
		return string(b)
	}
	name := onlineArchive(version)
	routes := onlineTestTransport{
		onlineReleases + "?per_page=30&page=1":              fmt.Sprintf(`[{"tag_name":"v%s","assets":[{"name":%q},{"name":%q}]}]`, version, onlineManifest, name),
		onlineAssets + "v" + version + "/" + onlineManifest: read(onlineManifest),
		onlineAssets + "v" + version + "/" + name:           read(name),
	}
	client := &http.Client{Transport: routes}
	key, err := base64.RawURLEncoding.DecodeString(strings.TrimSpace(updatePublicKey))
	if err != nil {
		t.Fatal(err)
	}
	m, err := latestOnline(t.Context(), client, key, 0)
	if err != nil || m == nil {
		t.Fatalf("signed release: %v, %v", m, err)
	}
	path, err := downloadOnline(t.Context(), client, *m, t.TempDir(), nil)
	if err != nil {
		t.Fatal(err)
	}
	dest := t.TempDir()
	if err := unpackUpdate(t.Context(), path, dest, *m); err != nil {
		t.Fatal(err)
	}
	// Check the distributed files, including the localized name used by Finder.
	checkName := func(file, key, want string) {
		t.Helper()
		plist := filepath.Join(dest, updateBundle, "Contents", file)
		got, err := exec.Command("/usr/bin/plutil", "-extract", key, "raw", "-o", "-", plist).Output()
		if err != nil || strings.TrimSpace(string(got)) != want {
			t.Fatalf("%s %s = %q, %v; want %q", file, key, got, err, want)
		}
	}
	checkName("Info.plist", "CFBundleName", displayName)
	checkName("Info.plist", "CFBundleDisplayName", "token-free-model")
	for _, locale := range []string{"en", "zh-Hans", "zh-Hant"} {
		file := filepath.Join("Resources", locale+".lproj", "InfoPlist.strings")
		checkName(file, "CFBundleDisplayName", displayName)
		checkName(file, "CFBundleName", displayName)
	}
}
