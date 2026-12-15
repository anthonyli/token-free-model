package main

import (
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestModelChecksSnapshot(t *testing.T) {
	work := isolatedSettings(t, "")
	g := &Gateway{}
	empty := func() {
		t.Helper()
		if raw, err := g.ModelChecks(); err != nil || raw != `{"version":1,"checks":[]}` {
			t.Fatalf("missing report: %q %v", raw, err)
		}
	}
	empty()
	current := filepath.Join(work, ".tfm")
	if _, err := os.Lstat(current); !errors.Is(err, fs.ErrNotExist) {
		t.Fatal("reading checks must not create a configuration directory")
	}
	legacy := filepath.Join(work, ".open-free-llm")
	if err := os.Mkdir(legacy, 0700); err != nil {
		t.Fatal(err)
	}
	report := `{"version":1,"key":"private","checks":[
		{"model":"openrouter/org/model:free","type":"text","status":"ok","reason":"正常","checkedAt":"2026-12-15T01:02:03.456Z","ms":235,"response":"private"},
		{"model":"agnes/image","type":"image","status":"failed","reason":"账号受限","checkedAt":"2026-12-15T09:02:03+08:00","ms":12.5},
		{"model":"agnes/video","type":"video","status":"pending","reason":"等待生成","checkedAt":"2026-12-15T01:02:03Z","ms":1200},
		{"model":"mimo/speech","type":"audio","status":"skipped","reason":"未启用","checkedAt":"2026-12-15T01:02:03Z","ms":0},
		{"model":"invalid","type":"text","status":"ok","checkedAt":"2026-12-15T01:02:03Z"},
		{"model":"private/model","type":"text","status":"ok","checkedAt":"yesterday"},
		{"model":"private/model","type":"chat","status":"ok","checkedAt":"2026-12-15T01:02:03Z"},
		{"model":"private/model","type":"text","status":"paid","checkedAt":"2026-12-15T01:02:03Z"},
		{"model":"private/model","type":"text","status":"ok","checkedAt":"2026-12-15T01:02:03Z","ms":-1},
		{"model":"private/model","type":"text","status":"ok","checkedAt":"2026-12-15T01:02:03Z","reason":"a\nb"},
		{"model":42},null
	]}`
	if err := os.WriteFile(filepath.Join(legacy, modelChecksFile), []byte(report), 0600); err != nil {
		t.Fatal(err)
	}
	raw, err := g.ModelChecks()
	var result struct {
		Version int
		Checks  []modelCheck
	}
	if err != nil || strings.Contains(raw, "private") || json.Unmarshal([]byte(raw), &result) != nil ||
		result.Version != 1 || len(result.Checks) != 4 || result.Checks[0].MS != 235 || result.Checks[1].Reason != "账号受限" {
		t.Fatalf("invalid filtered report: %q %v", raw, err)
	}
	if err := os.Mkdir(current, 0700); err != nil {
		t.Fatal(err)
	}
	empty() // Existing current settings take priority over a legacy report.
}

func TestModelChecksFileSafety(t *testing.T) {
	work := isolatedSettings(t, "")
	dir := filepath.Join(work, ".tfm")
	outside := t.TempDir()
	other := filepath.Join(outside, modelChecksFile)
	if err := os.WriteFile(other, []byte(`{"version":1,"checks":[]}`), 0600); err != nil {
		t.Fatal(err)
	}
	reject := func() {
		t.Helper()
		if raw, err := (&Gateway{}).ModelChecks(); raw != "" || !errors.Is(err, errModelChecks) {
			t.Fatal("accepted unsafe or invalid report")
		}
	}
	if err := os.Symlink(outside, dir); err != nil {
		t.Fatal(err)
	}
	reject()
	if err := os.Remove(dir); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, modelChecksFile)
	if err := os.Symlink(other, path); err != nil {
		t.Fatal(err)
	}
	reject()
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	for _, content := range []string{
		`{"version":2,"checks":[]}`, `{"version":1}`, `{"version":1,"checks":null}`,
		`{"version":1,"checks":[]}{}`, `{"version":1,"checks":[]}` + strings.Repeat(" ", 1<<20),
	} {
		if err := os.WriteFile(path, []byte(content), 0600); err != nil {
			t.Fatal(err)
		}
		reject()
	}
}
