package main

import (
	"errors"
	"strconv"
	"time"
)

// Only an explicit negative acknowledgement means the gateway left its
// configuration untouched. A timeout or a closed pipe is inconclusive.
type settingsRejected string

func (e settingsRejected) Error() string { return string(e) }

type settingsRequest struct {
	kind, id string
	reply    chan error
}

// The caller holds settingsMu, so at most one edit can be in flight.
func (g *Gateway) sendSettings(kind, payload string) error {
	g.mu.Lock()
	if g.last["status"] != "ready" || g.stdin == nil || g.restarting {
		g.mu.Unlock()
		return errors.New("网关尚未就绪")
	}
	if kind == "groups" && g.last["groupsReadOnly"] == true {
		g.mu.Unlock()
		return errors.New("分组由网关配置文件管理")
	}
	g.settingsSeq++
	req := &settingsRequest{kind, strconv.FormatUint(g.settingsSeq, 10), make(chan error, 1)}
	g.pendingSettings = req
	in := g.stdin
	g.mu.Unlock()

	// Include a stalled pipe write in the timeout and pin it to this child.
	go func() {
		if err := writeCommand(in, kind+":"+req.id+":"+payload); err != nil {
			g.finishSettings(kind, req.id, errors.New("无法向网关发送设置"))
		}
	}()
	select {
	case err, ok := <-req.reply:
		if !ok {
			return errors.New("网关已退出，无法确认设置是否生效")
		}
		return err
	case <-time.After(10 * time.Second):
		g.mu.Lock()
		g.pendingSettings = nil
		g.mu.Unlock()
		return errors.New("网关响应超时，无法确认设置是否生效")
	}
}

func (g *Gateway) finishSettings(kind, id string, err error) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if req := g.pendingSettings; req != nil && req.kind == kind && req.id == id {
		req.reply <- err
		g.pendingSettings = nil
	}
}
