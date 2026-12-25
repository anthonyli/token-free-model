package main

import (
	"context"
	"crypto/ed25519"
	_ "embed"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/egoist/mygo"
)

//go:embed release.pub
var updatePublicKey string

// Injected by the desktop build scripts. A development binary must never replace its parent directory.
var desktopBuild string

type updateManifest struct {
	Product  string `json:"product"`
	Platform string `json:"platform"`
	Arch     string `json:"arch"`
	Version  string `json:"version"`
	Build    int64  `json:"build"`
	Bytes    int64  `json:"bytes"`
	SHA256   string `json:"sha256"`
	CDHash   string `json:"cdhash"`
}

var shaPattern = regexp.MustCompile("^[0-9a-f]{64}$")
var cdPattern = regexp.MustCompile("^[0-9a-f]{40}$")

func (m updateManifest) valid() bool {
	return m.Product == appName && m.Platform == "darwin" && m.Arch == runtime.GOARCH &&
		onlineTag.MatchString("v"+m.Version) && m.Build > 0 && m.Bytes > 0 && m.Bytes <= 512<<20 &&
		shaPattern.MatchString(m.SHA256) && cdPattern.MatchString(m.CDHash)
}

type updateStatus struct {
	CurrentVersion string `json:"currentVersion"`
	OnlineCheck    string `json:"onlineCheck"`
	OnlineVersion  string `json:"onlineVersion"`
	Available      bool   `json:"available"`
	Version        string `json:"version"`
	Source         string `json:"source"`
	Preparing      bool   `json:"preparing"`
	Percent        int    `json:"percent"`
	Busy           bool   `json:"busy"`
	AutoDownload   bool   `json:"autoDownload"`
}

type desktopUpdater struct {
	ctx            context.Context
	current        int64
	dir, installed string
	original       os.FileInfo
	client         *http.Client
	check          chan struct{}

	mu              sync.Mutex
	checkState      string
	local, online   *updateManifest
	auto, preparing bool
	percent         int
	cached, failed  string
	downloading     string
	cancel          context.CancelFunc
	relaunch        func()
}

func newUpdater(ctx context.Context) *desktopUpdater {
	build, err := strconv.ParseInt(desktopBuild, 10, 64)
	if err != nil || build <= 0 || runtime.GOOS != "darwin" {
		return nil
	}
	exe, err := os.Executable()
	if err != nil {
		return nil
	}
	app := filepath.Clean(filepath.Join(filepath.Dir(exe), "../.."))
	if !strings.HasSuffix(app, ".app") || exe != filepath.Join(app, "Contents", "MacOS", appName) {
		return nil
	}
	info, err := os.Lstat(app)
	if err != nil || !info.IsDir() {
		return nil
	}
	home, err := os.UserConfigDir()
	if err != nil {
		return nil
	}
	// Don't create the gateway's configuration directory: legacy installs use
	// its absence to decide whether to keep their original configuration.
	dir := filepath.Join(home, "me.sangmu.token-free-model", "updates", runtime.GOARCH)
	_, err = os.Lstat(filepath.Join(dir, "manual"))
	u := &desktopUpdater{ctx: ctx, current: build, dir: dir, installed: app, original: info, auto: os.IsNotExist(err), percent: -1}
	if os.Getenv("TFM_UPDATES_OFFLINE") != "1" {
		u.check = make(chan struct{}, 1)
	}
	return u
}

// Keep the updater independent of provider credentials, cookies and gateway settings.
func updateClient(ctx context.Context) *http.Client {
	tr := http.DefaultTransport.(*http.Transport).Clone()
	for _, env := range proxyEnv(ctx) {
		if address, ok := strings.CutPrefix(env, "HTTPS_PROXY="); ok {
			if proxy, err := url.Parse(address); err == nil {
				tr.Proxy = http.ProxyURL(proxy)
			}
		}
	}
	return &http.Client{Transport: tr, CheckRedirect: func(req *http.Request, via []*http.Request) error {
		host := req.URL.Hostname()
		if len(via) > 6 || req.URL.Scheme != "https" || req.URL.User != nil || req.URL.Port() != "" ||
			(host != "github.com" && host != "api.github.com" && !strings.HasSuffix(host, ".githubusercontent.com")) {
			return errors.New("更新重定向地址无效")
		}
		return nil
	}}
}

