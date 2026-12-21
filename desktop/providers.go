package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"time"
	"unicode"
)

// These IDs and flags match the desktop presets in src/presets.js. URLs and
// environment variable names cannot be supplied by the WebView.
var providerURLs = map[string]string{
	"scaledown":        "https://scaledown.ai/auth",
	"rime":             "https://app.rime.ai/tokens/",
	"elevenlabs":       "https://elevenlabs.io/app/developers/api-keys",
	"bilibili":         "https://index-translate.bilibili.com/",
	"moss":             "https://platform.moss.cn/app/api-keys/",
	"mimo":             "https://mimo.mi.com/platform/console/api-keys",
	"agnes-cn":         "https://www.agnes-ai.cn/",
	"dashscope":        "https://bailian.console.aliyun.com/",
	"tokenhub":         "https://console.cloud.tencent.com/tokenhub",
	"antling":          "https://developer.ant-ling.com/",
	"ucloud":           "https://console.ucloud.cn/modelverse/",
	"teleai":           "https://console.teleai.com.cn/",
	"vlmrun":           "https://app.vlm.run/",
	"cloudflare":       "https://dash.cloudflare.com/?to=/:account/ai/workers-ai",
	"fortytwo":         "https://platform.fortytwo.network/",
	"qiniu":            "https://portal.qiniu.com/ai-inference/api-key",
	"dots":             "https://dots.ai/platform/apikeys",
	"modelbest":        "https://platform.modelbest.cn/console/keys",
	"unisound":         "https://maas.unisound.com/admin/subscript",
	"siliconflow-free": "https://cloud.siliconflow.cn/account/ak",
	"openrouter":       "https://openrouter.ai/settings/keys",
	"agnes":            "https://platform.agnes-ai.com/",
	"nvidia":           "https://build.nvidia.com/settings/api-keys",
	"ark":              "https://console.volcengine.com/ark/region:cn-beijing/apiKey",
	"groq":             "https://console.groq.com/keys",
	"gemini":           "https://aistudio.google.com/apikey",
	"siliconflow":      "https://cloud.siliconflow.cn/account/ak",
	"modelscope":       "https://modelscope.cn/my/myaccesstoken",
}

