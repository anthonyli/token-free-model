package main

import (
	"context"
	"encoding/json"
	"errors"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"time"
)

func isolatedSettings(t *testing.T, script string) string {
	t.Helper()
	work := t.TempDir()
	// Use the real gateway entry point for --settings-flags, even when a
	// temporary desktop child stands in for the long-running HTTP server.
	if script != "" {
		root, err := filepath.Abs("..")
		if err != nil {
			t.Fatal(err)
		}
		repo := t.TempDir()
		t.Setenv("TEST_GATEWAY_ROOT", root)
		fixture(t, repo, `
(async () => {
  process.env.TEST_GATEWAY_ROOT = require('node:url').pathToFileURL(process.env.TEST_GATEWAY_ROOT).href;
  if (process.argv[2] === '--settings-flags') return import(process.env.TEST_GATEWAY_ROOT+'/bin/server.js');
`+script+`
})();`)
		t.Chdir(repo)
	}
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
		for _, suffix := range []string{"API_KEY", "MODELS", "DAILY", "MONTHLY", "TOTAL", "EXPIRES_AT", "TRIAL", "ACCOUNT_ID"} {
			unset(providerPrefix(id) + "_" + suffix)
		}
	}
	return work
}

func TestProviderValidation(t *testing.T) {
	for id := range providerURLs {
		entry := providerEntry{Key: "example-value"}
		if id == "bilibili" {
			entry.Key = ""
		}
		if id == "cloudflare" {
			entry.AccountID = strings.Repeat("a", 32)
		}
		if needsBudget(id) {
			if _, err := normalizeEntry(id, entry); (err == nil) != (id == "gemini") {
				t.Fatalf("%s unexpected validation for key-only settings: %v", id, err)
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
		{"a\nb", "x", "5", ""}, {"", "x", "5", ""}, {"x", "x", "1", ""}, {"value", "x,x", "1", ""}, {"value", "x", "0", ""},
		{"value", "x", "-2", ""}, {"value", "x", "2.1", ""}, {"value", "x", "9007199254740992", ""}, {"value", "", "2", ""},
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

// Run the actual desktop protocol in a temporary workspace. No requests may
// escape the synthetic catalog/price responses or trigger inference.
func TestFreeKeyConfirmationPipe(t *testing.T) {
	work := isolatedSettings(t, `
const root = process.env.TEST_GATEWAY_ROOT;
const { agnesPriceFixture } = await import(root+'/test/agnes-price-fixture.js');
const { pageSources } = await import(root+'/src/official-pages.js');
Date.now = () => Date.parse('2026-12-15T12:00:00Z'); // Within the ScaleDown grant.
for (const key of Object.keys(process.env)) {
  if (key.endsWith('_API_KEY') || key.endsWith('_PLUGIN') || key.startsWith('GATEWAY_')) delete process.env[key];
}
Object.assign(process.env, { PORT:'0', PUBLIC_CATALOG:'0', KILO_FREE:'0',
  LMSTUDIO_BASE_URL:'off', OLLAMA_BASE_URL:'off', LOCAL_BASE_URL:'off' });
globalThis.fetch = async (url, init) => {
  const headers=new Headers(init.headers);
  if (url==='https://api.cloudflare.com/client/v4/graphql' && init.method==='POST' &&
      headers.get('Authorization')==='Bearer sample-cf') {
    return Response.json({data:{viewer:{accounts:[{aiInferenceAdaptiveGroups:[{sum:{totalNeurons:200}}]}]}}});
  }
  if (init.method && init.method !== 'GET') process.exit(4);
  if (url==='https://api.elevenlabs.io/v1/user/subscription' && headers.get('xi-api-key')==='sample-eleven') {
    return Response.json({tier:'free',status:'free',character_count:200,character_limit:10000,
      max_credit_limit_extension:0,can_extend_character_limit:false});
  }
  for (const {url:page,proof,plan} of Object.values(pageSources)) {
    if (plan && url===page && !headers.has('Authorization') && !headers.has('xi-api-key')) return new Response(proof.join('\n'));
  }
  if (url === 'https://wiki.agnes-ai.com/en/docs/pricing.md' && !init.headers.Authorization) {
    return new Response(agnesPriceFixture());
  }
  if (url === 'https://apihub.agnes-ai.com/v1/models' && init.headers.Authorization === 'Bearer sample-original') {
    return Response.json({data:[{id:'agnes-3.0-flash'}]});
  }
  process.exit(5);
};
await import(root+'/bin/server.js');
`)
	path := filepath.Join(work, ".env")
	const env = "RIME_TRIAL=1\nRIME_API_KEY=sample-rime\n" +
		"ELEVENLABS_TRIAL=1\nELEVENLABS_API_KEY=sample-eleven\n" +
		"SCALEDOWN_TRIAL=1\nSCALEDOWN_API_KEY=sample-scaledown\n" +
		"UNISOUND_TRIAL=1\nUNISOUND_API_KEY=sample-unisound\n"
	if err := os.WriteFile(path, []byte(env+"AGNES_API_KEY=sample-original\n"), 0600); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	cmd, err := gatewayCommand(ctx)
	if err != nil {
		t.Fatal(err)
	}
	g := &Gateway{}
	done := make(chan struct{})
	go func() { defer close(done); _ = g.run(cmd) }()
	defer func() { cancel(); <-done }()
	revision := func(id string, confirmed bool) string {
		t.Helper()
		timeout := time.After(5 * time.Second)
		for {
			s := g.Snapshot()
			rows, _ := s["sources"].([]any)
			for _, row := range rows {
				src := row.(map[string]any)
				if src["provider"] != id || src["freeKeyConfirmed"] != confirmed || len(s["syncingProviders"].([]any)) > 0 {
					continue
				}
				models, _ := src["enabledModels"].([]any)
				media, _ := src["mediaModels"].([]any)
				if (len(models)+len(media) > 0) != confirmed {
					t.Fatalf("%s eligibility did not follow the key confirmation: %v", id, src["priceStatus"])
				}
				if confirmed && id != "agnes" {
					quota, _ := src["freeQuota"].(map[string]any)
					if summary, _ := quota["summary"].(string); summary == "" {
						t.Fatalf("%s missing account quota explanation", id)
					}
					if id == "elevenlabs" || id == "cloudflare" {
						if quota["remaining"] != float64(9800) || quota["checkedAt"] == nil {
							t.Fatalf("%s balance did not reach the desktop", id)
						}
					} else if quota["remaining"] != nil {
						t.Fatalf("%s unknown balance was reported as a number", id)
					}
				}
				return src["freeKeyRevision"].(string)
			}
			select {
			case <-done:
				t.Fatal("test gateway exited")
			case <-timeout:
				t.Fatalf("test gateway did not apply key confirmation for %s", id)
			case <-time.After(10 * time.Millisecond):
			}
		}
	}
	a := revision("agnes", false)
	for _, attempt := range [][2]string{{"openrouter", a}, {"agnes-cn", a}, {"agnes", strings.Repeat("b", 32)}, {"agnes", "a\n"}, {"agnes\n", a}} {
		if g.SetFreeKey(attempt[0], attempt[1], true) == nil {
			t.Fatal("accepted invalid or stale binding")
		}
	}
	if err := g.SetFreeKey("agnes", a, true); err != nil {
		t.Fatal(err)
	}
	b := revision("agnes", true)
	if g.SetFreeKey("agnes", a, false) == nil || g.SetFreeKey("agnes", b, true) == nil {
		t.Fatal("accepted stale or repeated confirmation")
	}
	if err := g.SetFreeKey("agnes", b, false); err != nil {
		t.Fatal(err)
	}
	c := revision("agnes", false)
	for _, id := range []string{"rime", "elevenlabs", "scaledown", "unisound"} {
		if err := g.SetFreeKey(id, revision(id, false), true); err != nil {
			t.Fatalf("confirm %s: %v", id, err)
		}
		if err := g.SetFreeKey(id, revision(id, true), false); err != nil {
			t.Fatalf("revoke %s: %v", id, err)
		}
		revision(id, false)
	}
	if err := g.SaveCloudflare("sample-cf", strings.Repeat("a", 32)); err != nil {
		t.Fatal(err)
	}
	if err := g.SetFreeKey("cloudflare", revision("cloudflare", false), true); err != nil {
		t.Fatal(err)
	}
	before := revision("cloudflare", true)
	if err := g.SaveCloudflare("", strings.Repeat("b", 32)); err != nil {
		t.Fatal(err)
	}
	if revision("cloudflare", false) == before || g.SetFreeKey("cloudflare", before, true) == nil {
		t.Fatal("changing the account ID must invalidate the previous confirmation")
	}
	if err := os.WriteFile(path, []byte(env+"AGNES_API_KEY=sample-replaced\n"), 0600); err != nil {
		t.Fatal(err)
	}
	var rejected settingsRejected
	if err := g.SetFreeKey("agnes", c, true); !errors.As(err, &rejected) {
		t.Fatal("gateway must reject a confirmation if the key changed on disk")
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
	if info, err := os.Stat(stored); err != nil || runtime.GOOS != "windows" && info.Mode().Perm() != 0600 {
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
	if settings["envFile"] != ".env" || settings["configFile"] != "" {
		t.Fatal("missing legacy environment source")
	}
	cmd, err := gatewayCommand(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	flags, err := probeExternal(t.Context(), cmd)
	if err != nil || !flags["AGNES_API_KEY"] || flags["OPENROUTER_API_KEY"] || flags["ARK_API_KEY"] {
		t.Fatal("external probe included desktop keys or missed .env")
	}
	if cmd.Args[len(cmd.Args)-1] != "--desktop" || strings.Contains(strings.Join(cmd.Args, " "), "sample-") ||
		strings.Contains(strings.Join(cmd.Env, "\n"), "sample-managed") {
		t.Fatal("gateway command mutated or received stored credentials")
	}
	t.Setenv("OPENROUTER_API_KEY", "sample-shell")
	if g.SaveProvider("openrouter", "replacement", "", "") == nil {
		t.Fatal("allowed an edit over a process override")
	}
	t.Setenv("GATEWAY_CONFIG", "alternate.json")
	if g.SaveProvider("nvidia", "sample", "", "") == nil {
		t.Fatal("allowed an edit over a custom config")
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

func TestRevealProviderKeyAndSources(t *testing.T) {
	work := isolatedSettings(t, "")
	g := &Gateway{}
	entries := providerEntries{
		"agnes":      {Key: "sample-desktop-agnes"},
		"openrouter": {Key: "sample-desktop-openrouter"},
		"nvidia":     {Key: "sample-desktop-nvidia"},
		"groq":       {"sample-desktop-groq", "one", "5", ""},
		"ark":        {"sample-desktop-ark", "two", "4", ""},
	}
	if err := writeProviders(work, entries); err != nil {
		t.Fatal(err)
	}
	view := func() map[string]any {
		t.Helper()
		settings, err := g.ProviderSettings()
		if err != nil {
			t.Fatal(err)
		}
		b, err := json.Marshal(settings)
		if err != nil || strings.Contains(string(b), "sample-") {
			t.Fatal("provider settings exposed a value")
		}
		return settings["providers"].(map[string]any)
	}
	check := func(providers map[string]any, id, source, field string) {
		t.Helper()
		p := providers[id].(map[string]any)
		if p["source"] != source || p["externalField"] != field {
			t.Fatalf("incorrect source for %s, expected %s %s", id, source, field)
		}
	}
	reject := func(id string) {
		t.Helper()
		if key, err := g.RevealProviderKey(id); key != "" || err == nil || strings.Contains(err.Error(), "sample-") {
			t.Fatalf("unsafe reveal for %q", id)
		}
	}
	providers := view()
	check(providers, "agnes", "desktop", "")
	check(providers, "gemini", "", "")
	for _, id := range []string{"agnes", "openrouter"} {
		if key, err := g.RevealProviderKey(id); err != nil || key != entries[id].Key {
			t.Fatalf("did not return only the requested desktop key for %s", id)
		}
	}
	for _, id := range []string{"", "AGNES_API_KEY", "PATH", "../agnes", "agnes\nopenrouter", "gemini"} {
		reject(id)
	}

	// The previous view is still open when a file override takes effect.
	const dotEnv = "AGNES_API_KEY=sample-file\nGROQ_API_KEY=sample-file-groq\nNVIDIA_TRIAL=0\nARK_MODELS=two\n"
	if err := os.WriteFile(filepath.Join(work, ".env"), []byte(dotEnv), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("GROQ_DAILY", "3")
	t.Setenv("GEMINI_API_KEY", "sample-process-only")
	for _, id := range []string{"agnes", "groq", "ark", "nvidia", "gemini"} {
		reject(id)
	}
	providers = view()
	check(providers, "agnes", "env", "AGNES_API_KEY")
	check(providers, "groq", "env", "GROQ_API_KEY")
	check(providers, "ark", "env", "ARK_MODELS")
	check(providers, "nvidia", "env", "NVIDIA_TRIAL")
	check(providers, "gemini", "process", "GEMINI_API_KEY")
	check(providers, "openrouter", "desktop", "")
	if key, err := g.RevealProviderKey("openrouter"); err != nil || key != entries["openrouter"].Key {
		t.Fatal("unrelated override hid a desktop key")
	}
	t.Setenv("AGNES_API_KEY", "sample-process")
	reject("agnes")
	check(view(), "agnes", "process", "AGNES_API_KEY")
	t.Setenv("GATEWAY_CONFIG", "sample-config.json")
	reject("openrouter")
	providers = view()
	check(providers, "openrouter", "config", "GATEWAY_CONFIG")
	check(providers, "agnes", "config", "GATEWAY_CONFIG")
}

func TestProviderWorkspaceSources(t *testing.T) {
	for _, dir := range []string{".tfm", ".open-free-llm"} {
		t.Run(dir, func(t *testing.T) {
			work := isolatedSettings(t, "")
			if err := os.Mkdir(filepath.Join(work, dir), 0700); err != nil {
				t.Fatal(err)
			}
			if err := writeProviders(work, providerEntries{"agnes": {Key: "sample-saved"}}); err != nil {
				t.Fatal(err)
			}
			write := func(path, body string) {
				t.Helper()
				if err := os.WriteFile(filepath.Join(work, path), []byte(body), 0600); err != nil {
					t.Fatal(err)
				}
			}
			g := &Gateway{}
			write(".env", "AGNES_API_KEY=sample-legacy\n")
			write(dir+"/.env", "OPENROUTER_API_KEY=sample-source\n")
			settings, err := g.ProviderSettings()
			if err != nil || settings["envFile"] != dir+"/.env" || settings["configFile"] != "" || settings["custom"] != false {
				t.Fatalf("wrong workspace .env source: %v", err)
			}
			view := settings["providers"].(map[string]any)
			if view["agnes"].(map[string]any)["source"] != "desktop" || view["openrouter"].(map[string]any)["source"] != "env" {
				t.Fatal("legacy .env overlaid the workspace .env")
			}
			write(dir+"/config.json", `{"providers":[]}`)
			settings, err = g.ProviderSettings()
			if err != nil || settings["custom"] != true || settings["configFile"] != dir+"/config.json" {
				t.Fatalf("missing automatic config source: %v", err)
			}
			if key, err := g.RevealProviderKey("agnes"); err == nil || key != "" || g.SaveProvider("agnes", "other", "", "") == nil {
				t.Fatal("automatic config allowed editing or revealing a desktop key")
			}
			t.Setenv("GATEWAY_CONFIG", "sample-private-path.json")
			settings, err = g.ProviderSettings()
			if err != nil || settings["custom"] != true || settings["configFile"] != "" {
				t.Fatal("explicit config exposed its path or retained an automatic label")
			}
		})
	}
}

func TestProviderFileSafety(t *testing.T) {
	work := isolatedSettings(t, "")
	legacy := filepath.Join(work, ".open-free-llm")
	if err := os.Mkdir(legacy, 0700); err != nil {
		t.Fatal(err)
	}
	if err := writeProviders(work, providerEntries{"groq": {"sample", "one", "2", ""}}); err != nil {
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
	if key, err := (&Gateway{}).RevealProviderKey("groq"); key != "" || !errors.Is(err, errStorage) {
		t.Fatal("did not reject unsafe desktop storage on reveal")
	}
	cmd, err := gatewayCommand(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	cmd.Env = append(cmd.Env, "GATEWAY_CONFIG=custom.json")
	if flags, err := probeExternal(t.Context(), cmd); err != nil || !flags["GATEWAY_CONFIG"] {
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

func TestLiveProviderEdits(t *testing.T) {
	work := isolatedSettings(t, `
const { loadWorkspace } = await import(process.env.TEST_GATEWAY_ROOT+'/src/workspace.js');
const state = {status:"ready", pid:process.pid, busy:true, canToggleKilo:true, canToggleLocalNoKey:true, changes:0, trial:false};
const send = (row = state) => console.log(JSON.stringify(row));
send();
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  if (line.startsWith('kilo:')) {
    const [, requestID, mode] = /^kilo:(\d+):(on|off)$/.exec(line);
    if (mode === 'off') return send({status:'kilo-error', requestID, message:'无法保存 Kilo'});
    state.kilo = true;
    send();
    return send({status:'kilo-saved', requestID});
  }
  if (line === 'local-no-key-on') state.localNoKey = true;
  else {
    const [, requestID, provider] = /^provider:(\d+):(nvidia|agnes|openrouter)$/.exec(line);
    if (provider === 'agnes') return send({status:'provider-error', requestID, message:'渠道被拒绝'});
    if (provider === 'openrouter') process.exit(0);
    const { env } = loadWorkspace({desktop:true});
    state.trial = env.NVIDIA_TRIAL === '1' && env.NVIDIA_API_KEY === 'synthetic-key';
    state.changes++;
    send();
    return send({status:'provider-saved', requestID});
  }
  send();
});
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
	wait := func(switched bool) {
		t.Helper()
		timer := time.After(8 * time.Second)
		for {
			s := g.Snapshot()
			if s["status"] == "ready" && (!switched || s["kilo"] == true && s["localNoKey"] == true) {
				return
			}
			select {
			case <-timer:
				t.Fatal("gateway not ready after settings change")
			case <-time.After(15 * time.Millisecond):
			}
		}
	}
	wait(false)
	pid := g.Snapshot()["pid"]
	if err := g.SetKilo(true); err != nil || g.Snapshot()["kilo"] != true {
		t.Fatalf("Kilo not confirmed by the gateway: %v", err)
	}
	if err := g.SetKilo(false); err == nil || err.Error() != "无法保存 Kilo" || g.Snapshot()["kilo"] != true {
		t.Fatalf("failed Kilo edit lost the error or changed the last saved state: %v", err)
	}
	if err := g.SetLocalNoKey(true); err != nil {
		t.Fatal(err)
	}
	wait(true)
	check := func(changes float64, trial bool) {
		t.Helper()
		state := g.Snapshot()
		if state["status"] != "ready" || state["pid"] != pid || state["busy"] != true ||
			state["kilo"] != true || state["localNoKey"] != true || state["trial"] != trial || state["changes"] != changes {
			t.Fatal("provider edit restarted the gateway, lost state, or returned before the matching snapshot")
		}
	}
	if err := g.SaveProvider("nvidia", "synthetic-key", "", ""); err != nil {
		t.Fatal(err)
	}
	check(1, true)
	path := filepath.Join(work, ".tfm", providersFile)
	before, err := os.Stat(path)
	if err != nil || g.SaveProvider("nvidia", "", "", "") != nil {
		t.Fatal("identical edit failed")
	}
	if after, err := os.Stat(path); err != nil || !os.SameFile(before, after) {
		t.Fatal("identical edit replaced the file")
	}
	check(1, true)
	if err := g.SaveProvider("agnes", "synthetic-2", "", ""); err == nil || err.Error() != "渠道被拒绝" {
		t.Fatal("rejection not delivered")
	}
	if entries, err := readProviders(work); err != nil || len(entries) != 1 || entries["nvidia"].Key != "synthetic-key" {
		t.Fatal("failed edit was not rolled back")
	}
	check(1, true)
	if err := g.RemoveProvider("nvidia"); err != nil {
		t.Fatal(err)
	}
	check(2, false)
	if err := g.SaveProvider("openrouter", "synthetic-3", "", ""); err == nil || !strings.Contains(err.Error(), "无法确认") {
		t.Fatal("child exit reported success")
	}
	if entries, err := readProviders(work); err != nil || entries["openrouter"].Key != "synthetic-3" {
		t.Fatal("inconclusive edit discarded after disconnect")
	}
}

func TestProviderStartupAndRecovery(t *testing.T) {
	work := isolatedSettings(t, "")
	restarts := 0
	g := &Gateway{last: map[string]any{"status": "starting"}, stop: func() { restarts++ }}
	if g.SaveProvider("agnes", "synthetic", "", "") == nil || restarts != 0 {
		t.Fatal("accepted an edit or restarted during startup")
	}
	if entries, err := readProviders(work); err != nil || len(entries) != 0 {
		t.Fatal("startup rejection changed the file")
	}
	g.publish(map[string]any{"status": "error"})
	if g.SaveProvider("agnes", "synthetic", "", "") != nil || restarts != 1 || g.Snapshot()["status"] != "starting" {
		t.Fatal("did not recover a stopped gateway")
	}
	if entries, err := readProviders(work); err != nil || entries["agnes"].Key != "synthetic" {
		t.Fatal("recovery did not persist the edit")
	}
}

func TestRejectedProviderEditPreservesConcurrentChanges(t *testing.T) {
	work := isolatedSettings(t, "")
	if err := writeProviders(work, providerEntries{"agnes": {Key: "old"}}); err != nil {
		t.Fatal(err)
	}
	commands := make(groupCommands)
	g := &Gateway{last: map[string]any{"status": "ready"}, stdin: commands}
	for _, seq := range []string{"1", "2", "3"} {
		reply := make(chan error, 1)
		go func() {
			if seq == "1" {
				reply <- g.SaveProvider("agnes", "changed", "", "")
			} else {
				reply <- g.RemoveProvider("agnes")
			}
		}()
		select {
		case command := <-commands:
			if command != "provider:"+seq+":agnes\n" {
				t.Fatal("unexpected provider command")
			}
		case <-time.After(5 * time.Second):
			t.Fatal("missing provider reload")
		}
		entries, err := readProviders(work)
		if err != nil {
			t.Fatal(err)
		}
		want := "old"
		if seq == "3" {
			want = "newer"
			entries["agnes"] = providerEntry{Key: want}
		}
		entries["openrouter"] = providerEntry{Key: "other-" + seq}
		if err := writeProviders(work, entries); err != nil {
			t.Fatal(err)
		}
		g.finishSettings("provider", seq, settingsRejected("拒绝"))
		if err := <-reply; err == nil {
			t.Fatal("reported success after rejection")
		}
		if final, err := readProviders(work); err != nil || final["agnes"].Key != want || final["openrouter"].Key != "other-"+seq {
			t.Fatal("rollback clobbered concurrent change or failed to restore the old entry")
		}
	}
}

func TestRemoveShadowedProvider(t *testing.T) {
	work := isolatedSettings(t, "")
	if err := writeProviders(work, providerEntries{"agnes": {Key: "one"}, "nvidia": {Key: "two"}}); err != nil {
		t.Fatal(err)
	}
	var commands strings.Builder
	g := &Gateway{last: map[string]any{"status": "ready"}, stdin: &commands}
	t.Setenv("AGNES_API_KEY", "sample-process")
	if err := g.RemoveProvider("agnes"); err != nil {
		t.Fatal(err)
	}
	t.Setenv("GATEWAY_CONFIG", "sample-custom.json")
	if err := g.RemoveProvider("nvidia"); err != nil {
		t.Fatal(err)
	}
	if entries, err := readProviders(work); err != nil || len(entries) != 0 || commands.Len() != 0 || g.Snapshot()["status"] != "ready" {
		t.Fatal("removing a shadowed key affected the live gateway or left its local entry behind")
	}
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
import { pathToFileURL } from 'node:url';
const root = pathToFileURL(process.env.PRESET_ROOT).href;
const { loadWorkspace } = await import(root+'/workspace.js');
const { normalizeConfig } = await import(root+'/config.js');
if (process.env.ARK_API_KEY || process.argv.some(arg => arg.includes('sample-'))) process.exit(4);
const { config, env } = loadWorkspace({desktop:true});
const { providers } = normalizeConfig(config, env);
if (providers.length !== Number(process.env.EXPECTED_PROVIDERS)) process.exit(1);
for (const p of providers) {
  if (p.catalogOnly || p.apiKey !== (p.id==='bilibili'?undefined:'sample-'+p.id)) process.exit(2);
  if (p.kind==='allowance' && (p.quota.dailyRequests!==4 || p.models[0].id!=='first')) process.exit(3);
}`
			if err := os.WriteFile(script, []byte(check), 0600); err != nil {
				t.Fatal(err)
			}
			entries := providerEntries{}
			for id := range providerURLs {
				p := providerEntry{Key: "sample-" + id}
				if id == "bilibili" {
					p.Key = ""
				}
				if id == "cloudflare" {
					p.AccountID = strings.Repeat("a", 32)
				}
				if needsBudget(id) {
					p.Models, p.Daily = "first,second", "4"
				}
				entries[id] = p
			}
			if err := writeProviders(work, entries); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(work, ".tfm", ".env"), []byte("OPENROUTER_API_KEY=\nOLLAMA_BASE_URL=off\nLMSTUDIO_BASE_URL=off\nPUBLIC_CATALOG=0\n"), 0600); err != nil {
				t.Fatal(err)
			}
			var args []string
			if name == "bun" {
				args = []string{"--no-install", "--no-env-file"}
			}
			cmd := exec.CommandContext(t.Context(), binary, append(args, script, "--desktop")...)
			cmd.Dir, cmd.Env = work, []string{"HOME=" + work, "PRESET_ROOT=" + root, "EXPECTED_PROVIDERS=" + strconv.Itoa(len(providerURLs))}
			if err := cmd.Run(); err != nil {
				t.Fatal(err)
			}
		})
	}
}

// Exercise the real control pipe and catalog loader together. Hold the new
// catalog open until SaveProvider returns to detect accidentally blocking on
// discovery, and fail any attempt to refresh the untouched sibling.
func TestRunningGatewayReloadsOnlyEditedCatalog(t *testing.T) {
	work := isolatedSettings(t, `
const root = process.env.TEST_GATEWAY_ROOT;
const work = process.cwd();
const { agnesPriceFixture } = await import(root+'/test/agnes-price-fixture.js');
for (const key of Object.keys(process.env)) {
  if (key.endsWith('_API_KEY') || key.endsWith('_PLUGIN') || key.startsWith('GATEWAY_')) delete process.env[key];
}
Object.assign(process.env, { PORT:'0', PUBLIC_CATALOG:'0', KILO_FREE:'0',
  LMSTUDIO_BASE_URL:'off', OLLAMA_BASE_URL:'off', LOCAL_BASE_URL:'off',
  AGNES_API_KEY:'sample-unchanged' });
let calls = 0;
globalThis.fetch = async (url, init) => {
  if (url === 'https://wiki.agnes-ai.com/en/docs/pricing.md') return new Response(agnesPriceFixture());
  if (init.headers.Authorization === 'Bearer sample-unchanged') {
    if (++calls > 1) process.exit(9);
    return Response.json({group:'default',data:[{id:'agnes-3.0-flash',free:true}]});
  }
  if (init.headers.Authorization !== 'Bearer sample-changed') process.exit(10);
  while (!require('node:fs').existsSync(work+'/release')) {
    init.signal.throwIfAborted();
    await new Promise(r => setTimeout(r,10));
  }
  return Response.json({data:[{id:'org/test:free', pricing:{prompt:'0',completion:'0'}}]});
};
await import(root+'/bin/server.js');
`)
	ctx, cancel := context.WithCancel(t.Context())
	cmd, err := gatewayCommand(ctx)
	if err != nil {
		cancel()
		t.Fatal(err)
	}
	g := &Gateway{}
	done := make(chan struct{})
	go func() { defer close(done); _ = g.run(cmd) }()
	defer func() {
		cancel()
		select {
		case <-done:
		case <-time.After(5 * time.Second):
			t.Error("gateway did not stop")
		}
	}()
	wait := func(count int) {
		t.Helper()
		timeout := time.After(5 * time.Second)
		for {
			s := g.Snapshot()
			ids, ok := s["syncingProviders"].([]any)
			if ok && s["status"] == "ready" && len(ids) == count {
				return
			}
			select {
			case <-done:
				t.Fatal("gateway exited during provider change")
			case <-timeout:
				t.Fatal("timed out waiting for provider change")
			case <-time.After(10 * time.Millisecond):
			}
		}
	}
	wait(0)
	address := g.Snapshot()["baseURL"]
	check := func(want int) {
		t.Helper()
		s := g.Snapshot()
		list, _ := s["sources"].([]any)
		if s["status"] != "ready" || s["baseURL"] != address || len(list) != want {
			t.Fatal("gateway or unrelated catalog was reset")
		}
		for _, row := range list {
			source := row.(map[string]any)
			models := source["enabledModels"].([]any)
			if source["provider"] == "agnes" && (len(models) != 1 || models[0] != "agnes-3.0-flash") {
				t.Fatal("unchanged catalog was lost")
			}
			if source["provider"] == "openrouter" && len(s["syncingProviders"].([]any)) == 0 &&
				(len(models) != 1 || models[0] != "org/test:free") {
				t.Fatal("new catalog did not become available")
			}
		}
	}
	check(1)
	if err := g.SaveProvider("openrouter", "sample-changed", "", ""); err != nil {
		t.Fatal(err)
	}
	check(2)
	if ids := g.Snapshot()["syncingProviders"].([]any); len(ids) != 1 || ids[0] != "openrouter" {
		t.Fatal("only the edited channel should be syncing")
	}
	if err := os.WriteFile(filepath.Join(work, "release"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	wait(0)
	check(2)
	if err := g.RemoveProvider("openrouter"); err != nil {
		t.Fatal(err)
	}
	check(1)
}
