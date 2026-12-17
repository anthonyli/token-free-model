package main

import (
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"time"
)

const (
	onlineReleases = "https://api.github.com/repos/anthonyli/token-free-model/releases"
	onlineLatest   = "https://github.com/anthonyli/token-free-model/releases/latest/download/"
	onlineAssets   = "https://github.com/anthonyli/token-free-model/releases/download/"
	onlineManifest = "TFM-macos-" + runtime.GOARCH + ".json"
)

var errReleaseLimit = errors.New("GitHub 发布列表请求已达上限。")

var onlineTag = regexp.MustCompile(`^v[0-9]+\.[0-9]+\.[0-9]+$`)

func onlineArchive(version string) string {
	return "TFM-" + version + "-macos-" + runtime.GOARCH + ".zip"
}

func onlineGet(ctx context.Context, client *http.Client, url string) (*http.Response, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return nil, err
	}
	res, err := client.Do(req)
	if err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		// A transport error may include a signed redirect URL.
		return nil, errors.New("无法连接 GitHub，请检查网络后重试。")
	}
	if res.StatusCode != http.StatusOK {
		res.Body.Close()
		if res.StatusCode == http.StatusTooManyRequests || (res.StatusCode == http.StatusForbidden && res.Header.Get("X-RateLimit-Remaining") == "0") {
			return nil, errReleaseLimit
		}
		return nil, fmt.Errorf("获取更新失败，GitHub 返回 HTTP %d。", res.StatusCode)
	}
	return res, nil
}

func onlineJSON(ctx context.Context, client *http.Client, url string, limit int64, dst any) error {
	res, err := onlineGet(ctx, client, url)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	data, err := io.ReadAll(io.LimitReader(res.Body, limit+1))
	if err != nil {
		return err
	}
	if int64(len(data)) > limit || json.Unmarshal(data, dst) != nil {
		return errors.New("在线更新信息无效。")
	}
	return nil
}

type onlineRelease struct {
	Tag               string `json:"tag_name"`
	Draft, Prerelease bool
	Assets            []struct{ Name string }
}

func (r onlineRelease) compatible() bool {
	if r.Draft || r.Prerelease || !onlineTag.MatchString(r.Tag) {
		return false
	}
	assets := make(map[string]bool, len(r.Assets))
	for _, a := range r.Assets {
		assets[a.Name] = true
	}
	return assets[onlineManifest] && assets[onlineArchive(r.Tag[1:])]
}

func latestOnline(ctx context.Context, client *http.Client, key ed25519.PublicKey, current int64) (*updateManifest, error) {
	if len(key) != ed25519.PublicKeySize {
		return nil, errors.New("未配置有效的在线更新公钥。")
	}
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	// A newer CLI-only release must not hide the last desktop build.
	for page := 1; ; page++ {
		var releases []onlineRelease
		url := fmt.Sprintf("%s?per_page=30&page=%d", onlineReleases, page)
		if err := onlineJSON(ctx, client, url, 4<<20, &releases); err != nil {
			if page == 1 && errors.Is(err, errReleaseLimit) {
				return signedOnline(ctx, client, key, current, "", onlineLatest+onlineManifest)
			}
			return nil, err
		}
		if releases == nil {
			return nil, errors.New("GitHub 发布列表无效。")
		}
		for _, r := range releases {
			if !r.compatible() {
				continue
			}
			return signedOnline(ctx, client, key, current, r.Tag, onlineAssets+r.Tag+"/"+onlineManifest)
		}
		if len(releases) < 30 {
			return nil, nil
		}
	}
}

// A rate-limited release list can still use GitHub's stable download link.
// Only the signed, platform-specific payload can select an archive.
func signedOnline(ctx context.Context, client *http.Client, key ed25519.PublicKey, current int64, tag, address string) (*updateManifest, error) {
	var envelope struct{ Payload, Signature string }
	if err := onlineJSON(ctx, client, address, 16<<10, &envelope); err != nil {
		return nil, err
	}
	payload := []byte(envelope.Payload)
	sig, err := base64.StdEncoding.DecodeString(envelope.Signature)
	if err != nil || !ed25519.Verify(key, payload, sig) {
		return nil, errors.New("在线更新清单签名无效。")
	}
	var m updateManifest
	if json.Unmarshal(payload, &m) != nil || !m.valid() || (tag != "" && "v"+m.Version != tag) {
		return nil, errors.New("在线更新清单与当前平台或发布版本不符。")
	}
	if m.Build <= current {
		return nil, nil
	}
	return &m, nil
}

func downloadOnline(ctx context.Context, client *http.Client, m updateManifest, dir string, progress func(int)) (string, error) {
	if !m.valid() {
		return "", errors.New("在线更新清单无效。")
	}
	ctx, cancel := context.WithTimeout(ctx, 30*time.Minute)
	defer cancel()
	if err := ctx.Err(); err != nil {
		return "", err
	}
	if err := os.MkdirAll(dir, 0700); err != nil {
		return "", err
	}
	name := fmt.Sprintf("%d-%s.zip", m.Build, m.SHA256)
	path := filepath.Join(dir, name)
	if info, err := os.Lstat(path); err == nil && info.Mode().IsRegular() && verifyArchive(path, m) == nil {
		if progress != nil {
			progress(100)
		}
		return path, nil
	}
	res, err := onlineGet(ctx, client, onlineAssets+"v"+m.Version+"/"+onlineArchive(m.Version))
	if err != nil {
		return "", err
	}
	defer res.Body.Close()
	if res.ContentLength > 0 && res.ContentLength != m.Bytes {
		return "", errors.New("更新包大小与清单不符。")
	}
	tmp, err := os.CreateTemp(dir, name+".*.part")
	if err != nil {
		return "", err
	}
	defer os.Remove(tmp.Name())
	hash := sha256.New()
	counter := &onlineProgress{total: m.Bytes, notify: progress}
	err = copyUpdateBytes(ctx, io.MultiWriter(tmp, hash, counter), res.Body, m.Bytes)
	if err := errors.Join(err, tmp.Close(), ctx.Err()); err != nil {
		return "", err
	}
	if hex.EncodeToString(hash.Sum(nil)) != m.SHA256 {
		return "", errors.New("更新包校验失败，请重试。")
	}
	if err := os.Rename(tmp.Name(), path); err != nil {
		return "", err
	}
	if progress != nil {
		progress(100)
	}
	return path, nil
}

type onlineProgress struct {
	written, total int64
	notify         func(int)
}

func (p *onlineProgress) Write(b []byte) (int, error) {
	before := 100 * p.written / p.total
	p.written += int64(len(b))
	// The caller reports 100 only once the verified archive is in place.
	if next := 100 * p.written / p.total; p.notify != nil && next > before && next < 100 {
		p.notify(int(next))
	}
	return len(b), nil
}
