package main

import (
	"encoding/base64"
	"net/url"
	"reflect"
	"strconv"
	"testing"
)

// Mirror the gateway snapshot. Unsupported apps appear in the order only.
var ccSwitchTestApps = []struct{ id, name, format, path string }{
	{"claude", "Claude Code", "anthropic", ""},
	{"claude-desktop", "Claude Desktop", "anthropic", ""},
	{"codex", "Codex", "openai_responses", "/v1"},
	{"gemini", "", "", ""},
	{"grokbuild", "Grok Build", "openai_responses", "/v1"},
	{"opencode", "OpenCode", "openai_chat", "/v1"},
	{"openclaw", "OpenClaw", "openai_chat", "/v1"},
	{"hermes", "Hermes", "openai_chat", "/v1"},
	{"pi", "Pi", "openai_chat", "/v1"},
	{"mcode", "MiniMax Code", "openai_chat", "/v1"},
	{"kimi", "Kimi Code", "openai_chat", "/v1"},
	{"dsh", "DeepSeek Harness", "openai_chat", "/v1"},
	{"agy", "Antigravity", "openai_chat", ""},
	{"omp", "Oh My Pi", "openai_chat", "/v1"},
	{"copilot", "Copilot CLI", "openai_chat", "/v1"},
	{"workbuddy", "WorkBuddy", "openai_chat", "/v1/chat/completions"},
	{"codebuddy", "", "", ""},
	{"zcode", "ZCode", "openai_chat", "/v1"},
	{"qoder", "", "", ""},
}

func ccSwitchTestAdditive(id string) bool {
	switch id {
	case "opencode", "openclaw", "hermes", "pi", "mcode", "kimi", "dsh", "omp", "copilot", "workbuddy", "zcode":
		return true
	}
	return false
}

func ccSwitchTestState(address string) map[string]any {
	var apps, order []any
	for _, app := range ccSwitchTestApps {
		order = append(order, app.id)
		if app.format != "" {
			apps = append(apps, map[string]any{"id": app.id, "name": app.name, "format": app.format, "additive": ccSwitchTestAdditive(app.id)})
		}
	}
	return map[string]any{
		"status": "ready", "localNoKey": true, "baseURL": address,
		"ccSwitchApps": apps, "ccSwitchOrder": order,
	}
}

func TestCCSwitchImportURL(t *testing.T) {
	const root = "http://127.0.0.1:41789"
	const group = "group/中文+代码 &enabled=true#1"
	const name = "TF · " + group
	state := ccSwitchTestState(root + "/v1")
	for _, app := range ccSwitchTestApps {
		t.Run(app.id, func(t *testing.T) {
			link, err := ccSwitchImportURL(state, app.id, group, name)
			if app.format == "" {
				if err == nil || link != "" {
					t.Fatal("imported unsupported app")
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			u, err := url.Parse(link)
			if err != nil || u.Scheme != "ccswitch" || u.Host != "v1" || u.Path != "/import" || u.Fragment != "" {
				t.Fatalf("invalid link %q: %v", link, err)
			}
			want := url.Values{
				"resource": {"provider"}, "app": {app.id}, "name": {name}, "model": {group},
				"endpoint": {root + app.path}, "apiFormat": {app.format}, "apiKey": {"tf-cc"},
				"homepage": {"https://github.com/anthonyli/token-free-model"}, "enabled": {strconv.FormatBool(ccSwitchTestAdditive(app.id))},
			}
			switch app.id {
			case "claude":
				for _, key := range []string{"haikuModel", "sonnetModel", "opusModel", "fableModel"} {
					want.Set(key, group)
				}
				const config = `{"env":{"CLAUDE_CODE_DISABLE_THINKING":"1","ENABLE_TOOL_SEARCH":"false"}}`
				want.Set("configFormat", "json")
				want.Set("config", base64.StdEncoding.EncodeToString([]byte(config)))
			case "codex":
				want.Set("configFormat", "toml")
				want.Set("config", base64.StdEncoding.EncodeToString([]byte(`web_search = "disabled"`)))
			}
			if got := u.Query(); !reflect.DeepEqual(got, want) {
				t.Errorf("parameters = %v, want %v", got, want)
			}
		})
	}
}

func TestCCSwitchImportURLRejectsInvalidInput(t *testing.T) {
	const address = "http://127.0.0.1:3426/v1"
	reject := func(address, app, model, name string) {
		t.Helper()
		if link, err := ccSwitchImportURL(ccSwitchTestState(address), app, model, name); err == nil || link != "" {
			t.Errorf("expected rejection for %q %q %q %q", address, app, model, name)
		}
	}
	for _, app := range []string{"", "claude&enabled=true", "Codex"} {
		reject(address, app, "auto", "TF")
	}
	for _, endpoint := range []string{"", "http://10.0.0.1:3426/v1", "http://127.0.0.1:65536/v1", address + "?extra=1"} {
		reject(endpoint, "claude", "auto", "TF")
	}
	for _, text := range []string{"", " ", "a\nb", "a\x00", "\xff", "a\u202eb", "group/${TOKEN}", "{env:KEY}", "{file:path}"} {
		reject(address, "opencode", text, "TF")
		reject(address, "codex", "auto", text)
	}
}

func TestCCSwitchImportWithoutAdditiveFlagKeepsManualSwitch(t *testing.T) {
	state := ccSwitchTestState("http://127.0.0.1:3426/v1")
	for _, flag := range []any{nil, "true", 1} {
		state["ccSwitchApps"] = []any{map[string]any{"id": "new-client", "format": "openai_chat", "additive": flag}}
		link, err := ccSwitchImportURL(state, "new-client", "auto", "TF")
		if err != nil {
			t.Fatal(err)
		}
		u, err := url.Parse(link)
		if err != nil || u.Query().Get("enabled") != "false" {
			t.Fatalf("unexpected automatic switch for flag %v", flag)
		}
	}
}