func (u *desktopUpdater) localPath(build int64) string {
	return filepath.Join(u.dir, fmt.Sprintf("local-%d.zip", build))
}

func (u *desktopUpdater) readLocal() *updateManifest {
	f, err := os.Open(filepath.Join(u.dir, "local.json"))
	if err != nil {
		return nil
	}
	defer f.Close()
	var m updateManifest
	if json.NewDecoder(io.LimitReader(f, 16<<10)).Decode(&m) != nil || !m.valid() || m.Build <= u.current {
		return nil
	}
	info, err := os.Lstat(u.localPath(m.Build))
	if err != nil || !info.Mode().IsRegular() || info.Size() != m.Bytes {
		return nil
	}
	return &m
}

// The startup check, timer and button share a worker. A slow check never
// blocks the UI or queues more work behind an in-flight request.
func (u *desktopUpdater) requestCheck() error {
	if u == nil || u.check == nil {
		return errors.New("当前无法检查 GitHub 更新")
	}
	u.mu.Lock()
	defer u.mu.Unlock()
	if u.checkState != "checking" && !u.preparing && u.ctx.Err() == nil {
		u.checkState = "checking"
		u.check <- struct{}{}
	}
	return nil
}

func (g *Gateway) CheckForUpdates() error {
	if runtime.GOOS == "windows" && g.updates == nil {
		return openExternal("https://github.com/anthonyli/token-free-model/releases/latest", "")
	}
	return g.updates.requestCheck()
}

func (u *desktopUpdater) watchOnline(client *http.Client, key ed25519.PublicKey) {
	tick := time.NewTicker(30 * time.Minute)
	defer tick.Stop()
	_ = u.requestCheck()
	for {
		select {
		case <-u.ctx.Done():
			return
		case <-tick.C:
			_ = u.requestCheck()
		case <-u.check:
			m, err := latestOnline(u.ctx, client, key, u.current)
			u.mu.Lock()
			if err != nil {
				// Keep the last verified update usable during an outage.
				u.checkState = "failed"
			} else {
				u.checkState = "checked"
				u.client, u.online, u.failed = client, m, ""
				u.reconcile()
			}
			u.mu.Unlock()
		}
	}
}

func (u *desktopUpdater) watch() {
	// The local check must not wait for a slow or unavailable GitHub connection.
	var online sync.WaitGroup
	if u.check != nil {
		online.Go(func() {
			client := updateClient(u.ctx)
			key, _ := base64.RawURLEncoding.DecodeString(strings.TrimSpace(updatePublicKey))
			u.watchOnline(client, ed25519.PublicKey(key))
		})
	}
	defer online.Wait()
	tick := time.NewTicker(4 * time.Second)
	defer tick.Stop()
	for {
		local := u.readLocal()
		u.mu.Lock()
		u.local = local
		u.reconcile()
		u.mu.Unlock()
		select {
		case <-tick.C:
		case <-u.ctx.Done():
			return
		}
	}
}

// All choices and transitions are made under mu. Prefer local on equal builds.
func (u *desktopUpdater) target() *updateManifest {
	if u.online != nil && (u.local == nil || u.online.Build > u.local.Build) {
		return u.online
	}
	return u.local
}

