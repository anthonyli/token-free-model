package main

import (
	"context"
	"encoding/json"
	"errors"
	"net/url"
	"os/exec"
	"strings"
	"time"
)

// Read the bundled directory without opening a workspace, fetching a catalog
// or starting a provider. This works even if the local gateway failed to start.
func (g *Gateway) FreeDirectory() (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	cmd, err := gatewayCommand(ctx)
	if err != nil {
		return "", err
	}
	cmd.Args[len(cmd.Args)-1] = "offers"
	body, err := cmd.Output()
	if err != nil || !json.Valid(body) {
		return "", errors.New("无法读取免费资源目录")
	}
	return string(body), nil
}

// Never hand a URL supplied by the WebView or a plugin straight to macOS.
func listedOffer(raw, link string) bool {
	u, err := url.Parse(link)
	if err != nil || u.Scheme != "https" || u.User != nil || u.Hostname() == "" ||
		strings.ContainsAny(link, "\r\n\t") {
		return false
	}
	var data struct {
		Offers []struct {
			URL string `json:"url"`
		} `json:"offers"`
	}
	if json.Unmarshal([]byte(raw), &data) != nil {
		return false
	}
	for _, offer := range data.Offers {
		if offer.URL == link {
			return true
		}
	}
	return false
}

func (g *Gateway) OpenOffer(link string) error {
	data, err := g.FreeDirectory()
	if err != nil || !listedOffer(data, link) {
		return errors.New("活动链接无效或已过期")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if exec.CommandContext(ctx, "/usr/bin/open", link).Run() != nil {
		return errors.New("无法打开活动页面")
	}
	return nil
}
