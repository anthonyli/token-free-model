package main

import (
	"os"
	"path/filepath"
	"slices"
	"testing"
)

func TestWindowsPackage(t *testing.T) {
	previous := desktopBuild
	desktopBuild = "1"
	t.Cleanup(func() { desktopBuild = previous })
	base := t.TempDir()
	t.Setenv("APPDATA", base)
	dir := filepath.Join(t.TempDir(), "TF 免安装")
	exe := filepath.Join(dir, "TF.exe")
	cwd := t.TempDir()
	fixture(t, cwd, "")
	if _, _, err := directories(exe, cwd, ""); err == nil {
		t.Fatal("fell back to cwd when the bundle was incomplete")
	}
	gateway := filepath.Join(dir, "gateway")
	fixture(t, gateway, "")
	for _, home := range []string{"", t.TempDir()} {
		code, work, err := directories(exe, cwd, home)
		if home == "" {
			home = filepath.Join(base, appName)
		}
		if err != nil || code != gateway || work != home {
			t.Fatalf("code %q work %q: %v", code, work, err)
		}
	}
	node := filepath.Join(dir, "runtime", "node.exe")
	if !slices.Equal(runtimeCandidates(gateway, "node"), []string{node}) || len(runtimeCandidates(gateway, "bun")) != 0 {
		t.Fatal("a release must use its bundled runtime")
	}
	if newUpdater(t.Context()) != nil {
		t.Fatal("macOS updater enabled on Windows")
	}
	status := new(Gateway).UpdateStatus()
	if status.OnlineCheck != "manual" || status.AutoDownload {
		t.Fatal("expected manual Windows updates")
	}
	if _, err := os.Stat(filepath.Join(base, appName)); !os.IsNotExist(err) {
		t.Fatal("directory lookup wrote to user data")
	}
}
