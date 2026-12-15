package main

import (
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"os"
	"regexp"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

const modelChecksFile = "model-checks.local.json"

var (
	errModelChecks = errors.New("无法读取本机模型实测报告，请检查文件和目录权限")
	checkModelID   = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{0,63}/[^/].*$`)
)

// Only these fields may reach the WebView. Never pass along raw responses,
// request headers, download links or other metadata from the report.
type modelCheck struct {
	Model     string  `json:"model"`
	Type      string  `json:"type"`
	Status    string  `json:"status"`
	Reason    string  `json:"reason"`
	CheckedAt string  `json:"checkedAt"`
	MS        float64 `json:"ms"`
}

func (c modelCheck) valid() bool {
	switch c.Type {
	case "text", "image", "video", "audio":
	default:
		return false
	}
	switch c.Status {
	case "ok", "failed", "skipped", "pending":
	default:
		return false
	}
	_, err := time.Parse(time.RFC3339, c.CheckedAt)
	return err == nil && c.MS >= 0 && c.MS <= 1<<53-1 &&
		checkModelID.MatchString(c.Model) && len(c.Model) <= 64+1+512 &&
		strings.IndexFunc(c.Model, unicode.IsSpace) < 0 && strings.IndexFunc(c.Model, unicode.IsControl) < 0 &&
		utf8.RuneCountInString(c.Reason) <= 512 && strings.IndexFunc(c.Reason, unicode.IsControl) < 0
}

// ModelChecks reads a snapshot only. Opening a model list never runs a probe
// or sends a request to the gateway or a provider.
func (g *Gateway) ModelChecks() (string, error) {
	const empty = `{"version":1,"checks":[]}`
	const limit = 1 << 20
	_, work, err := gatewayDirectories()
	if err != nil {
		return "", errModelChecks
	}
	dir, err := providerDir(work, false)
	if err != nil {
		return "", errModelChecks
	}
	if dir == nil {
		return empty, nil
	}
	defer dir.Close()
	info, err := dir.Lstat(modelChecksFile)
	if errors.Is(err, fs.ErrNotExist) {
		return empty, nil
	}
	if err != nil || !info.Mode().IsRegular() || info.Size() > limit {
		return "", errModelChecks
	}
	f, err := dir.Open(modelChecksFile)
	if err != nil {
		return "", errModelChecks
	}
	defer f.Close()
	if opened, e := f.Stat(); e != nil || !os.SameFile(info, opened) {
		return "", errModelChecks
	}
	body, err := io.ReadAll(io.LimitReader(f, limit+1))
	var report struct {
		Version int               `json:"version"`
		Checks  []json.RawMessage `json:"checks"`
	}
	if err != nil || len(body) > limit || !utf8.Valid(body) || json.Unmarshal(body, &report) != nil || report.Version != 1 || report.Checks == nil {
		return "", errModelChecks
	}
	checks := make([]modelCheck, 0, len(report.Checks))
	for _, raw := range report.Checks {
		var check modelCheck
		if json.Unmarshal(raw, &check) == nil && check.valid() {
			checks = append(checks, check)
		}
	}
	filtered, err := json.Marshal(map[string]any{"version": 1, "checks": checks})
	return string(filtered), err
}
