package main

import (
	"context"
	"errors"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"time"
)

// Request an idle stop only after the new app has passed all checks. A model
// request can arrive during download even though the button was enabled.
func (g *Gateway) pauseForUpdate(ctx context.Context) error {
	g.mu.Lock()
	if g.last["status"] == "error" && g.stdin == nil {
		g.mu.Unlock()
		return nil
	}
	if g.last["busy"] == true || g.stdin == nil || g.restarting || g.updateReady != nil {
		g.mu.Unlock()
		return errUpdateBusy
	}
	ack := make(chan bool, 1)
	g.updateReady = ack
	g.mu.Unlock()
	if err := g.send("prepare-update"); err != nil {
		g.mu.Lock()
		g.updateReady = nil
		g.mu.Unlock()
		return err
	}
	select {
	case ready := <-ack:
		if !ready {
			return errUpdateBusy
		}
		return nil
	case <-time.After(5 * time.Second):
		// Keep the slot reserved. A late affirmative reply still stops the
		// gateway, so restore service without applying the cancelled update.
		go func() {
			if <-ack && ctx.Err() == nil {
				g.restart()
			}
		}()
		return errors.New("未收到网关响应，已取消更新")
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (g *Gateway) installArchive(path string, m updateManifest, remote bool) error {
	u := g.updates
	tmp, err := os.MkdirTemp(filepath.Dir(u.installed), ".tfm-update-")
	if err != nil {
		return errors.New("应用所在目录不可写，请将应用移到可写目录后重试")
	}
	keep := false
	defer func() {
		if !keep {
			os.RemoveAll(tmp)
		}
	}()
	if err := unpackUpdate(u.ctx, path, tmp, m); err != nil {
		return err
	}
	staged := filepath.Join(tmp, updateBundle)
	newInfo, err := os.Lstat(staged)
	if err != nil {
		return err
	}
	g.settingsMu.Lock()
	defer g.settingsMu.Unlock()
	u.mu.Lock()
	defer u.mu.Unlock()
	if u.ctx.Err() != nil || u.target() == nil || *u.target() != m || m.Build <= u.current {
		return errors.New("可用版本已变化，请重新检查更新")
	}
	if err := g.pauseForUpdate(u.ctx); err != nil {
		return err
	}
	if err := swapUpdate(u.installed, staged, u.original); err != nil {
		g.restart()
		return errors.New("未能替换应用，请重新打开客户端后重试")
	}
	keep = true
	// main calls finish only after the old gateway has released the port.
	u.relaunch = func() {
		if err := reopen(u.installed, staged, tmp, newInfo, func(app string) error {
			args := []string{"-n"}
			for _, key := range []string{"TOKEN_FREE_MODEL_HOME", "TFM_HOME", "OPEN_FREE_LLM_HOME", "TFM_UPDATES_OFFLINE"} {
				if value := os.Getenv(key); value != "" {
					args = append(args, "--env", key+"="+value)
				}
			}
			return exec.Command("/usr/bin/open", append(args, app)...).Run()
		}); err != nil {
			log.Print(err)
		} else if remote {
			os.Remove(path)
		}
	}
	return nil
}

func reopen(app, staged, tmp string, newInfo os.FileInfo, launch func(string) error) error {
	if err := launch(app); err != nil {
		if rollback := swapUpdate(app, staged, newInfo); rollback != nil {
			return errors.Join(err, rollback)
		}
		os.RemoveAll(tmp)
		return errors.Join(err, launch(app))
	}
	return os.RemoveAll(tmp)
}
