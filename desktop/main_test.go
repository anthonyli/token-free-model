package main

import (
	"context"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestDesktopDisplayName(t *testing.T) {
	if displayName != "TF" || desktopWindowOptions().Title != displayName || appName != "token-free-model" {
		t.Fatal("desktop title and product identifier must remain distinct")
	}
}

func TestMagpieImportURL(t *testing.T) {
	local := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet || r.RequestURI != "/v1/models" || r.Header.Get("Authorization") != "" {
			t.Error("unexpected Magpie catalog request")
		}
		w.Write([]byte(`{"data":[{"id":"auto"},{"id":"group/chat"},{"id":"group/写作"},{"id":"mock/org/a+b:free"},{"id":"mock/a,b"}]}`))
	}))
	defer local.Close()
	state := map[string]any{"status": "ready", "baseURL": local.URL + "/v1"}
	for _, noKey := range []any{false, true, nil, "true"} {
		state["localNoKey"] = noKey
		link, err := magpieImportURL(state)
		if err != nil {
			t.Fatal(err)
		}
		u, err := url.Parse(link)
		if err != nil || u.Scheme != "magpie" || u.Host != "import" || u.Path != "" || u.Fragment != "" {
			t.Fatal("invalid Magpie link")
		}
		q := u.Query()
		if q.Get("name") != "token-free-model" || q.Get("id") != "token-free-model" || q.Get("chat") != state["baseURL"] {
			t.Fatal("incorrect provider settings")
		}
		if noKey == true {
			if q.Get("models") != "auto,group/chat,group/写作,mock/org/a+b:free" {
				t.Fatal("expected the callable routes and model IDs in gateway order")
			}
			if len(q) != 5 || q.Get("key") != "local" {
				t.Fatal("expected only a local placeholder")
			}
		} else if len(q) != 3 || q.Has("key") || q.Has("models") {
			t.Fatal("authenticated mode must leave catalog discovery to the key entered in Magpie")
		}
	}
	for _, address := range []string{
		"", "file:///tmp/test", "http://127.0.0.1/v1", "http://127.0.0.1:0/v1", "http://127.0.0.1:65536/v1",
		"http://127.0.0.1:3426/v1?key=local", "http://127.0.0.1:3426/v1#x", "http://user@127.0.0.1:3426/v1",
		"http://127.0.0.1:3426@elsewhere.invalid:443/v1", "http://0.0.0.0:3426/v1", "http://127.0.0.1:3426/other",
	} {
		state["baseURL"] = address
		if _, err := magpieImportURL(state); err == nil {
			t.Fatalf("accepted %q", address)
		}
	}
}

func TestMagpieImportCatalog(t *testing.T) {
	local := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/redirect/models":
			http.Redirect(w, r, "/many/models", http.StatusFound)
		case "/many/models":
			w.Write([]byte(`{"data":[{"id":"auto"},{"id":"group/chat"}`))
			for i := range 250 {
				w.Write([]byte(`,{"id":"mock/m` + strconv.Itoa(i) + `"}`))
			}
			w.Write([]byte("]}"))
		default:
			w.WriteHeader(http.StatusUnauthorized)
		}
	}))
	defer local.Close()
	for _, path := range []string{"/redirect", "/locked"} {
		if _, err := magpieModelIDs(local.URL + path); err == nil {
			t.Fatal("accepted an inaccessible catalog")
		}
	}
	ids, err := magpieModelIDs(local.URL + "/many")
	if err != nil || len(ids) != 200 || ids[1] != "group/chat" || ids[199] != "mock/m197" {
		t.Fatal("expected routes first and the Magpie import limit")
	}
}

func TestKiloRequiresPermission(t *testing.T) {
	var commands strings.Builder
	g := &Gateway{stdin: &commands}
	if g.SetKilo(true) == nil {
		t.Fatal("Kilo available before startup")
	}
	for _, source := range []string{"process", "env", "config"} {
		g.publish(map[string]any{"status": "ready", "canToggleKilo": false, "kiloSource": source})
		if g.SetKilo(true) == nil || g.SetKilo(false) == nil {
			t.Fatalf("Kilo change accepted despite %s override", source)
		}
	}
	g.publish(map[string]any{"status": "ready", "canToggleKilo": true})
	g.settingsMu.Lock()
	defer g.settingsMu.Unlock()
	if g.SetKilo(true) == nil || commands.Len() != 0 {
		t.Fatal("unexpected Kilo command during another settings edit or without permission")
	}
}