func (u *desktopUpdater) reconcile() {
	if u.preparing || u.ctx.Err() != nil {
		return
	}
	m := u.target()
	if u.cancel != nil && (!u.auto || m == nil || m != u.online || u.downloading != m.SHA256) {
		u.cancel()
		u.cancel, u.downloading, u.percent = nil, "", -1
	}
	if m == nil || m != u.online || !u.auto || u.cancel != nil || u.cached == m.SHA256 || u.failed == m.SHA256 {
		return
	}
	ctx, cancel := context.WithCancel(u.ctx)
	u.cancel, u.downloading, u.percent = cancel, m.SHA256, 0
	client := u.client
	go func() {
		defer cancel()
		_, err := downloadOnline(ctx, client, *m, u.dir, func(p int) {
			u.mu.Lock()
			defer u.mu.Unlock()
			if ctx.Err() == nil {
				u.percent = p
			}
		})
		u.mu.Lock()
		defer u.mu.Unlock()
		if ctx.Err() != nil {
			return
		}
		u.cancel, u.downloading, u.percent = nil, "", -1
		if err != nil {
			u.failed = m.SHA256
		} else {
			u.cached = m.SHA256
		}
	}()
}

func (g *Gateway) UpdateStatus() updateStatus {
	s := updateStatus{Percent: -1, AutoDownload: true, OnlineCheck: "unavailable"}
	if desktopBuild != "" {
		s.CurrentVersion = mygo.App.Version()
	}
	u := g.updates
	if u == nil {
		if runtime.GOOS == "windows" {
			s.OnlineCheck, s.AutoDownload = "manual", false
		}
		return s
	}
	s.Busy = g.Snapshot()["busy"] == true
	u.mu.Lock()
	defer u.mu.Unlock()
	s.AutoDownload, s.Preparing, s.Percent = u.auto, u.preparing, u.percent
	s.OnlineCheck = u.checkState
	if u.check == nil {
		s.OnlineCheck = "offline"
	}
	if u.online != nil {
		s.OnlineVersion = u.online.Version
	}
	if m := u.target(); m != nil {
		s.Available, s.Version, s.Source = true, m.Version, "本机"
		if m == u.online {
			s.Source = "GitHub"
			s.Available = !u.auto || u.cached == m.SHA256 || u.failed == m.SHA256
		}
	}
	return s
}

func (g *Gateway) SetAutoDownload(enabled bool) error {
	u := g.updates
	if u == nil {
		return errors.New("请使用打包后的桌面应用")
	}
	u.mu.Lock()
	defer u.mu.Unlock()
	if u.preparing {
		return errors.New("正在准备更新")
	}
	if err := os.MkdirAll(u.dir, 0700); err != nil {
		return err
	}
	file := filepath.Join(u.dir, "manual")
	if enabled {
		if err := os.Remove(file); err != nil && !os.IsNotExist(err) {
			return err
		}
	} else {
		f, err := os.OpenFile(file, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
		if err == nil {
			f.Close()
		} else if !os.IsExist(err) {
			return err
		}
	}
	u.auto, u.failed = enabled, ""
	u.reconcile()
	return nil
}

func (g *Gateway) InstallUpdate() error {
	u := g.updates
	if u == nil {
		return errors.New("当前应用不支持更新")
	}
	if g.Snapshot()["busy"] == true {
		return errUpdateBusy
	}
	u.mu.Lock()
	m := u.target()
	if m == nil || u.preparing || u.cancel != nil {
		u.mu.Unlock()
		return errors.New("更新尚未就绪，请稍后重试")
	}
	u.preparing = true
	remote, client := m == u.online, u.client
	u.mu.Unlock()

	path := u.localPath(m.Build)
	var err error
	if remote {
		path, err = downloadOnline(u.ctx, client, *m, u.dir, func(p int) { u.mu.Lock(); u.percent = p; u.mu.Unlock() })
		u.mu.Lock()
		u.percent = -1
		u.mu.Unlock()
	}
	if err == nil {
		err = g.installArchive(path, *m, remote)
	}
	if err != nil {
		u.mu.Lock()
		u.preparing = false
		u.reconcile()
		u.mu.Unlock()
		return err
	}
	mygo.App.Quit()
	return nil
}

var errUpdateBusy = errors.New("正在处理模型请求，请在请求结束后更新")

func (u *desktopUpdater) finish() {
	u.mu.Lock()
	defer u.mu.Unlock()
	if u.relaunch != nil {
		u.relaunch()
	}
}
