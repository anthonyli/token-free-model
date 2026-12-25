package main

import (
	"bufio"
	"cmp"
	"context"
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"go/version"
	"io"
	"io/fs"
	"log"
	"maps"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/transfer"
)

const (
	appName     = "token-free-model" // Package, executable and configuration directory.
	displayName = "TF"
)

//go:embed ui
var frontend embed.FS

func main() {
	if !webViewReady() {
		return
	}
	web, err := fs.Sub(frontend, "ui")
	if err != nil {
		log.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	g := &Gateway{last: map[string]any{"status": "starting"}, updates: newUpdater(ctx),
		magpie: &magpieGroupSync{apply: syncMagpieGroups}}
	mygo.App.SetName(displayName)
	// MyGo would otherwise use the display name as its data directory.
	if base, err := os.UserConfigDir(); err == nil {
		mygo.App.SetPath(mygo.PathUserData, filepath.Join(base, appName))
	}
	mygo.Theme.SetSource(savedTheme())
	mygo.SetFrontend(web)
	mygo.Bind(g)
	var worker sync.WaitGroup
	mygo.App.WhenReady(func() {
		mygo.NewWindow(desktopWindowOptions())
		worker.Go(func() { g.serve(ctx) })
		if g.updates != nil {
			worker.Go(g.updates.watch)
		}
	})
	err = mygo.App.Run()
	cancel()
	worker.Wait()
	g.magpie.worker.Wait()
	if g.updates != nil {
		g.updates.finish()
	}
	if err != nil {
		log.Fatal(err)
	}
}

func desktopWindowOptions() mygo.WindowOptions {
	return mygo.WindowOptions{
		Title: displayName, URL: "/", Width: 1080, Height: 800, Maximized: true,
		// Keep native controls and the accessible window title. MyGo reports
		// their position to the page, including changes on full-screen entry.
		TitleBarStyle: mygo.TitleBarHidden, TitleBarHeight: 38,
		TrafficLightPosition: &mygo.Point{X: 14, Y: 12},
	}
}

// Only exported methods are available to the embedded page.
type Gateway struct {
	updates         *desktopUpdater
	magpie          *magpieGroupSync
	mu              sync.Mutex
	last            map[string]any
	stdin           io.Writer
	updateReady     chan bool
	settingsSeq     uint64
	pendingSettings *settingsRequest
	pendingCalls    map[string]chan gatewayReply
	settingsMu      sync.Mutex
	stop            context.CancelFunc
	restarting      bool
	localNoKeyOn    bool
}

// Only start the replacement after the previous child has released its port.
// On an unexpected exit, keep the settings UI usable without a retry loop.
func (g *Gateway) serve(ctx context.Context) {
	for ctx.Err() == nil {
		child, stop := context.WithCancel(ctx)
		g.mu.Lock()
		g.stop, g.restarting = stop, false
		g.mu.Unlock()
		cmd, err := gatewayCommand(child)
		if err == nil {
			err = g.run(cmd)
		}
		if child.Err() == nil && g.Snapshot()["status"] != "error" {
			g.publish(map[string]any{"status": "error", "message": err.Error()})
		}
		<-child.Done()
		stop()
	}
}

func (g *Gateway) restart() {
	g.mu.Lock()
	stop := g.stop
	g.last = map[string]any{"status": "starting"}
	g.restarting = true
	g.mu.Unlock()
	if stop != nil {
		stop()
	}
}

func (g *Gateway) Snapshot() map[string]any {
	g.mu.Lock()
	defer g.mu.Unlock()
	if m := g.magpie; m != nil && (m.running || len(m.pending) != 0) {
		state := maps.Clone(g.last)
		if m.running {
			state["magpieGroupSync"] = "syncing"
		} else {
			state["magpieGroupSync"] = "failed"
		}
		return state
	}
	return g.last // Read-only. Every update replaces the entire map.
}

func (g *Gateway) RequestHistory(from, until int64, page int) (any, error) {
	if from < 0 || until <= from || until > 8640000000000000 || page < 1 || page > 999999999 {
		return nil, errors.New("请求记录的时间范围或页码无效")
	}
	return g.gatewayCall("history", fmt.Sprintf("%d:%d:%d", from, until, page), 10*time.Second)
}

func (g *Gateway) ClearRequests() error {
	if !g.settingsMu.TryLock() {
		return errors.New("正在保存设置，请稍后重试")
	}
	defer g.settingsMu.Unlock()
	return g.sendSettings("requests", "clear")
}

func (g *Gateway) Refresh() error {
	return g.send("refresh")
}

func (g *Gateway) RefreshProvider(id string) error {
	state := g.Snapshot()
	sources, _ := state["sources"].([]any)
	if state["status"] == "ready" && id != "" && !strings.ContainsAny(id, "\r\n") {
		for _, item := range sources {
			source, _ := item.(map[string]any)
			if source["provider"] == id {
				return g.send("refresh:" + id)
			}
		}
	}
	return errors.New("当前渠道不可用")
}

func (g *Gateway) SetKilo(enabled bool) error {
	if !g.settingsMu.TryLock() {
		return errors.New("正在处理其他设置，请稍后重试")
	}
	defer g.settingsMu.Unlock()
	if g.Snapshot()["canToggleKilo"] != true {
		return errors.New("当前无法在桌面端切换 Kilo")
	}
	if enabled {
		return g.sendSettings("kilo", "on")
	}
	return g.sendSettings("kilo", "off")
}

func (g *Gateway) SetLocalNoKey(enabled bool) error {
	state := g.Snapshot()
	if state["status"] != "ready" || state["canToggleLocalNoKey"] != true {
		return errors.New("无法切换本机网关的密钥要求")
	}
	if enabled {
		return g.send("local-no-key-on")
	}
	return g.send("local-no-key-off")
}

func (g *Gateway) send(command string) error {
	g.mu.Lock()
	w := g.stdin
	g.mu.Unlock()
	err := writeCommand(w, command)
	if err == nil && (command == "local-no-key-on" || command == "local-no-key-off") {
		g.mu.Lock()
		g.localNoKeyOn = command == "local-no-key-on"
		g.mu.Unlock()
	}
	return err
}

func writeCommand(w io.Writer, command string) error {
	if w == nil {
		return errors.New("网关尚未启动")
	}
	_, err := io.WriteString(w, command+"\n")
	return err
}

func (g *Gateway) CopyBaseURL() error {
	state := g.Snapshot()
	address, _ := state["baseURL"].(string)
	if state["status"] != "ready" || address == "" {
		return errors.New("网关地址尚不可用")
	}
	return mygo.Clipboard.Write(transfer.TextData(address))
}

// Only import the loopback endpoint published by --desktop. The WebView
// cannot supply a URL or a key for application imports.
func localGatewayAddress(state map[string]any) (string, error) {
	address, _ := state["baseURL"].(string)
	u, err := url.Parse(address)
	if state["status"] != "ready" || err != nil || address != "http://127.0.0.1:"+u.Port()+"/v1" {
		return "", errors.New("本机网关地址尚不可用")
	}
	if port, err := strconv.ParseUint(u.Port(), 10, 16); err != nil || port == 0 {
		return "", errors.New("本机网关端口无效")
	}
	return address, nil
}

func magpieImportURL(state map[string]any) (string, error) {
	address, err := localGatewayAddress(state)
	if err != nil {
		return "", err
	}
	params := url.Values{
		"name": {appName},
		"id":   {appName},
		"chat": {address},
	}
	if state["localNoKey"] == true {
		// Magpie 0.1.6343 only exposes the first 24 discovered models by
		// default. Pick the gateway's actual chat IDs, including its routes.
		ids, err := magpieModelIDs(address)
		if err != nil {
			return "", err
		}
		params.Set("models", strings.Join(ids, ","))
		// Some clients require a non-empty field even on local-only gateways.
		params.Set("key", "local")
	}
	// With authentication, only Magpie knows which key the user will enter.
	// Leave discovery to that key instead of disclosing other groups.
	return "magpie://import?" + strings.ReplaceAll(params.Encode(), "+", "%20"), nil
}

// Ask only the validated loopback address, on demand. The snapshot also
// contains media-only and unavailable models which don't belong in chat.
func localChatIDs(address string) ([]string, error) {
	client := &http.Client{
		Timeout:       3 * time.Second,
		Transport:     &http.Transport{DisableKeepAlives: true},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	unavailable := errors.New("无法读取本机模型目录，请检查网关状态后重试")
	res, err := client.Get(address + "/models")
	if err != nil {
		return nil, unavailable
	}
	defer res.Body.Close()
	var catalog struct {
		Data []struct {
			ID string `json:"id"`
		} `json:"data"`
	}
	if res.StatusCode != http.StatusOK || json.NewDecoder(io.LimitReader(res.Body, 8<<20)).Decode(&catalog) != nil {
		return nil, unavailable
	}
	ids := make([]string, 0, len(catalog.Data))
	for _, item := range catalog.Data {
		if item.ID != "" && !strings.ContainsAny(item.ID, "\r\n\x00") {
			ids = append(ids, item.ID)
		}
	}
	if len(ids) == 0 || ids[0] != "auto" {
		return nil, unavailable
	}
	return ids, nil
}

// Magpie accepts up to 200 comma-separated selections. The gateway
// puts auto and group aliases before individual models.
func magpieModelIDs(address string) ([]string, error) {
	ids, err := localChatIDs(address)
	if err != nil {
		return nil, err
	}
	selected := ids[:0]
	for _, id := range ids {
		if !strings.Contains(id, ",") {
			selected = append(selected, id)
			if len(selected) == 200 {
				break
			}
		}
	}
	return selected, nil
}

func (g *Gateway) AddToMagpie() error {
	link, err := magpieImportURL(g.Snapshot())
	if err != nil {
		return err
	}
	if err := openExternal(link, "com.yetone.magpie"); err != nil {
		return errors.New("未能打开 Magpie，请确认已安装或复制地址手动添加")
	}
	return nil
}

func (g *Gateway) publish(state map[string]any) {
	g.mu.Lock()
	if !g.restarting {
		g.last = state
	}
	g.mu.Unlock()
}

func (g *Gateway) run(cmd *exec.Cmd) error {
	in, err := cmd.StdinPipe()
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := cmd.StdoutPipe()
	if err != nil {
		return err
	}
	// Give the gateway time to drain requests on EOF, then stop a stuck process.
	cmd.Cancel = in.Close
	cmd.WaitDelay = 3 * time.Second
	if err := cmd.Start(); err != nil {
		return errors.New("无法启动网关，请检查 Node.js 或 Bun")
	}
	g.mu.Lock()
	g.stdin = in
	noKey := g.localNoKeyOn
	g.mu.Unlock()
	// Only local authentication is session-scoped. The child loads Kilo from disk.
	if noKey {
		_, _ = io.WriteString(in, "local-no-key-on\n")
	}
	keyless := false
	scanner := bufio.NewScanner(out)
	scanner.Buffer(nil, 8<<20)
	for scanner.Scan() {
		var state map[string]any
		if json.Unmarshal(scanner.Bytes(), &state) != nil {
			continue
		}
		switch state["status"] {
		case "plugin-result", "plugin-error", "history-result", "history-error":
			id, _ := state["requestID"].(string)
			reply := gatewayReply{result: state["result"]}
			if state["status"] == "plugin-error" || state["status"] == "history-error" {
				message, _ := state["message"].(string)
				reply.err = errors.New(cmp.Or(message, "插件操作失败"))
			}
			g.finishCall(id, reply)
		case "groups-saved", "groups-error", "provider-saved", "provider-error", "kilo-saved", "kilo-error",
			"ccswitch-saved", "ccswitch-error", "freekey-saved", "freekey-error", "requests-saved", "requests-error":
			kind, result, _ := strings.Cut(state["status"].(string), "-")
			id, _ := state["requestID"].(string)
			var err error
			if result == "error" {
				message, _ := state["message"].(string)
				err = settingsRejected(cmp.Or(message, "网关拒绝了本次设置"))
			}
			g.finishSettings(kind, id, err)
		case "update-ready", "update-busy":
			g.mu.Lock()
			if g.updateReady != nil {
				g.updateReady <- state["status"] == "update-ready"
				g.updateReady = nil
			}
			g.mu.Unlock()
		case "ready", "error":
			g.publish(state)
			// Only check on the first usable snapshot or when local access is
			// unlocked, not on every periodic report or inference request.
			if !keyless && state["localNoKey"] == true {
				g.recoverMagpieGroups(state)
			}
			keyless = state["localNoKey"] == true
		}
	}
	g.mu.Lock()
	g.stdin = nil
	for _, reply := range g.pendingCalls {
		close(reply)
	}
	g.pendingCalls = nil
	if g.pendingSettings != nil {
		close(g.pendingSettings.reply)
		g.pendingSettings = nil
	}
	if g.updateReady != nil {
		close(g.updateReady)
		g.updateReady = nil
	}
	g.mu.Unlock()
	if scanner.Err() != nil {
		_ = cmd.Process.Kill()
	}
	_ = cmd.Wait()
	return errors.New("网关已退出，请检查配置后重新打开应用")
}

func isRepository(root string) bool {
	info, err := os.Stat(filepath.Join(root, "bin", "server.js"))
	if err != nil || !info.Mode().IsRegular() {
		return false
	}
	body, err := os.ReadFile(filepath.Join(root, "package.json"))
	var pkg struct{ Name string }
	return err == nil && json.Unmarshal(body, &pkg) == nil && pkg.Name == appName
}

// A bundle always runs its own code. Only the configuration directory varies.
func directories(executable, cwd, home string) (root, work string, err error) {
	dir := filepath.Dir(executable)
	if runtime.GOOS == "windows" && desktopBuild != "" {
		// A shortcut, shell or another app may supply an arbitrary cwd.
		root = filepath.Join(dir, "gateway")
		if home == "" {
			base, err := os.UserConfigDir()
			if err != nil {
				return "", "", err
			}
			home = filepath.Join(base, appName)
		}
	} else if filepath.Base(dir) == "MacOS" && filepath.Base(filepath.Dir(dir)) == "Contents" {
		root = filepath.Join(dir, "..", "Resources", "gateway")
		dist := filepath.Join(dir, "..", "..", "..")
		if home == "" && filepath.Base(dist) == "dist" && isRepository(filepath.Dir(dist)) {
			home = filepath.Dir(dist)
		}
		if home == "" {
			base, err := os.UserConfigDir()
			if err != nil {
				return "", "", err
			}
			home = filepath.Join(base, appName)
			// Reuse old settings in place without copying or merging credentials.
			if _, err := os.Lstat(home); errors.Is(err, fs.ErrNotExist) {
				for _, name := range []string{"TFM", "Open Free LLM"} {
					legacy := filepath.Join(base, name)
					if info, err := os.Stat(legacy); err == nil && info.IsDir() {
						home = legacy
						break
					}
				}
			}
		}
	} else {
		root = cwd
		if filepath.Base(root) == "desktop" {
			root = filepath.Dir(root)
		}
		if home == "" {
			home = root
		}
	}
	if !isRepository(root) {
		return "", "", errors.New("找不到 " + appName + " 网关文件")
	}
	return root, home, nil
}

func gatewayDirectories() (string, string, error) {
	exe, err := os.Executable()
	if err != nil {
		return "", "", err
	}
	cwd, err := os.Getwd()
	if err != nil {
		return "", "", err
	}
	home := cmp.Or(os.Getenv("TOKEN_FREE_MODEL_HOME"), os.Getenv("TFM_HOME"), os.Getenv("OPEN_FREE_LLM_HOME"))
	return directories(exe, cwd, home)
}

// Only these bundled documents can be read from the WebView. The working
// directory can hold private configuration and is never a fallback.
func (g *Gateway) ReadDocument(kind string) (string, error) {
	var name string
	switch kind {
	case "privacy":
		name = "PRIVACY.md"
	case "license":
		name = "LICENSE"
	case "thirdParty":
		name = "THIRD_PARTY_NOTICES"
	default:
		return "", errors.New("未知文档")
	}
	unavailable := errors.New("无法读取应用内的文档")
	root, _, err := gatewayDirectories()
	if err != nil {
		return "", unavailable
	}
	info, err := os.Lstat(filepath.Join(root, name))
	if err != nil || !info.Mode().IsRegular() {
		return "", unavailable
	}
	file, err := os.OpenInRoot(root, name)
	if err != nil {
		return "", unavailable
	}
	defer file.Close()
	if opened, err := file.Stat(); err != nil || !os.SameFile(info, opened) {
		return "", unavailable
	}
	body, err := io.ReadAll(file)
	if err != nil {
		return "", unavailable
	}
	return string(body), nil
}

func runtimeCandidates(root, name string) []string {
	if runtime.GOOS == "windows" && desktopBuild != "" {
		if name == "node" {
			return []string{filepath.Join(root, "..", "runtime", "node.exe")}
		}
		return nil
	}
	path, _ := exec.LookPath(name)
	candidates := []string{path}
	if runtime.GOOS != "windows" {
		candidates = append(candidates, "/opt/homebrew/bin/"+name, "/usr/local/bin/"+name)
		if user, _ := os.UserHomeDir(); name == "bun" && user != "" {
			candidates = append(candidates, filepath.Join(user, ".bun/bin/bun"))
		}
	}
	return candidates
}

func gatewayCommand(ctx context.Context) (*exec.Cmd, error) {
	root, work, err := gatewayDirectories()
	if err != nil {
		return nil, err
	}
	work, err = filepath.Abs(work)
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(work, 0700); err != nil {
		return nil, err
	}
	script := filepath.Join(root, "bin", "server.js")
	for _, name := range []string{"node", "bun"} {
		for _, binary := range runtimeCandidates(root, name) {
			if !filepath.IsAbs(binary) {
				continue
			}
			check, cancel := context.WithTimeout(ctx, 2*time.Second)
			output, err := backgroundCommand(check, binary, "--version").Output()
			cancel()
			if err != nil || !supported(name, string(output)) {
				continue
			}
			// The gateway and CLI share a workspace loader. Keep the runtime
			// from preloading a different .env ahead of that loader.
			var args []string
			if name == "bun" {
				args = []string{"--no-install", "--no-env-file"}
			}
			cmd := backgroundCommand(ctx, binary, append(args, script, "--desktop")...)
			cmd.Dir = work
			cmd.Env = append(cmd.Environ(), proxyEnv(ctx)...)
			cmd.Env = append(cmd.Env, "TOKEN_FREE_MODEL_HOME="+work, "PATH="+gatewayPath(binary, os.Getenv("PATH")))
			return cmd, nil
		}
	}
	if runtime.GOOS == "windows" && desktopBuild != "" {
		return nil, errors.New("未能启动内置 Node.js，请重新安装 TF 或完整解压 ZIP")
	}
	return nil, errors.New("请安装 Node.js 22.15+ 或 Bun 1.4.5+，然后重新打开应用")
}

// Finder's PATH often excludes npm. Prefer the runtime we just verified,
// including for npm's /usr/bin/env node shebang.
func gatewayPath(binary, path string) string {
	dirs := []string{filepath.Dir(binary)}
	for _, dir := range filepath.SplitList(path) {
		if filepath.IsAbs(dir) {
			dirs = append(dirs, dir)
		}
	}
	if runtime.GOOS != "windows" {
		dirs = append(dirs, "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin")
	}
	return strings.Join(dirs, string(os.PathListSeparator))
}

func supported(name, output string) bool {
	minimum := "go22.15.0"
	if name == "bun" {
		minimum = "go1.4.5"
	}
	return version.Compare("go"+strings.TrimPrefix(strings.TrimSpace(output), "v"), minimum) >= 0
}

func proxyEnv(ctx context.Context) []string {
	// Environment names are case-insensitive on Windows.
	skip := os.Getenv("NO_PROXY")
	if lower := os.Getenv("no_proxy"); lower != skip {
		skip += "," + lower
	}
	skip = strings.Trim(skip, ",")
	skip = strings.TrimPrefix(skip+",127.0.0.1,localhost,::1", ",")
	env := []string{"NODE_USE_ENV_PROXY=1", "NO_PROXY=" + skip, "no_proxy=" + skip}
	if runtime.GOOS == "darwin" && os.Getenv("HTTPS_PROXY") == "" && os.Getenv("https_proxy") == "" {
		check, cancel := context.WithTimeout(ctx, time.Second)
		defer cancel()
		if out, err := exec.CommandContext(check, "/usr/sbin/scutil", "--proxy").Output(); err == nil {
			if proxy := parseProxy(string(out)); proxy != "" {
				env = append(env, "HTTPS_PROXY="+proxy)
			}
		}
	}
	return env
}

func parseProxy(output string) string {
	fields := make(map[string]string)
	for line := range strings.SplitSeq(output, "\n") {
		key, value, _ := strings.Cut(line, " : ")
		fields[strings.TrimSpace(key)] = strings.TrimSpace(value)
	}
	host := strings.Trim(fields["HTTPSProxy"], "[]")
	port, err := strconv.Atoi(fields["HTTPSPort"])
	if fields["HTTPSEnable"] != "1" || err != nil || port < 1 || port > 65535 || host == "" || strings.ContainsAny(host, "/@?# \t") {
		return ""
	}
	return "http://" + net.JoinHostPort(host, strconv.Itoa(port))
}