func TestLocalNoKeyRequiresPermission(t *testing.T) {
	var commands strings.Builder
	g := &Gateway{stdin: &commands}
	if g.SetLocalNoKey(true) == nil || g.AddToMagpie() == nil {
		t.Fatal("controls should be unavailable before startup")
	}
	g.publish(map[string]any{"status": "ready", "canToggleLocalNoKey": false})
	if g.SetLocalNoKey(true) == nil || commands.Len() != 0 {
		t.Fatal("forced auth mode should reject changes")
	}
	g.publish(map[string]any{"status": "ready", "canToggleLocalNoKey": true})
	if g.SetLocalNoKey(true) != nil || g.SetLocalNoKey(false) != nil ||
		commands.String() != "local-no-key-on\nlocal-no-key-off\n" {
		t.Fatal("incorrect local mode commands")
	}
}

func fixture(t *testing.T, root, script string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Join(root, "bin"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "package.json"), []byte(`{"name":"token-free-model"}`), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "bin/server.js"), []byte(script), 0600); err != nil {
		t.Fatal(err)
	}
}

func TestReadDocument(t *testing.T) {
	repo, work := t.TempDir(), t.TempDir()
	fixture(t, repo, "")
	t.Chdir(repo)
	t.Setenv("TOKEN_FREE_MODEL_HOME", work)
	var gateway Gateway
	write := func(dir, name, body string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0600); err != nil {
			t.Fatal(err)
		}
	}
	reject := func(kind string) {
		t.Helper()
		content, err := gateway.ReadDocument(kind)
		if err == nil || content != "" {
			t.Fatalf("unexpected document access via %q", kind)
		}
	}
	for key, file := range map[string]string{
		"privacy": "PRIVACY.md", "license": "LICENSE", "thirdParty": "THIRD_PARTY_NOTICES",
	} {
		write(work, file, "private configuration directory")
		reject(key)
		expected := "文档 " + file + "\n"
		write(repo, file, expected)
		if actual, err := gateway.ReadDocument(key); err != nil || actual != expected {
			t.Fatalf("failed to read bundled %s: %v", file, err)
		}
		reject(file)
	}
	write(repo, "other.txt", "not a document")
	for _, key := range []string{"", "PRIVACY", "license ", "other.txt", "bin/server.js", "package.json",
		"../LICENSE", "privacy/../../other.txt", "./PRIVACY.md", filepath.Join(repo, "other.txt")} {
		reject(key)
	}
	for _, path := range []string{"other.txt", filepath.Join(work, "LICENSE")} {
		if err := os.Remove(filepath.Join(repo, "LICENSE")); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(path, filepath.Join(repo, "LICENSE")); err != nil {
			t.Fatal(err)
		}
		reject("license")
	}
}

func TestDirectories(t *testing.T) {
	repo := t.TempDir()
	t.Setenv("HOME", t.TempDir())
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())
	t.Setenv("AppData", t.TempDir())
	contents := filepath.Join(repo, "dist", appName+".app", "Contents")
	exe := filepath.Join(contents, "MacOS", appName)
	gateway := filepath.Join(contents, "Resources/gateway")
	fixture(t, gateway, "")
	check := func(binary, cwd, home, code, config string) {
		t.Helper()
		root, work, err := directories(binary, cwd, home)
		if err != nil || root != code || work != config {
			t.Fatalf("paths = %q, %q, %v; want %q, %q", root, work, err, code, config)
		}
	}
	user, err := os.UserConfigDir()
	if err != nil {
		t.Fatal(err)
	}
	current := filepath.Join(user, "token-free-model")
	check(exe, "/", "", gateway, current)
	for _, name := range []string{"Open Free LLM", "TFM", "token-free-model"} {
		config := filepath.Join(user, name)
		if err := os.MkdirAll(config, 0700); err != nil {
			t.Fatal(err)
		}
		check(exe, "/", "", gateway, config)
	}
	check(exe, "/", "/my/config", gateway, "/my/config")
	fixture(t, repo, "")
	check(exe, "/", "", gateway, repo)
	check(exe, "/", "/my/config", gateway, "/my/config")
	check("/tmp/server", filepath.Join(repo, "desktop"), "", repo, repo)
	check("/tmp/server", repo, "/my/config", repo, "/my/config")
	if err := os.WriteFile(filepath.Join(repo, "package.json"), []byte(`{"name":"other"}`), 0600); err != nil {
		t.Fatal(err)
	}
	check(exe, repo, "", gateway, current)
}

func TestLegacyHome(t *testing.T) {
	repo := t.TempDir()
	fixture(t, repo, "")
	t.Chdir(repo)
	t.Setenv("TOKEN_FREE_MODEL_HOME", "")
	t.Setenv("TFM_HOME", "")
	for _, key := range []string{"OPEN_FREE_LLM_HOME", "TFM_HOME", "TOKEN_FREE_MODEL_HOME"} {
		config := t.TempDir()
		t.Setenv(key, config)
		if _, work, err := gatewayDirectories(); err != nil || work != config {
			t.Fatalf("%s home = %q, %v", key, work, err)
		}
	}
}

