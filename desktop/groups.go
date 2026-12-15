package main

import (
	"encoding/json"
	"errors"
	"strings"
	"unicode/utf8"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/transfer"
)

func (g *Gateway) SaveGroups(raw string) error {
	if len(raw) > 256<<10 {
		return errors.New("路由分组配置过大")
	}
	if strings.ContainsAny(raw, "\r\n") || !utf8.ValidString(raw) ||
		!strings.HasPrefix(strings.TrimSpace(raw), "{") || !json.Valid([]byte(raw)) {
		return errors.New("路由分组配置格式无效")
	}
	// Don't race a provider edit, an update, or another group edit.
	if !g.settingsMu.TryLock() {
		return errors.New("正在处理其他设置，请稍后重试")
	}
	defer g.settingsMu.Unlock()
	before := g.Snapshot()
	if err := g.sendSettings("groups", raw); err != nil {
		return err
	}
	// The gateway publishes its validated snapshot before acknowledging a save.
	g.queueMagpieGroups(before, g.Snapshot())
	return nil
}

func groupModelName(state map[string]any, id string) (string, error) {
	if state["status"] != "ready" || id == "" || strings.ContainsAny(id, "\r\n") {
		return "", errors.New("当前分组不可用")
	}
	groups, _ := state["groups"].(map[string]any)
	if builtins, ok := state["builtinGroups"].([]any); ok {
		// Full model IDs distinguish auto from a user-created group/auto.
		for _, item := range builtins {
			group, _ := item.(map[string]any)
			members, _ := group["members"].([]any)
			if group["id"] == id && len(members) > 0 {
				return id, nil
			}
		}
		if name, found := strings.CutPrefix(id, "group/"); found {
			if _, exists := groups[name]; exists {
				return id, nil
			}
		}
	} else if _, ok := groups[id]; ok && !strings.Contains(id, "/") {
		return "group/" + id, nil
	}
	return "", errors.New("当前分组不可用")
}

func (g *Gateway) CopyGroupName(id string) error {
	name, err := groupModelName(g.Snapshot(), id)
	if err != nil {
		return err
	}
	return mygo.Clipboard.Write(transfer.TextData(name))
}
