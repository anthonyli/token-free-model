package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
)

type ccSwitchTarget struct {
	format   string
	additive bool
}

// Resolve against the private gateway snapshot, never an ID or protocol
// supplied by the WebView alone. The same catalog validates saved routes.
func ccSwitchApp(state map[string]any, id string) ccSwitchTarget {
	apps, _ := state["ccSwitchApps"].([]any)
	for _, row := range apps {
		app, _ := row.(map[string]any)
		if app["id"] == id {
			format, _ := app["format"].(string)
			additive, _ := app["additive"].(bool)
			return ccSwitchTarget{format: format, additive: additive}
		}
	}
	return ccSwitchTarget{}
}

type ccSwitchPreferences struct {
	Order   []string        `json:"appOrder"`
	Visible map[string]bool `json:"visibleApps"`
}

// Read only when opening the picker. Keep credentials, paths and unknown
// settings out of snapshots and the WebView. Missing preferences are normal.
func readCCSwitchPreferences(home string) ccSwitchPreferences {
	if home == "" {
		return ccSwitchPreferences{}
	}
	root, err := os.OpenRoot(filepath.Join(home, ".cc-switch"))
	if err != nil {
		return ccSwitchPreferences{}
	}
	defer root.Close()
	info, err := root.Lstat("settings.json")
	if err != nil || !info.Mode().IsRegular() || info.Size() > 1<<20 {
		return ccSwitchPreferences{}
	}
	raw, err := root.ReadFile("settings.json")
	var prefs ccSwitchPreferences
	if err != nil || json.Unmarshal(raw, &prefs) != nil {
		return ccSwitchPreferences{}
	}
	return prefs
}

func (g *Gateway) CCSwitchApps() []string {
	home, _ := os.UserHomeDir()
	return ccSwitchAppIDs(g.Snapshot(), readCCSwitchPreferences(home))
}

func ccSwitchAppIDs(state map[string]any, prefs ccSwitchPreferences) []string {
	defaults, _ := state["ccSwitchOrder"].([]any)
	order := make([]string, 0, len(defaults))
	for _, id := range prefs.Order {
		if slices.Contains(defaults, any(id)) && !slices.Contains(order, id) {
			order = append(order, id)
		}
	}
	// New apps follow their default predecessor, even if that predecessor
	// will be hidden or unsupported. Filter only after restoring the order.
	after := 0
	for _, item := range defaults {
		id, _ := item.(string)
		if i := slices.Index(order, id); i >= 0 {
			after = i + 1
		} else {
			order = slices.Insert(order, after, id)
			after++
		}
	}
	return slices.DeleteFunc(order, func(id string) bool {
		visible, set := prefs.Visible[id]
		if id == "claude-desktop" && !set {
			visible, set = prefs.Visible["claudeDesktop"]
			if !set {
				visible, set = prefs.Visible["claude_desktop"]
			}
		}
		return set && !visible || ccSwitchApp(state, id).format == ""
	})
}
