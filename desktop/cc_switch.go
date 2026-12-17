package main

import (
	"context"
	"encoding/json"
	"errors"
	"os/exec"
	"slices"
	"time"
)

func ccSwitchAddress(state map[string]any) (string, error) {
	address, err := localGatewayAddress(state)
	if err != nil {
		return "", err
	}
	if state["localNoKey"] != true {
		return "", errors.New("快捷导入需要本机免 Key，请在 CC Switch 手动填写网关 Key")
	}
	return address, nil
}

// Always reload from the running gateway. The catalog includes only chat
// routes and is not subject to Magpie's 200-item selection limit.
func (g *Gateway) CCSwitchModels() ([]string, error) {
	address, err := ccSwitchAddress(g.Snapshot())
	if err != nil {
		return nil, err
	}
	return localChatIDs(address)
}

func (g *Gateway) SaveCCSwitchRoute(app, model string) error {
	if ccSwitchApp(g.Snapshot(), app).format == "" || model == "" || len(model) > 4096 {
		return errors.New("请选择应用和分组或模型")
	}
	if !g.settingsMu.TryLock() {
		return errors.New("正在处理其他设置，请稍后重试")
	}
	defer g.settingsMu.Unlock()
	if _, err := ccSwitchAddress(g.Snapshot()); err != nil {
		return err
	}
	// The child checks this ID against its current chat catalog before saving.
	payload, err := json.Marshal(map[string]string{"app": app, "model": model})
	if err != nil {
		return err
	}
	return g.sendSettings("ccswitch", string(payload))
}

func (g *Gateway) AddToCCSwitch(app, model string, follow bool) error {
	link, err := g.ccSwitchLink(app, model, follow)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := exec.CommandContext(ctx, "/usr/bin/open", "-b", "com.ccswitch.desktop", link).Run(); err != nil {
		return errors.New("未能打开 CC Switch，请确认已安装并支持链接导入")
	}
	return nil
}

func (g *Gateway) ccSwitchLink(app, model string, follow bool) (string, error) {
	if ccSwitchApp(g.Snapshot(), app).format == "" || model == "" {
		return "", errors.New("请选择应用和分组或模型")
	}
	address, err := ccSwitchAddress(g.Snapshot())
	if err != nil {
		return "", err
	}
	ids, err := localChatIDs(address)
	if err != nil {
		return "", err
	}
	if !slices.Contains(ids, model) {
		return "", errors.New("此分组或模型已不可用，请刷新后重新选择")
	}
	state := g.Snapshot()
	if current, err := ccSwitchAddress(state); err != nil || current != address {
		return "", errors.New("本机网关已变更，请重新打开接入设置")
	}
	if follow {
		routes, _ := state["ccSwitchRoutes"].(map[string]any)
		if routes[app] != model {
			return "", errors.New("TF 里的选择已变化，请重新确认")
		}
		return ccSwitchImportURL(state, app, "tf-ccswitch-"+app, "TF")
	}
	return ccSwitchImportURL(state, app, model, "TF · "+model)
}
