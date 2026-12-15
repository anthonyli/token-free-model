package main

import (
	"errors"
	"maps"
	"os"
	"path/filepath"
	"testing"
	"testing/synctest"
)

func TestMagpieRecoverOnlyMissingCustomGroups(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("XDG_CONFIG_HOME", dir)
	if err := os.Mkdir(filepath.Join(dir, "magpie"), 0700); err != nil {
		t.Fatal(err)
	}
	const config = `{"providers":[{"id":"token-free-model","chat":"http://127.0.0.1:3426/v1",
		"models":["auto","group/chat","group/已有","manual/m"],
		"pickedFrom":["auto","group/chat","group/已有","group/未勾选","manual/m"]}]}`
	if err := os.WriteFile(filepath.Join(dir, "magpie", "providers.json"), []byte(config), 0600); err != nil {
		t.Fatal(err)
	}
	var calls []map[string]bool
	g := &Gateway{magpie: &magpieGroupSync{apply: func(_ string, changes map[string]bool) error {
		calls = append(calls, maps.Clone(changes))
		return nil
	}}}
	state := magpieQueueSnapshot("已有", "未勾选", "reasoning-copy")
	for key, value := range map[string]any{"localNoKey": false, "groupsReadOnly": true, "baseURL": "http://127.0.0.1:3427/v1"} {
		other := maps.Clone(state)
		other[key] = value
		g.recoverMagpieGroups(other)
		g.magpie.worker.Wait()
	}
	g.recoverMagpieGroups(state)
	g.magpie.worker.Wait()
	if len(calls) != 1 || !maps.Equal(calls[0], map[string]bool{"group/reasoning-copy": true}) {
		t.Fatalf("unexpected recovery edits %v", calls)
	}
}

func magpieQueueSnapshot(names ...string) map[string]any {
	groups := make(map[string]any)
	for _, name := range names {
		groups[name] = []any{"local/a", "local/b"}
	}
	return map[string]any{
		"status": "ready", "localNoKey": true, "baseURL": "http://127.0.0.1:3426/v1",
		"groups": groups,
	}
}

func TestMagpieQueueRequiresAcknowledgedSave(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		commands := make(groupCommands)
		var calls []map[string]bool
		g := &Gateway{stdin: commands, last: magpieQueueSnapshot("旧"), magpie: &magpieGroupSync{
			apply: func(address string, changes map[string]bool) error {
				if address != "http://127.0.0.1:3426/v1" {
					t.Errorf("unexpected address %q", address)
				}
				calls = append(calls, maps.Clone(changes))
				return nil
			},
		}}
		save := func(id string, reply error) {
			t.Helper()
			done := make(chan error, 1)
			go func() { done <- g.SaveGroups(`{"新":["local/a","local/b"]}`) }()
			<-commands
			// A snapshot update alone is not an acknowledgement.
			g.publish(magpieQueueSnapshot("新"))
			g.finishSettings("groups", id, reply)
			if err := <-done; !errors.Is(err, reply) {
				t.Fatalf("save returned %v, want %v", err, reply)
			}
			g.magpie.worker.Wait()
		}
		save("1", settingsRejected("rejected"))
		if len(calls) != 0 {
			t.Fatalf("rejected save synced %v", calls)
		}
		g.publish(magpieQueueSnapshot("旧"))
		save("2", nil)
		if len(calls) != 1 || !maps.Equal(calls[0], map[string]bool{"group/旧": false, "group/新": true}) {
			t.Fatalf("rename synced %v", calls)
		}
	})
}

func TestMagpieQueueSkipsUnrelatedChanges(t *testing.T) {
	g := &Gateway{magpie: &magpieGroupSync{apply: func(_ string, changes map[string]bool) error {
		t.Errorf("unexpected sync %v", changes)
		return nil
	}}}
	before := magpieQueueSnapshot("写作", "code")
	after := magpieQueueSnapshot("写作")
	after["groups"].(map[string]any)["写作"] = []any{"local/b", "local/a"}
	after["builtinGroups"] = []any{map[string]any{"id": "group/code", "members": []any{}}}
	g.queueMagpieGroups(before, after)
	for key, value := range map[string]any{"status": "starting", "localNoKey": false, "baseURL": "http://127.0.0.1:3427/v1"} {
		other := magpieQueueSnapshot("新")
		other[key] = value
		g.queueMagpieGroups(before, other)
		g.queueMagpieGroups(other, before)
	}
	g.magpie.worker.Wait()
}

func TestMagpieQueueKeepsLatestEditsOnRetry(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var calls []map[string]bool
		release := make(chan struct{})
		g := &Gateway{last: magpieQueueSnapshot("旧", "临时"), magpie: &magpieGroupSync{
			apply: func(_ string, changes map[string]bool) error {
				calls = append(calls, maps.Clone(changes))
				if len(calls) == 1 {
					<-release
				}
				if len(calls) <= 2 {
					return errors.New("offline")
				}
				return nil
			},
		}}
		edit := func(names ...string) {
			before, after := g.Snapshot(), magpieQueueSnapshot(names...)
			g.publish(after)
			g.queueMagpieGroups(before, after)
		}
		edit("中间", "临时")
		synctest.Wait()
		edit("最终", "临时")
		edit("最终")
		synctest.Wait()
		if len(calls) != 1 || g.Snapshot()["magpieGroupSync"] != "syncing" {
			t.Errorf("edits did not queue behind the first sync: %v", calls)
		}
		close(release)
		g.magpie.worker.Wait()
		want := map[string]bool{"group/旧": false, "group/中间": false, "group/临时": false, "group/最终": true}
		if len(calls) != 2 || !maps.Equal(calls[1], want) || g.Snapshot()["magpieGroupSync"] != "failed" {
			t.Fatalf("failed batches = %v, want latest edits %v", calls, want)
		}
		saved := g.last
		locked := maps.Clone(saved)
		locked["localNoKey"] = false
		g.publish(locked)
		if err := g.RetryMagpieGroups(); err == nil {
			t.Fatal("retried against a gateway requiring a key")
		}
		g.publish(saved)
		if err := g.RetryMagpieGroups(); err != nil {
			t.Fatal(err)
		}
		g.magpie.worker.Wait()
		if _, pending := g.Snapshot()["magpieGroupSync"]; pending || len(calls) != 3 || !maps.Equal(calls[2], want) {
			t.Fatalf("retry did not finish with the latest edits: %v", calls)
		}
	})
}
