package main

import (
	"os"
	"path/filepath"
	"slices"
	"testing"
)

func TestCCSwitchVisibleOrder(t *testing.T) {
	const desktop = "claude-desktop"
	const codex = "codex"
	const claude = "claude"
	const grok = "grokbuild"
	state := map[string]any{
		"ccSwitchOrder": []any{claude, desktop, codex, "gemini", grok},
		"ccSwitchApps": []any{
			map[string]any{"id": claude, "format": "anthropic"},
			map[string]any{"id": desktop, "format": "anthropic"},
			map[string]any{"id": codex, "format": "openai_responses"},
			map[string]any{"id": grok, "format": "openai_responses"},
		},
	}
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	g := &Gateway{last: state}
	expect := func(names ...string) {
		t.Helper()
		if got := g.CCSwitchApps(); !slices.Equal(got, names) {
			t.Fatalf("got %q, want %q", got, names)
		}
	}
	expect(claude, desktop, codex, grok)
	dir := filepath.Join(home, ".cc-switch")
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "settings.json")
	update := func(raw string) {
		t.Helper()
		if err := os.WriteFile(path, []byte(raw), 0600); err != nil {
			t.Fatal(err)
		}
	}
	// The missing Grok entry follows Gemini, even though Gemini is filtered.
	update(`{"appOrder":["gemini","codex","unknown","codex","claude"],"visibleApps":{"claudeDesktop":false},"extra":"ignored"}`)
	expect(grok, codex, claude)
	update(`{"visibleApps":{"claude_desktop":false,"codex":false}}`)
	expect(claude, grok)
	update(`{"visibleApps":{"claude":false,"claude-desktop":false,"codex":false,"grokbuild":false}}`)
	expect()
	update(`{"appOrder":["codex"`)
	expect(claude, desktop, codex, grok)
	if err := os.Rename(path, path+".old"); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(path+".old", path); err != nil {
		t.Fatal(err)
	}
	expect(claude, desktop, codex, grok)
}
