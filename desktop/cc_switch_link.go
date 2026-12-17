package main

import (
	"encoding/base64"
	"errors"
	"net/url"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"
)

func ccSwitchImportURL(state map[string]any, app, model, name string) (string, error) {
	target := ccSwitchApp(state, app)
	format := target.format
	if format == "" {
		return "", errors.New("不支持的 CC Switch 应用")
	}
	address, err := ccSwitchAddress(state)
	if err != nil {
		return "", err
	}
	for _, value := range []string{model, name} {
		// OpenCode treats file and environment references as substitutions.
		if value == "" || strings.TrimSpace(value) != value || !utf8.ValidString(value) ||
			strings.IndexFunc(value, func(r rune) bool { return !unicode.IsPrint(r) }) >= 0 ||
			strings.Contains(value, "${") || strings.Contains(value, "{env:") || strings.Contains(value, "{file:") {
			return "", errors.New("模型或供应商名称无效")
		}
	}

	switch {
	case format == "anthropic" || app == "agy":
		address = strings.TrimSuffix(address, "/v1")
	case app == "workbuddy":
		address += "/chat/completions"
	}
	params := url.Values{
		"resource":  {"provider"},
		"app":       {app},
		"name":      {name},
		"homepage":  {"https://github.com/anthonyli/token-free-model"},
		"endpoint":  {address},
		"apiFormat": {format},
		"apiKey":    {"tf-cc"}, // Public marker for the local, keyless gateway.
		"model":     {model},
		"enabled":   {strconv.FormatBool(target.additive)},
	}
	switch app {
	case "claude":
		// Desktop maps missing tiers to model. Claude Code needs explicit aliases.
		for _, tier := range []string{"haikuModel", "sonnetModel", "opusModel", "fableModel"} {
			params.Set(tier, model)
		}
		const config = `{"env":{"CLAUDE_CODE_DISABLE_THINKING":"1","ENABLE_TOOL_SEARCH":"false"}}`
		params.Set("configFormat", "json")
		params.Set("config", base64.StdEncoding.EncodeToString([]byte(config)))
	case "codex":
		// Supplying a config also avoids CC Switch's default high reasoning effort.
		params.Set("configFormat", "toml")
		params.Set("config", base64.StdEncoding.EncodeToString([]byte(`web_search = "disabled"`)))
	}
	return "ccswitch://v1/import?" + params.Encode(), nil
}
