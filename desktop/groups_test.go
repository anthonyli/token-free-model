package main

import (
	"context"
	"errors"
	"strings"
	"testing"
	"testing/synctest"
	"time"
)

func TestGroupControls(t *testing.T) {
	var commands strings.Builder
	g := &Gateway{stdin: &commands}
	const id = "写作-1"
	if g.SaveGroups("{}") == nil || g.CopyGroupName(id) == nil {
		t.Fatal("commands allowed before startup")
	}
	g.publish(map[string]any{"status": "ready", "groupsReadOnly": true,
		"groups": map[string]any{id: []any{"provider/one"}}})
	if g.SaveGroups("{}") == nil {
		t.Fatal("changed externally managed groups")
	}
	if name, err := groupModelName(g.Snapshot(), id); err != nil || name != "group/"+id {
		t.Fatalf("copy target = %q, %v", name, err)
	}
	for _, bad := range []string{"", "unknown", "group/" + id, id + "\nrefresh"} {
		if _, err := groupModelName(g.Snapshot(), bad); err == nil {
			t.Fatalf("accepted group %q", bad)
		}
	}
	g.publish(map[string]any{"status": "ready"})
	for _, bad := range []string{"", "null", "[]", "{", "{}\r", "{\n}", "{}\nrefresh",
		"{\"x\":\"\xff\"}", "{}" + strings.Repeat(" ", (256<<10)-1)} {
		if g.SaveGroups(bad) == nil {
			t.Fatal("accepted malformed or oversized command")
		}
	}
	if commands.Len() != 0 {
		t.Fatal("invalid command reached the child")
	}
}

type groupCommands chan string

func TestCopyGroupModelIDs(t *testing.T) {
	state := map[string]any{
		"status": "ready",
		"groups": map[string]any{"auto": []any{"a/m"}, "chat": []any{"a/n"}},
		"builtinGroups": []any{
			map[string]any{"id": "auto", "members": []any{"a/m"}},
			map[string]any{"id": "group/builtin/chat", "members": []any{"a/m"}},
			map[string]any{"id": "group/code", "members": []any{}},
		},
	}
	for _, id := range []string{"auto", "group/auto", "group/chat", "group/builtin/chat"} {
		if got, err := groupModelName(state, id); err != nil || got != id {
			t.Errorf("copy %q = %q, %v", id, got, err)
		}
	}
	for _, id := range []string{"chat", "group/code", "group/missing", "auto\nrefresh", "a/m"} {
		if _, err := groupModelName(state, id); err == nil {
			t.Errorf("unexpected copy %q", id)
		}
	}
}

func (c groupCommands) Write(p []byte) (int, error) {
	c <- string(p)
	return len(p), nil
}

func TestGroupSaveTimeoutAndConcurrentEdits(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		commands := make(groupCommands)
		g := &Gateway{stdin: commands, last: map[string]any{"status": "ready"}}
		// A stalled writer must not hold the settings lock forever.
		if err := g.SaveGroups("{}"); err == nil || !strings.Contains(err.Error(), "超时") {
			t.Fatalf("expected timeout, got %v", err)
		}
		if line := <-commands; line != "groups:1:{}\n" {
			t.Fatalf("unexpected command %q", line)
		}
		result := make(chan error, 1)
		go func() { result <- g.SaveGroups("{}") }()
		if line := <-commands; line != "groups:2:{}\n" {
			t.Fatalf("unexpected retry %q", line)
		}
		if g.SaveGroups("{}") == nil {
			t.Fatal("concurrent edit accepted")
		}
		g.finishSettings("groups", "1", nil)
		g.finishSettings("provider", "2", nil)
		rejected := errors.New("second edit failed")
		g.finishSettings("groups", "2", rejected)
		if err := <-result; !errors.Is(err, rejected) {
			t.Fatalf("late confirmation applied to new edit: %v", err)
		}
	})
}

func TestGroupGatewayPipe(t *testing.T) {
	repo := t.TempDir()
	fixture(t, repo, `
const send = (state) => console.log(JSON.stringify(state));
send({status:"ready", groups:{}});
require("node:readline").createInterface({input:process.stdin}).on("line", (line) => {
  const [, requestID, raw] = /^groups:(\d+):(.*)$/.exec(line);
  const groups = JSON.parse(raw);
  if (groups.exit) process.exit(0);
  if (groups.bad) return send({status:"groups-error", requestID, message:"成员无效"});
  send({status:"ready", groups});
  send({status:"groups-saved", requestID});
});
`)
	t.Chdir(repo)
	t.Setenv("TOKEN_FREE_MODEL_HOME", t.TempDir())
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
	if err := g.SaveGroups(`{"搜索":["provider/model:free"]}`); err != nil {
		t.Fatal(err)
	}
	if _, err := groupModelName(g.Snapshot(), "搜索"); err != nil {
		t.Fatal("success returned before publishing snapshot")
	}
	if err := g.SaveGroups(`{"bad":[]}`); err == nil || err.Error() != "成员无效" {
		t.Fatalf("missing child validation error: %v", err)
	}
	if _, err := groupModelName(g.Snapshot(), "搜索"); err != nil {
		t.Fatal("rejection replaced last ready snapshot")
	}
	if err := g.SaveGroups(`{"exit":[]}`); err == nil || !strings.Contains(err.Error(), "退出") {
		t.Fatalf("did not detect child exit: %v", err)
	}
	<-done
	if g.SaveGroups("{}") == nil {
		t.Fatal("save accepted after child exit")
	}
}
