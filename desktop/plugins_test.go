package main

import (
	"context"
	"errors"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"testing/synctest"
	"time"
)

func TestPluginInput(t *testing.T) {
	var out strings.Builder
	g := &Gateway{stdin: &out}
	if _, err := g.PluginAction(`{"op":"list"}`); err == nil {
		t.Fatal("commands allowed before startup")
	}
	g.publish(map[string]any{"status": "ready"})
	for _, raw := range []string{"", "{", "null", "[]", "{}", `{"op":true}`, `{"op":"run"}`,
		`{"op":"list"}{}`, "{\"op\":\"list\"\n}", "{\"op\":\"list\"}\rrefresh",
		"{\"op\":\"list\",\"id\":\"\xff\"}", `{"op":"list"}` + strings.Repeat(" ", 64<<10),
		`{"op":"authorize","method":0}`, `{"op":"authorize","id":"demo"}`, `{"op":"authorize","id":"","method":0}`,
		`{"op":"authorize","id":"bad/path","method":0}`, `{"op":"authorize","id":"demo","method":-1}`,
		`{"op":"authorize","id":"demo","method":"2"}`, `{"op":"authorize","id":"demo","method":null}`,
		`{"op":"authorize","id":"demo","method":1.5}`, `{"op":"authorize","id":"demo","method":0,"key":"secret"}`,
		`{"op":"authorize","id":"demo","method":0,"url":"https://example.invalid"}`,
		`{"op":"begin","id":"demo"}`, `{"op":"begin","id":"demo","url":"https://example.invalid"}`,
		`{"op":"begin","id":"demo","method":0,"link":"https://example.invalid"}`} {
		if _, err := g.PluginAction(raw); err == nil {
			t.Fatal("accepted malformed command")
		}
	}
	if out.Len() != 0 {
		t.Fatal("invalid command reached child process")
	}
	if pluginDeadline("authorize") != 90*time.Second {
		t.Fatal("keyless login must allow the gateway to finish")
	}
	for _, op := range []string{"list", "search", "discover", "resolve", "install", "remove", "inspect", "save", "delete", "begin", "finish", "cancel", "logout"} {
		if pluginDeadline(op) == 0 {
			t.Fatalf("missing command %s", op)
		}
	}
	if runtime.GOOS == "windows" {
		path := filepath.SplitList(gatewayPath(`C:\TF\runtime\node.exe`, `C:\Tools;relative;D:\Tools`))
		if !slices.Equal(path, []string{`C:\TF\runtime`, `C:\Tools`, `D:\Tools`}) {
			t.Fatal(path)
		}
		return
	}
	path := filepath.SplitList(gatewayPath("/custom/bin/node", "/usr/bin:/bin"))
	if path[0] != "/custom/bin" || !slices.Contains(path, "/opt/homebrew/bin") || !slices.Contains(path, "/usr/local/bin") || !slices.Contains(path, "/usr/bin") {
		t.Fatal("runtime PATH not configured for npm")
	}
}

func TestPluginLoginURL(t *testing.T) {
	for _, link := range []string{"https://example.invalid/login?scope=a%20b", "http://localhost:2000", "http://127.0.0.1:987/login", "http://[::1]/"} {
		if !validPluginLoginURL(link) {
			t.Fatalf("refused valid URL %q", link)
		}
	}
	for _, link := range []string{"", "https:", "https:///login", "-a", "file:///tmp/abc", "custom://plugin", "javascript:alert()",
		"http://example.invalid", "http://localhost.evil.invalid", "http://127.0.0.1@evil.invalid", "http://evil.invalid@127.0.0.1",
		"https://user:pass@example.invalid", "https://a.invalid:70000", "https://example.invalid:0", "https://a.invalid\\b",
		"https://a.invalid\r\nbad", "http://[::2]/", "http://0.0.0.0/", "https://example.invalid/" + strings.Repeat("x", 16<<10)} {
		if validPluginLoginURL(link) {
			t.Fatal("accepted unsafe login URL")
		}
	}
}

func TestPluginConcurrentLoginAndCancel(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		commands := make(groupCommands)
		g := &Gateway{stdin: commands, last: map[string]any{"status": "ready"}}
		request := func(raw string) <-chan error {
			result := make(chan error, 1)
			go func() {
				_, err := g.PluginAction(raw)
				result <- err
			}()
			return result
		}
		finish := request(`{ "op" : "finish", "id" : "demo" }`)
		if line := <-commands; line != "plugin:1:{\"id\":\"demo\",\"op\":\"finish\"}\n" {
			t.Fatal("wrong IPC format")
		}
		time.Sleep(4 * time.Minute)
		cancel := request(`{"op":"cancel","id":"demo"}`)
		if line := <-commands; !strings.HasPrefix(line, "plugin:2:") {
			t.Fatal("cancel reused request ID")
		}
		g.finishCall("2", gatewayReply{result: map[string]any{}})
		g.finishCall("1", gatewayReply{err: errors.New("已取消")})
		if err := <-cancel; err != nil {
			t.Fatal(err)
		}
		if err := <-finish; err == nil || err.Error() != "已取消" {
			t.Fatalf("wrong login reply %v", err)
		}
		// A stalled write cannot indefinitely block IPC. Late replies are
		// dropped even when a new action of the same type has started.
		timeout := request(`{"op":"list"}`)
		if err := <-timeout; err == nil || !strings.Contains(err.Error(), "超时") {
			t.Fatal("missing plugin timeout")
		}
		<-commands
		retry := request(`{"op":"list"}`)
		<-commands
		g.finishCall("3", gatewayReply{err: errors.New("旧请求")})
		g.finishCall("4", gatewayReply{result: []any{}})
		if err := <-retry; err != nil {
			t.Fatal(err)
		}
		if len(g.pendingCalls) != 0 {
			t.Fatal("plugin waiters leaked")
		}
	})
}