func TestRuntimeAndProxies(t *testing.T) {
	if !supported("node", "v22.15.0\n") || supported("node", "v22.14.1") || !supported("bun", "1.4.5") || supported("bun", "1.4.4") {
		t.Fatal("incorrect minimum runtime")
	}
	const config = "  HTTPSProxy : 127.0.0.1\n  HTTPSPort : 7897\n"
	if parseProxy(config+"  HTTPSEnable : 1\n") != "http://127.0.0.1:7897" || parseProxy(config+"  HTTPSEnable : 0\n") != "" {
		t.Fatal("incorrect system proxy")
	}
	t.Setenv("HTTPS_PROXY", "http://proxy.invalid")
	t.Setenv("no_proxy", "")
	t.Setenv("NO_PROXY", "private.invalid")
	env := proxyEnv(t.Context())
	if !slices.Contains(env, "NO_PROXY=private.invalid,127.0.0.1,localhost,::1") || !slices.Contains(env, "NODE_USE_ENV_PROXY=1") {
		t.Fatal("loopback addresses must bypass proxy")
	}
}

func TestGatewayPipe(t *testing.T) {
	// The fixture never opens a network socket and runs only in a temporary folder.
	repo, work := t.TempDir(), t.TempDir()
	fixture(t, repo, `
const send = (state) => console.log(JSON.stringify(state));
send({status:"ready", flag:process.argv[2], preloaded:!!process.env.TEST_DESKTOP_FILE,
  sources:[{provider:"openrouter",enabledModels:[],priceStatus:{
    checkedAt:1797300000123,expiresAt:1797300600123,reason:"免费资格待确认",
    disabled:[{id:"vendor/model:free",outputs:["text"],reason:"平台已开始收费"}]
  }}]});
console.log('ignore this');
send({status:200, message:"not a snapshot"});
process.stdin.on('data', (data) => {
  const command=data.toString();
  const query=/^history:(\d+):0:8640000000000000:2\n$/.exec(command);
  if (query) return send({status:"history-result",requestID:query[1],result:{count:75,page:2}});
  const clear=/^requests:(\d+):clear\n$/.exec(command);
  if (clear) return send({status:"requests-saved",requestID:clear[1]});
  send({status:"ready", command});
});
process.stdin.on('end', () => send({status:"error", message:"got EOF"}));
`)
	t.Chdir(repo)
	t.Setenv("TOKEN_FREE_MODEL_HOME", work)
	t.Setenv("HTTPS_PROXY", "http://proxy.invalid")
	t.Setenv("TEST_DESKTOP_FILE", "")
	if err := os.Unsetenv("TEST_DESKTOP_FILE"); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(work, ".env"), []byte("TEST_DESKTOP_FILE=loaded\n"), 0600); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	cmd, err := gatewayCommand(ctx)
	if err != nil {
		t.Fatal(err)
	}
	var g Gateway
	if g.CopyBaseURL() == nil || g.Refresh() == nil {
		t.Fatal("commands should be unavailable before startup")
	}
	done := make(chan error, 1)
	go func() { done <- g.run(cmd) }()
	wait := func(key, expected string) {
		t.Helper()
		timeout := time.After(5 * time.Second)
		for g.Snapshot()[key] != expected {
			select {
			case err := <-done:
				t.Fatal(err)
			case <-timeout:
				t.Fatalf("timed out waiting for %s", key)
			case <-time.After(10 * time.Millisecond):
			}
		}
	}
	wait("flag", "--desktop")
	if _, err := g.RequestHistory(10, 10, 0); err == nil {
		t.Fatal("invalid history range accepted")
	}
	report, err := g.RequestHistory(0, 8640000000000000, 2)
	if err != nil || report.(map[string]any)["count"] != float64(75) {
		t.Fatalf("history query failed: %v, %v", report, err)
	}
	if err := g.ClearRequests(); err != nil {
		t.Fatal(err)
	}
	if g.Snapshot()["preloaded"] != false {
		t.Fatal("runtime preloaded .env ahead of the shared workspace loader")
	}
	// The native bridge must retain price decisions from the private pipe,
	// including large epoch timestamps, even when no model is enabled.
	source := g.Snapshot()["sources"].([]any)[0].(map[string]any)
	price := source["priceStatus"].(map[string]any)
	model := price["disabled"].([]any)[0].(map[string]any)
	if len(source["enabledModels"].([]any)) != 0 || price["checkedAt"] != float64(1797300000123) ||
		price["expiresAt"] != float64(1797300600123) || price["reason"] != "免费资格待确认" ||
		model["id"] != "vendor/model:free" || model["reason"] != "平台已开始收费" ||
		model["outputs"].([]any)[0] != "text" {
		t.Fatal("price status did not survive the desktop bridge")
	}
	if err := g.Refresh(); err != nil {
		t.Fatal(err)
	}
	wait("command", "refresh\n")
	cancel()
	select {
	case <-done:
		if g.Snapshot()["message"] != "got EOF" || g.Refresh() == nil {
			t.Fatal("gateway should exit on EOF")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("gateway did not shut down")
	}
}
