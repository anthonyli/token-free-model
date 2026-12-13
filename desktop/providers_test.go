package main

import (
	"context"
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

func isolatedSettings(t *testing.T, script string) string {
	t.Helper()
	repo, work := t.TempDir(), t.TempDir()
	fixture(t, repo, script)
	t.Chdir(repo)
	t.Setenv("TOKEN_FREE_MODEL_HOME", work)
	t.Setenv("HTTPS_PROXY", "http://proxy.invalid")
	// Leave the user's shell variables and actual project .env out of the test.
	unset := func(k string) {
		t.Setenv(k, "")
		if err := os.Unsetenv(k); err != nil {
			t.Fatal(err)
		}
	}
	unset("GATEWAY_CONFIG")
	for id := range providerURLs {
		for _, suffix := range []string{"API_KEY", "MODELS", "DAILY", "MONTHLY", "TOTAL", "EXPIRES_AT", "TRIAL"} {
			unset(strings.ToUpper(id) + "_" + suffix)
		}
	}
	return work
}

func TestProviderValidation(t *testing.T) {
	for id := range providerURLs {
		entry := providerEntry{Key: "example-value"}
		if needsBudget(id) {
			if _, err := normalizeEntry(id, entry); err == nil {
				t.Fatalf("%s accepted absent budget", id)
			}
			entry.Models = "a/model， b\nc"
			entry.Daily = "05"
		}
		got, err := normalizeEntry(id, entry)
		if err != nil || needsBudget(id) && (got.Models != "a/model,b,c" || got.Daily != "5") {
			t.Fatalf("%s normalization failed", id)
		}
	}
	for _, entry := range []providerEntry{
		{"a\nb", "x", "5"}, {"", "x", "5"}, {"x", "x", "1"}, {"value", "x,x", "1"}, {"value", "x", "0"},
		{"value", "x", "-2"}, {"value", "x", "2.1"}, {"value", "x", "9007199254740992"}, {"value", "", "2"},
	} {
		if _, err := normalizeEntry("groq", entry); err == nil {
			t.Fatal("bad settings accepted")
		}
	}
	g := &Gateway{}
	if g.OpenProvider("https://example.invalid") == nil || g.SaveProvider("../trial", "sample", "", "") == nil || g.RemoveProvider("../trial") == nil {
		t.Fatal("untrusted provider accepted")
	}
}

func TestProviderPersistence(t *testing.T) {
	work := isolatedSettings(t, "")
	g := &Gateway{}
	const contents = "OPENROUTER_API_KEY=\nAGNES_API_KEY=sample-external\n"
	path := filepath.Join(work, ".env")
	if err := os.WriteFile(path, []byte(contents), 0600); err != nil {
		t.Fatal(err)
	}
	if g.SaveProvider("agnes", "new", "", "") == nil {
		t.Fatal("overrode .env")
	}
	if err := g.SaveProvider("openrouter", "sample-managed", "", ""); err != nil {
		t.Fatal(err)
	}
	if err := g.SaveProvider("ark", "sample-ark", "custom/a,custom/b", "8"); err != nil {
		t.Fatal(err)
	}
	if err := g.SaveProvider("ark", "", "custom/c", "4"); err != nil {
		t.Fatal(err)
	}
	stored := filepath.Join(work, ".tfm", providersFile)
	if info, err := os.Stat(stored); err != nil || info.Mode().Perm() != 0600 {
		t.Fatal("settings file permissions")
	}
	settings, err := g.ProviderSettings()
	if err != nil {
		t.Fatal(err)
	}
	view := settings["providers"].(map[string]any)
	ark := view["ark"].(map[string]any)
	agnes := view["agnes"].(map[string]any)
	b, err := json.Marshal(settings)
	if err != nil || strings.Contains(string(b), "sample-") {
		t.Fatal("settings returned a key")
	}
	if ark["managed"] != true || ark["enabled"] != true || ark["models"] != "custom/c" || ark["daily"] != "4" || agnes["external"] != true || agnes["hasKey"] != true || agnes["managed"] != false {
		t.Fatal("unexpected provider flags")
	}
	child := func() []string {
		cmd, err := gatewayCommand(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		if err = configureProviders(t.Context(), cmd); err != nil {
			t.Fatal(err)
		}
		if strings.Contains(strings.Join(cmd.Args, " "), "sample-") {
			t.Fatal("key in argv")
		}
		return cmd.Env
	}
	env := child()
	for _, expected := range []string{"OPENROUTER_API_KEY=sample-managed", "ARK_API_KEY=sample-ark", "ARK_MODELS=custom/c", "ARK_DAILY=4", "ARK_TRIAL=1"} {
		if !slices.Contains(env, expected) {
			t.Fatal("missing managed environment")
		}
	}
	t.Setenv("OPENROUTER_API_KEY", "sample-shell")
	if slices.Contains(child(), "OPENROUTER_API_KEY=sample-managed") {
		t.Fatal("shell value overwritten")
	}
	t.Setenv("GATEWAY_CONFIG", "alternate.json")
	if slices.Contains(child(), "ARK_API_KEY=sample-ark") || g.SaveProvider("nvidia", "sample", "", "") == nil {
		t.Fatal("custom config exposed managed credentials")
	}
	if err := g.RemoveProvider("ark"); err != nil {
		t.Fatal(err)
	}
	if err := g.RemoveProvider("openrouter"); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(stored); !errors.Is(err, fs.ErrNotExist) {
		t.Fatal("settings file still exists")
	}
	if data, err := os.ReadFile(path); err != nil || string(data) != contents {
		t.Fatal(".env changed")
	}
}

func TestProviderFileSafety(t *testing.T) {
	work := isolatedSettings(t, "")
	legacy := filepath.Join(work, ".open-free-llm")
	if err := os.Mkdir(legacy, 0700); err != nil {
		t.Fatal(err)
	}
	if err := writeProviders(work, providerEntries{"groq": {"sample", "one", "2"}}); err != nil {
		t.Fatal(err)
	}
	stored := filepath.Join(legacy, providersFile)
	if _, err := os.Stat(stored); err != nil {
		t.Fatal("lost legacy data directory")
	}
	if err := os.WriteFile(stored, []byte("bad"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := readProviders(work); err == nil {
		t.Fatal("accepted corrupt file")
	}
	cmd, err := gatewayCommand(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	cmd.Env = append(cmd.Env, "GATEWAY_CONFIG=custom.json")
	if err := configureProviders(t.Context(), cmd); err != nil {
		t.Fatal("unused desktop settings must not block custom config")
	}
	if err := os.Remove(stored); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("unknown", stored); err != nil {
		t.Fatal(err)
	}
	if _, err := readProviders(work); err == nil {
		t.Fatal("accepted file symlink")
	}
	if err := os.Symlink(t.TempDir(), filepath.Join(work, ".tfm")); err != nil {
		t.Fatal(err)
	}
	if _, err := readProviders(work); err == nil {
		t.Fatal("accepted directory symlink")
	}
}

func TestProviderRestart(t *testing.T) {
	isolatedSettings(t, `
const state = {status:"ready", sessionKilo:true, canToggleLocalNoKey:true, trial:process.env.NVIDIA_TRIAL==='1' && process.env.NVIDIA_API_KEY==='synthetic-key'};
const send = () => console.log(JSON.stringify(state));
send();
process.stdin.on('data',data => {
  if(data.toString().includes('kilo-on'))state.kilo=true;
  if(data.toString().includes('local-no-key-on'))state.localNoKey=true;
  send();
});
process.stdin.on('end',()=>process.exit(0));
`)
	ctx, cancel := context.WithCancel(t.Context())
	g := &Gateway{}
	done := make(chan struct{})
	go func() { defer close(done); g.serve(ctx) }()
	defer func() {
		cancel()
		select {
		case <-done:
		case <-time.After(6 * time.Second):
			t.Error("child did not stop")
		}
	}()
	wait := func(trial, switched bool) {
		t.Helper()
		timer := time.After(8 * time.Second)
		for {
			s := g.Snapshot()
			if s["status"] == "ready" && s["trial"] == trial && (!switched || s["kilo"] == true && s["localNoKey"] == true) {
				return
			}
			select {
			case <-timer:
				t.Fatal("gateway not ready after settings change")
			case <-time.After(15 * time.Millisecond):
			}
		}
	}
	wait(false, false)
	if g.SetKilo(true) != nil || g.SetLocalNoKey(true) != nil {
		t.Fatal("switches unavailable")
	}
	wait(false, true)
	if err := g.SaveProvider("nvidia", "synthetic-key", "", ""); err != nil {
		t.Fatal(err)
	}
	wait(true, true)
	if err := g.RemoveProvider("nvidia"); err != nil {
		t.Fatal(err)
	}
	wait(false, true)
}

// Exercise the real presets without starting discovery or contacting a service.
func TestProviderRuntimes(t *testing.T) {
	root, err := filepath.Abs("../src")
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"node", "bun"} {
		t.Run(name, func(t *testing.T) {
			binary, err := exec.LookPath(name)
			if err != nil {
				t.Skip("runtime not installed")
			}
			work := t.TempDir()
			script := filepath.Join(work, "check.mjs")
			const check = `
const { defaultConfig } = await import(process.env.PRESET_ROOT+'/presets.js');
const { normalizeConfig } = await import(process.env.PRESET_ROOT+'/config.js');
const { providers } = normalizeConfig(defaultConfig());
if (providers.length !== 8) process.exit(1);
for (const p of providers) {
  if (p.catalogOnly || p.apiKey !== 'sample-'+p.id) process.exit(2);
  if (p.kind==='allowance' && (p.quota.dailyRequests!==4 || p.models[0].id!=='first')) process.exit(3);
}`
			if err := os.WriteFile(script, []byte(check), 0600); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(work, ".env"), []byte("OPENROUTER_API_KEY=\nOLLAMA_BASE_URL=off\nLMSTUDIO_BASE_URL=off\n"), 0600); err != nil {
				t.Fatal(err)
			}
			entries := providerEntries{}
			for id := range providerURLs {
				p := providerEntry{Key: "sample-" + id}
				if needsBudget(id) {
					p.Models, p.Daily = "first,second", "4"
				}
				entries[id] = p
			}
			if err := writeProviders(work, entries); err != nil {
				t.Fatal(err)
			}
			args := []string{"--env-file-if-exists=.env"}
			if name == "bun" {
				args = []string{"--no-install", "--env-file=.env"}
			}
			cmd := exec.CommandContext(t.Context(), binary, append(args, script, "--desktop")...)
			cmd.Dir, cmd.Env = work, []string{"HOME=" + work, "PRESET_ROOT=" + root}
			if err := configureProviders(t.Context(), cmd); err != nil {
				t.Fatal(err)
			}
			if err := cmd.Run(); err != nil {
				t.Fatal(err)
			}
		})
	}
}