func (g *Gateway) OpenProvider(id string) error {
	link, ok := providerURLs[id]
	if !ok {
		return errors.New("未知供应商")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if exec.CommandContext(ctx, "/usr/bin/open", link).Run() != nil {
		return errors.New("无法打开供应商网站")
	}
	return nil
}

type providerEntry struct {
	Key       string `json:"key"`
	Models    string `json:"models,omitempty"`
	Daily     string `json:"daily,omitempty"`
	AccountID string `json:"accountId,omitempty"`
}

func needsBudget(id string) bool {
	switch id {
	case "scaledown", "rime", "elevenlabs", "bilibili", "moss", "mimo", "openrouter", "agnes", "agnes-cn", "nvidia", "cloudflare", "fortytwo", "qiniu", "modelbest", "dots", "unisound", "siliconflow-free":
		return false
	}
	return true
}

func providerPrefix(id string) string {
	return strings.ToUpper(strings.ReplaceAll(id, "-", "_"))
}

func needsOptIn(id string) bool {
	switch id {
	case "openrouter", "agnes", "agnes-cn", "gemini", "groq", "modelscope", "siliconflow":
		return false
	}
	return true
}

func normalizeEntry(id string, p providerEntry) (providerEntry, error) {
	if _, ok := providerURLs[id]; !ok {
		return providerEntry{}, errors.New("未知供应商")
	}
	if id == "bilibili" {
		if p != (providerEntry{}) {
			return providerEntry{}, errors.New("免密钥翻译不接受密钥或其他配置")
		}
		return p, nil
	}
	p.Key = strings.TrimSpace(p.Key)
	if p.Key == "" || len(p.Key) > 4096 || strings.IndexFunc(p.Key, func(c rune) bool { return c < 33 || c > 126 }) >= 0 {
		return providerEntry{}, errors.New("请填写不含空格或换行的 API Key")
	}
	if id == "cloudflare" {
		p.AccountID = strings.TrimSpace(p.AccountID)
		if _, err := hex.DecodeString(p.AccountID); err != nil || len(p.AccountID) != 32 || p.AccountID == p.Key {
			return providerEntry{}, errors.New("请填写 32 位 Cloudflare 账户 ID")
		}
	} else if p.AccountID != "" {
		return providerEntry{}, errors.New("该平台不使用账户 ID")
	}
	p.Models = strings.TrimSpace(p.Models)
	p.Daily = strings.TrimSpace(p.Daily)
	if id == "gemini" && p.Models == "" && p.Daily == "" {
		return p, nil
	}
	if !needsBudget(id) {
		if p.Models != "" || p.Daily != "" {
			return providerEntry{}, errors.New("此供应商由预设管理模型和预算")
		}
		return p, nil
	}
	count, err := strconv.ParseUint(p.Daily, 10, 53)
	if err != nil || count < 1 {
		return providerEntry{}, errors.New("每日请求上限必须是正整数")
	}
	p.Daily = strconv.FormatUint(count, 10)
	ids := strings.FieldsFunc(p.Models, func(r rune) bool { return r == ',' || r == '，' || r == '\n' || r == '\r' })
	if len(ids) == 0 || len(p.Models) > 16384 {
		return providerEntry{}, errors.New("请填写模型 ID，多个模型用逗号分隔")
	}
	seen := map[string]bool{}
	for i, m := range ids {
		m = strings.TrimSpace(m)
		if m == "" || len(m) > 512 || seen[m] || strings.IndexFunc(m, unicode.IsSpace) >= 0 || strings.IndexFunc(m, unicode.IsControl) >= 0 {
			return providerEntry{}, errors.New("模型 ID 无效或重复")
		}
		if m == p.Key {
			return providerEntry{}, errors.New("请勿在模型 ID 中填写密钥")
		}
		seen[m] = true
		ids[i] = m
	}
	p.Models = strings.Join(ids, ",")
	return p, nil
}

// The gateway resolves the same workspace for startup and settings. Only
// presence flags come back here, never keys or other variable values.
type externalSettings map[string]bool

func probeExternal(ctx context.Context, cmd *exec.Cmd) (externalSettings, error) {
	check, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()
	p := exec.CommandContext(check, cmd.Path, cmd.Args[1:]...)
	p.Args[len(p.Args)-1] = "--settings-flags"
	p.Dir, p.Env = cmd.Dir, cmd.Env
	body, err := p.Output()
	var flags externalSettings
	if err != nil || json.Unmarshal(body, &flags) != nil || flags == nil {
		return nil, errors.New("无法检查配置来源，请检查 .env 和运行环境")
	}
	return flags, nil
}

func (env externalSettings) file(name string) string {
	for _, prefix := range []string{".tfm/", ".open-free-llm/", ""} {
		if env[prefix+name] {
			return prefix + name
		}
	}
	return ""
}

func (env externalSettings) externalField(id string) string {
	if id == "bilibili" {
		if env["BILIBILI_FREE"] {
			return "BILIBILI_FREE"
		}
		return ""
	}
	prefix := providerPrefix(id)
	if env[prefix+"_API_KEY"] {
		return prefix + "_API_KEY"
	}
	if needsBudget(id) {
		for _, suffix := range []string{"_MODELS", "_DAILY"} {
			if env[prefix+suffix] {
				return prefix + suffix
			}
		}
	}
	if id == "cloudflare" && env[prefix+"_ACCOUNT_ID"] {
		return prefix + "_ACCOUNT_ID"
	}
	if (needsOptIn(id) || id == "agnes" || id == "agnes-cn") && env[prefix+"_TRIAL"] && !env[prefix+"_TRIAL_ON"] {
		return prefix + "_TRIAL"
	}
	return ""
}

func (env externalSettings) source(field string, managed bool) (string, string) {
	switch {
	case env["GATEWAY_CONFIG"]:
		return "config", "GATEWAY_CONFIG"
	case field != "":
		if env[field+"_PROCESS"] {
			return "process", field
		}
		if env[".env"] {
			return "env", field
		}
		return "external", field
	case managed:
		return "desktop", ""
	default:
		return "", ""
	}
}

func (env externalSettings) enabled(id string) bool {
	if id == "bilibili" {
		return env["BILIBILI_FREE_ON"]
	}
	prefix := providerPrefix(id)
	if !env[prefix+"_API_KEY"] || (needsOptIn(id) && !env[prefix+"_TRIAL_ON"]) || (id == "cloudflare" && !env[prefix+"_ACCOUNT_ID"]) || ((id == "agnes" || id == "agnes-cn") && env[prefix+"_TRIAL"] && !env[prefix+"_TRIAL_ON"]) {
		return false
	}
	return id == "gemini" || !needsBudget(id) || env[prefix+"_MODELS"] && (env[prefix+"_DAILY"] || env[prefix+"_MONTHLY"] || env[prefix+"_TOTAL"] || env[prefix+"_EXPIRES_AT"])
}

const providersFile = "providers.local.json"

var errStorage = errors.New("无法读写桌面供应商配置，请检查 providers.local.json 和目录权限")

// Match src/data-directory.js so adding a desktop key never hides old budgets.
func providerDir(work string, create bool) (*os.Root, error) {
	root, err := os.OpenRoot(work)
	if err != nil {
		return nil, errStorage
	}
	defer root.Close()
	name := ".tfm"
	info, err := root.Lstat(name)
	if errors.Is(err, fs.ErrNotExist) {
		if old, e := root.Lstat(".open-free-llm"); e == nil && old.IsDir() {
			name, info, err = ".open-free-llm", old, nil
		} else if e != nil && !errors.Is(e, fs.ErrNotExist) {
			return nil, errStorage
		} else if !create {
			return nil, nil
		} else {
			if err = root.Mkdir(name, 0700); err != nil && !errors.Is(err, fs.ErrExist) {
				return nil, errStorage
			}
			info, err = root.Lstat(name)
		}
	}
	if err != nil || !info.IsDir() {
		return nil, errStorage
	}
	dir, err := root.OpenRoot(name)
	if err != nil {
		return nil, errStorage
	}
	if current, err := dir.Stat("."); err != nil || !os.SameFile(info, current) {
		dir.Close()
		return nil, errStorage
	}
	return dir, nil
}

type providerEntries map[string]providerEntry

func readProviders(work string) (providerEntries, error) {
	entries := providerEntries{}
	dir, err := providerDir(work, false)
	if err != nil || dir == nil {
		return entries, err
	}
	defer dir.Close()
	info, err := dir.Lstat(providersFile)
	if errors.Is(err, fs.ErrNotExist) {
		return entries, nil
	}
	if err != nil || !info.Mode().IsRegular() || info.Mode().Perm()&0077 != 0 || info.Size() > 1<<20 {
		return nil, errStorage
	}
	f, err := dir.Open(providersFile)
	if err != nil {
		return nil, errStorage
	}
	defer f.Close()
	if opened, e := f.Stat(); e != nil || !os.SameFile(info, opened) {
		return nil, errStorage
	}
	b, err := io.ReadAll(io.LimitReader(f, (1<<20)+1))
	if err != nil || len(b) > 1<<20 {
		return nil, errStorage
	}
	decoder := json.NewDecoder(bytes.NewReader(b))
	decoder.DisallowUnknownFields()
	if decoder.Decode(&entries) != nil || entries == nil || decoder.Decode(new(any)) != io.EOF {
		return nil, errStorage
	}
	for id, p := range entries {
		normal, e := normalizeEntry(id, p)
		if e != nil {
			return nil, errStorage
		}
		entries[id] = normal
	}
	return entries, nil
}

func writeProviders(work string, entries providerEntries) error {
	dir, err := providerDir(work, true)
	if err != nil {
		return err
	}
	defer dir.Close()
	if len(entries) == 0 {
		if dir.Remove(providersFile) != nil {
			return errStorage
		}
		return nil
	}
	temp := ".providers-" + rand.Text() + ".local.json"
	f, err := dir.OpenFile(temp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return errStorage
	}
	defer dir.Remove(temp)
	err = json.NewEncoder(f).Encode(entries)
	if cerr := f.Close(); err != nil || cerr != nil || dir.Rename(temp, providersFile) != nil {
		return errStorage
	}
	return nil
}

func loadSettings() (string, externalSettings, providerEntries, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	cmd, err := gatewayCommand(ctx)
	if err != nil {
		return "", nil, nil, err
	}
	env, err := probeExternal(ctx, cmd)
	if err != nil {
		return "", nil, nil, err
	}
	entries, err := readProviders(cmd.Dir)
	return cmd.Dir, env, entries, err
}

func (g *Gateway) ProviderSettings() (map[string]any, error) {
	g.settingsMu.Lock()
	defer g.settingsMu.Unlock()
	_, env, entries, err := loadSettings()
	if err != nil {
		return nil, err
	}
	custom := env["GATEWAY_CONFIG"]
	view := map[string]any{}
	for id := range providerURLs {
		entry, managed := entries[id]
		field := env.externalField(id)
		external := field != ""
		source, externalField := env.source(field, managed)
		view[id] = map[string]any{
			"hasKey":  id != "bilibili" && (managed || env[providerPrefix(id)+"_API_KEY"]),
			"managed": managed, "external": external,
			"source": source, "externalField": externalField,
			"models": entry.Models, "daily": entry.Daily, "accountId": entry.AccountID,
			"enabled": !custom && (managed && !external || env.enabled(id)),
		}
	}
	return map[string]any{
		"custom": custom, "providers": view,
		"envFile": env.file(".env"), "configFile": env.file("config.json"),
	}, nil
}

// Recheck ownership on every explicit reveal. The settings snapshot can be
// stale if .env or the desktop file changed while the editor was open.
func (g *Gateway) RevealProviderKey(id string) (string, error) {
	if _, ok := providerURLs[id]; !ok {
		return "", errors.New("未知供应商")
	}
	g.settingsMu.Lock()
	defer g.settingsMu.Unlock()
	_, env, entries, err := loadSettings()
	if err != nil {
		return "", err
	}
	entry, managed := entries[id]
	if !managed || env["GATEWAY_CONFIG"] || env.externalField(id) != "" {
		return "", errors.New("只能查看当前由桌面端管理的密钥")
	}
	return entry.Key, nil
}

func (g *Gateway) SaveProvider(id, key, models, daily string) error {
	return g.changeProvider(id, providerEntry{Key: key, Models: models, Daily: daily}, false)
}

func (g *Gateway) SaveCloudflare(key, accountID string) error {
	return g.changeProvider("cloudflare", providerEntry{Key: key, AccountID: accountID}, false)
}

// The opaque revision identifies the credential the user saw when the
// dialog opened. Only the gateway knows the key behind an external source.
func (g *Gateway) SetFreeKey(id, revision string, confirmed bool) error {
	if _, ok := providerURLs[id]; !ok {
		return errors.New("该渠道不支持手动确认免费密钥")
	}
	if _, err := hex.DecodeString(revision); err != nil || len(revision) != 32 {
		return errors.New("密钥确认标识无效")
	}
	g.settingsMu.Lock()
	defer g.settingsMu.Unlock()
	sources, _ := g.Snapshot()["sources"].([]any)
	for _, item := range sources {
		source, _ := item.(map[string]any)
		if source["provider"] != id || source["catalogOnly"] == true || source["freeKeyRevision"] != revision {
			continue
		}
		current, ok := source["freeKeyConfirmed"].(bool)
		if !ok || current == confirmed {
			break
		}
		action := "off"
		if confirmed {
			action = "on"
		}
		return g.sendSettings("freekey", id+":"+action+":"+revision)
	}
	return errors.New("密钥或确认状态已变化，请重新打开渠道设置")
}

func (g *Gateway) RemoveProvider(id string) error {
	return g.changeProvider(id, providerEntry{}, true)
}

func (g *Gateway) changeProvider(id string, p providerEntry, remove bool) error {
	if _, ok := providerURLs[id]; !ok {
		return errors.New("未知供应商")
	}
	g.settingsMu.Lock()
	defer g.settingsMu.Unlock()
	work, env, entries, err := loadSettings()
	if err != nil {
		return err
	}
	previous, exists := entries[id]
	external := env["GATEWAY_CONFIG"] || env.externalField(id) != ""
	if remove {
		if !exists {
			return errors.New("没有可移除的桌面配置")
		}
		delete(entries, id)
		if external {
			// This saved entry was already shadowed and isn't serving requests.
			return writeProviders(work, entries)
		}
	} else {
		if external {
			return errors.New("该来源由自定义配置或环境变量管理")
		}
		if p.Key == "" {
			p.Key = previous.Key
		}
		normal, err := normalizeEntry(id, p)
		if err != nil {
			return err
		}
		if exists && normal == previous {
			return nil
		}
		entries[id] = normal
	}

	// During startup the child may already have read the old file but not
	// yet installed its control pipe. Don't report a change it could miss.
	g.mu.Lock()
	status := g.last["status"]
	ready := status == "ready" && g.stdin != nil
	recoverable := status == "error" && g.stdin == nil && g.stop != nil
	offline := (status == nil || status == "error") && g.stdin == nil && g.stop == nil
	starting := g.restarting || !(ready || recoverable || offline)
	g.mu.Unlock()
	if starting {
		return errors.New("网关尚未就绪，请稍后重试")
	}
	if err = writeProviders(work, entries); err != nil {
		return err
	}
	if recoverable {
		g.restart()
	}
	if !ready {
		return nil
	}
	// The live gateway reads its own workspace. Never send keys over IPC.
	err = g.sendSettings("provider", id)
	if err == nil {
		return nil
	}
	if _, rejected := err.(settingsRejected); !rejected {
		return fmt.Errorf("本地配置已写入，%w", err)
	}

	// Restore this entry only. Keep unrelated edits made while the child
	// validated the change, and never replace a newer version of this entry.
	current, readErr := readProviders(work)
	if readErr != nil || current[id] != entries[id] {
		return fmt.Errorf("%w。无法确认本地配置是否已变化，未覆盖文件", err)
	}
	if exists {
		current[id] = previous
	} else {
		delete(current, id)
	}
	if writeProviders(work, current) != nil {
		return fmt.Errorf("%w。未能恢复原本地配置，请检查文件权限", err)
	}
	return err
}