func TestPluginGatewayPipe(t *testing.T) {
	repo := t.TempDir()
	fixture(t, repo, `
const send = (state) => console.log(JSON.stringify(state));
send({status:"ready"});
require("node:readline").createInterface({input:process.stdin}).on("line", (line) => {
  const [, requestID, raw] = /^plugin:(\d+):(.*)$/.exec(line);
  const {op,id,method} = JSON.parse(raw);
  const done = result => send({status:"plugin-result", requestID, result});
  if (op === "list") return done([{name:"demo"}]);
  if (op === "authorize" && method === 2) {
    if (id === "plugin-demo") return done({url:"https://example.invalid/login",method:"auto",key:"sensitive"});
    if (id === "bad") return send({status:"plugin-error",requestID,message:"sensitive"});
    return done({});
  }
  if (op === "begin") return done({
    url:id.startsWith("bad") ? "data:text/plain,no" : "https://example.invalid/login",
    method:id === "auto" ? "auto" : "code", instructions:"登录", extra:"sensitive",
    manual:id === "string" ? "true" : method === 1 ? true : undefined
  });
  if (op === "cancel") {send({status:"ready", cancelled:id}); return done({})}
  if (op === "inspect") return done("bad");
  if (op === "remove") return process.exit(0);
  send({status:"plugin-error", requestID, message:"配置无效"});
});
`)
	t.Chdir(repo)
	t.Setenv("TOKEN_FREE_MODEL_HOME", t.TempDir())
	t.Setenv("HTTPS_PROXY", "http://proxy.invalid")
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	cmd, err := gatewayCommand(ctx)
	if err != nil {
		t.Fatal(err)
	}
	var g Gateway
	done := make(chan error, 1)
	go func() { done <- g.run(cmd) }()
	timeout := time.After(5 * time.Second)
	for g.Snapshot()["status"] != "ready" {
		select {
		case err := <-done:
			t.Fatal(err)
		case <-timeout:
			t.Fatal("gateway did not start")
		case <-time.After(10 * time.Millisecond):
		}
	}
	if list, err := g.PluginAction(`{"op":"list"}`); err != nil || list != `[{"name":"demo"}]` {
		t.Fatal("list response lost")
	}
	if _, err := g.PluginAction(`{"op":"inspect"}`); err == nil {
		t.Fatal("bad response accepted")
	}
	if _, err := g.PluginAction(`{"op":"save"}`); err == nil || err.Error() != "配置无效" {
		t.Fatal("missing validation error")
	}
	opened := ""
	open := func(link string) error { opened = link; return nil }
	for _, id := range []string{"demo", "plugin-demo"} {
		reply, err := g.pluginAction(`{"op":"authorize","id":"`+id+`","method":2}`, open)
		if err != nil || reply != "{}" || opened != "" || len(g.Snapshot()) != 1 {
			t.Fatal("keyless login did not return a private acknowledgement")
		}
	}
	if reply, err := g.pluginAction(`{"op":"authorize","id":"bad","method":2}`, open); err == nil ||
		strings.Contains(err.Error(), "sensitive") || reply != "" || opened != "" || len(g.Snapshot()) != 1 {
		t.Fatal("keyless login failure exposed plugin data or opened a browser")
	}
	const login = `{"op":"begin","id":"demo","method":0}`
	body, err := g.pluginAction(login, open)
	if err != nil || opened != "https://example.invalid/login" || body != `{"instructions":"登录","method":"code"}` {
		t.Fatal("login did not open URL or leaked login-only fields")
	}
	opened = ""
	body, err = g.pluginAction(`{"op":"begin","id":"demo","method":1}`, open)
	if err != nil || opened != "" || body != `{"instructions":"登录","manualURL":"https://example.invalid/login","method":"code"}` {
		t.Fatal("manual login should show the validated URL only in the login dialog")
	}
	for id, method := range map[string]string{"auto": "auto", "string": "code"} {
		opened = ""
		body, err = g.pluginAction(`{"op":"begin","id":"`+id+`","method":1}`, open)
		if err != nil || opened != "https://example.invalid/login" || body != `{"instructions":"登录","method":"`+method+`"}` {
			t.Fatal("manual login requires a code callback and a boolean flag")
		}
	}
	if len(g.Snapshot()) != 1 {
		t.Fatal("published plugin data to snapshot")
	}
	opened = ""
	if reply, err := g.pluginAction(`{"op":"begin","id":"bad-manual","method":1}`, open); err == nil ||
		reply != "" || opened != "" || g.Snapshot()["cancelled"] != "bad-manual" {
		t.Fatal("unsafe manual login URL was exposed or session was not cancelled")
	}
	if _, err := g.pluginAction(`{"op":"begin","id":"bad","method":0}`, open); err == nil || opened != "" || g.Snapshot()["cancelled"] != "bad" {
		t.Fatal("unsafe link handling failed")
	}
	if _, err := g.pluginAction(login, func(string) error { return errors.New("no browser") }); err == nil || g.Snapshot()["cancelled"] != "demo" {
		t.Fatal("login session retained after browser failure")
	}
	if _, err := g.PluginAction(`{"op":"remove"}`); err == nil || !strings.Contains(err.Error(), "退出") {
		t.Fatal("gateway exit did not release plugin request")
	}
	<-done
	if _, err := g.PluginAction(`{"op":"list"}`); err == nil {
		t.Fatal("command allowed after gateway exit")
	}
}
