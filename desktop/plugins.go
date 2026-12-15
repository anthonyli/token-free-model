package main

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/url"
	"os/exec"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

type pluginReply struct {
	result any
	err    error
}

var pluginSourceID = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{0,95}$`)

func pluginDeadline(op string) time.Duration {
	switch op {
	case "install", "remove", "finish":
		return 5 * time.Minute
	case "authorize":
		return 90 * time.Second
	case "search", "discover", "resolve", "inspect", "begin":
		return 30 * time.Second
	case "list", "save", "delete", "cancel", "logout":
		return 10 * time.Second
	default:
		return 0
	}
}

// The gateway owns plugin settings, credentials and login sessions. Never
// place plugin arguments on the command line or publish replies in Snapshot.
func (g *Gateway) PluginAction(raw string) (string, error) {
	return g.pluginAction(raw, openPluginLogin)
}

func (g *Gateway) pluginAction(raw string, open func(string) error) (string, error) {
	var args map[string]json.RawMessage
	var op, id string
	if len(raw) > 64<<10 || !utf8.ValidString(raw) || strings.ContainsAny(raw, "\r\n") ||
		json.Unmarshal([]byte(raw), &args) != nil || json.Unmarshal(args["op"], &op) != nil ||
		pluginDeadline(op) == 0 || args["url"] != nil {
		return "", errors.New("无效的插件操作")
	}
	if op == "begin" || op == "authorize" {
		var method *uint32
		if len(args) != 3 || json.Unmarshal(args["id"], &id) != nil || !pluginSourceID.MatchString(id) ||
			json.Unmarshal(args["method"], &method) != nil || method == nil {
			return "", errors.New("无效的插件登录请求")
		}
	}
	// Reserializing removes duplicate names, whitespace and literal Unicode
	// line separators. Both sides now interpret the same single command.
	compact, err := json.Marshal(args)
	if err != nil || len(compact) > 64<<10 {
		return "", errors.New("无效的插件参数")
	}
	result, err := g.pluginCall(string(compact), pluginDeadline(op))
	if op == "authorize" {
		// A keyless authorization completes inside the gateway. Never expose
		// plugin-provided credentials, links or error text to the webview.
		if _, ok := result.(map[string]any); err != nil || !ok {
			return "", errors.New("插件本地登录未完成，请确认对应客户端已登录后重试")
		}
		return "{}", nil
	}
	if err != nil {
		return "", err
	}
	if op == "begin" {
		login, _ := result.(map[string]any)
		method, _ := login["method"].(string)
		instructions, _ := login["instructions"].(string)
		link, _ := login["url"].(string)
		manual := method == "code" && login["manual"] == true
		if (method != "auto" && method != "code") || !validPluginLoginURL(link) || (!manual && open(link) != nil) {
			cancel, _ := json.Marshal(map[string]string{"op": "cancel", "id": id})
			_, _ = g.pluginCall(string(cancel), pluginDeadline("cancel"))
			return "", errors.New("无法安全打开插件登录页，请检查授权方式后重试")
		}
		reply := map[string]any{"method": method, "instructions": instructions}
		if manual {
			reply["manualURL"] = link
		}
		result = reply
	}
	switch result.(type) {
	case []any, map[string]any:
		if body, err := json.Marshal(result); err == nil {
			return string(body), nil
		}
	}
	return "", errors.New("插件操作返回无效结果")
}

func validPluginLoginURL(link string) bool {
	if len(link) > 16<<10 || strings.ContainsAny(link, " \t\r\n\\") {
		return false
	}
	u, err := url.Parse(link)
	if err != nil || u.Hostname() == "" || u.User != nil || strings.HasSuffix(u.Host, ":") {
		return false
	}
	if port := u.Port(); port != "" {
		if n, err := strconv.ParseUint(port, 10, 16); err != nil || n == 0 {
			return false
		}
	}
	return u.Scheme == "https" || (u.Scheme == "http" &&
		(strings.EqualFold(u.Hostname(), "localhost") || net.ParseIP(u.Hostname()).IsLoopback()))
}

func openPluginLogin(link string) error {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	return exec.CommandContext(ctx, "/usr/bin/open", link).Run()
}

// Login completion can wait minutes for a browser callback. Keep independent
// request slots so cancel, list and ordinary settings remain responsive.
func (g *Gateway) pluginCall(command string, timeout time.Duration) (any, error) {
	g.mu.Lock()
	if g.last["status"] != "ready" || g.stdin == nil || g.restarting || g.updateReady != nil {
		g.mu.Unlock()
		return nil, errors.New("网关尚未就绪")
	}
	if g.pendingPlugins == nil {
		g.pendingPlugins = make(map[string]chan pluginReply)
	}
	g.settingsSeq++
	id := strconv.FormatUint(g.settingsSeq, 10)
	in := g.stdin
	reply := make(chan pluginReply, 1)
	g.pendingPlugins[id] = reply
	g.mu.Unlock()

	go func() {
		if err := writeCommand(in, "plugin:"+id+":"+command); err != nil {
			g.finishPlugin(id, pluginReply{err: errors.New("无法向网关发送插件操作")})
		}
	}()
	select {
	case response, ok := <-reply:
		if !ok {
			return nil, errors.New("网关已退出，无法确认插件操作")
		}
		return response.result, response.err
	case <-time.After(timeout):
		g.mu.Lock()
		delete(g.pendingPlugins, id)
		g.mu.Unlock()
		return nil, errors.New("插件操作超时，请检查当前状态")
	}
}

func (g *Gateway) finishPlugin(id string, result pluginReply) {
	g.mu.Lock()
	defer g.mu.Unlock()
	if reply := g.pendingPlugins[id]; reply != nil {
		delete(g.pendingPlugins, id)
		reply <- result
	}
}
