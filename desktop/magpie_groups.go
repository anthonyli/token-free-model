package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"sync"
	"time"
)

// Protected by Gateway.mu. Serialize startup repairs and acknowledged edits.
type magpieGroupSync struct {
	apply   func(string, map[string]bool) error
	worker  sync.WaitGroup
	address string
	pending map[string]bool
	running bool
}

func (g *Gateway) queueMagpieGroups(before, after map[string]any) {
	if g.magpie == nil || before["localNoKey"] != true || after["localNoKey"] != true {
		return
	}
	address, err := localGatewayAddress(after)
	old, oldOK := before["groups"].(map[string]any)
	next, nextOK := after["groups"].(map[string]any)
	if err != nil || before["status"] != "ready" || address != before["baseURL"] || !oldOK || !nextOK {
		return
	}
	changes := make(map[string]bool)
	for name := range old {
		if _, kept := next[name]; !kept {
			changes["group/"+name] = false
		}
	}
	// Deleting an old custom group named "code" can restore the built-in
	// route under the same ID. That ID is still valid, even with no members.
	builtins, _ := after["builtinGroups"].([]any)
	for _, row := range builtins {
		route, _ := row.(map[string]any)
		id, _ := route["id"].(string)
		delete(changes, id)
	}
	for name := range next {
		if _, existed := old[name]; !existed {
			changes["group/"+name] = true
		}
	}
	g.enqueueMagpieChanges(address, changes)
}

// A previous version may have exited before a write took effect. Recover
// custom groups missing from the user's last catalog, not models they saw
// and explicitly left unchecked. Never infer a deletion from a cold start.
func (g *Gateway) recoverMagpieGroups(state map[string]any) {
	if g.magpie == nil || state["localNoKey"] != true || state["groupsReadOnly"] == true {
		return
	}
	address, err := localGatewayAddress(state)
	groups, _ := state["groups"].(map[string]any)
	if err != nil || len(groups) == 0 {
		return
	}
	p, err := currentMagpieProvider(address)
	if err != nil || p == nil || p.NoModels || len(p.Models) == 0 {
		return
	}
	changes := make(map[string]bool)
	for name := range groups {
		id := "group/" + name
		if !slices.Contains(p.Models, id) && !slices.Contains(p.PickedFrom, id) {
			changes[id] = true
		}
	}
	g.enqueueMagpieChanges(address, changes)
}

func (g *Gateway) enqueueMagpieChanges(address string, changes map[string]bool) {
	if len(changes) == 0 {
		return
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	m := g.magpie
	if m.address != address || m.pending == nil {
		m.address = address
		m.pending = changes
	} else {
		maps.Copy(m.pending, changes)
	}
	g.startMagpieSync()
}

func (g *Gateway) RetryMagpieGroups() error {
	g.mu.Lock()
	defer g.mu.Unlock()
	m := g.magpie
	if m == nil || len(m.pending) == 0 {
		return nil
	}
	if g.last["status"] != "ready" || g.last["baseURL"] != m.address || g.last["localNoKey"] != true {
		return errors.New("请先恢复原来的本机免 Key 网关")
	}
	g.startMagpieSync()
	return nil
}

// The CLI can take longer than the local save. Serialize edits without
// holding the settings lock, and let later edits supersede failed ones.
func (g *Gateway) startMagpieSync() {
	m := g.magpie
	if m.running {
		return
	}
	m.running = true
	address, batch := m.address, m.pending
	m.pending = nil
	m.worker.Go(func() {
		err := m.apply(address, batch)
		g.mu.Lock()
		defer g.mu.Unlock()
		m.running = false
		more := len(m.pending) != 0
		if err != nil && address == m.address {
			maps.Copy(batch, m.pending)
			m.pending = batch
		}
		if more {
			g.startMagpieSync()
		}
	})
}

// Magpie keeps its explicit picks separately from its cached model catalog.
// Decode only the fields used to identify the connection and choose an edit.
// Magpie itself owns all writes, including locking and its settings backups.
type magpieProvider struct {
	ID, Chat, ModelsURL string
	Models, PickedFrom  []string
	NoModels, ListOff   bool
}

func readMagpieProvider(config io.Reader, address string) (*magpieProvider, error) {
	var saved struct{ Providers []magpieProvider }
	if err := json.NewDecoder(io.LimitReader(config, 16<<20)).Decode(&saved); err != nil {
		return nil, err
	}
	for _, p := range saved.Providers {
		if p.ID == appName && p.Chat == address {
			return &p, nil
		}
	}
	return nil, nil
}

func (p *magpieProvider) groupCommand(changes map[string]bool) ([]string, error) {
	if len(p.Models) == 0 && !p.NoModels {
		// An edit here would turn a live list (including Magpie's free
		// and best filters) into a frozen selection. Refresh it instead.
		if p.ListOff || p.ModelsURL != "" {
			return nil, errors.New("Magpie 使用了自定义模型目录")
		}
		return []string{"provider", "refresh", appName}, nil
	}
	args := []string{"provider", "models", appName}
	left := len(p.Models)
	for _, id := range slices.Sorted(maps.Keys(changes)) {
		picked := slices.Contains(p.Models, id)
		if changes[id] && !picked {
			args = append(args, "+"+id)
			left++
		} else if !changes[id] && picked {
			args = append(args, "-"+id)
			left--
		}
	}
	if len(args) == 3 {
		return nil, nil
	}
	if left == 0 {
		// An empty list means "use defaults". Keep the selection empty.
		return []string{"provider", "models", appName, "none"}, nil
	}
	return args, nil
}

func currentMagpieProvider(address string) (*magpieProvider, error) {
	home, err := os.UserHomeDir()
	if err != nil {
		return nil, err
	}
	dir := os.Getenv("XDG_CONFIG_HOME")
	if dir == "" {
		dir = filepath.Join(home, ".config")
	}
	f, err := os.Open(filepath.Join(dir, "magpie", "providers.json"))
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil // Magpie has not been configured on this computer.
	}
	if err != nil {
		return nil, err
	}
	defer f.Close()
	return readMagpieProvider(f, address)
}

func syncMagpieGroups(address string, changes map[string]bool) error {
	return syncMagpieSelection(address, changes, func() (*magpieProvider, error) {
		return currentMagpieProvider(address)
	}, runMagpieCommand)
}

// The process exit code alone does not tell us which picks were persisted.
// Recompute the patch against the latest picks before retrying a missed write.
func syncMagpieSelection(address string, changes map[string]bool, load func() (*magpieProvider, error), run func([]string) error) error {
	var lastErr error
	for attempt := range 2 {
		if attempt != 0 {
			time.Sleep(350 * time.Millisecond)
		}
		p, err := load()
		if err != nil || (p == nil && attempt == 0) {
			return err // No local integration configured, or unreadable settings.
		}
		if p == nil || p.ID != appName || p.Chat != address {
			return errors.New("Magpie 的网关地址已变化")
		}
		args, err := p.groupCommand(changes)
		if err != nil || len(args) == 0 {
			return err
		}
		runErr := run(args)
		if args[1] == "refresh" {
			return runErr // Dynamic filters do not store explicit picks.
		}
		// A timed-out process can still have finished the write.
		time.Sleep(150 * time.Millisecond)
		saved, readErr := load()
		if readErr == nil && saved != nil && saved.ID == appName && saved.Chat == address {
			if remaining, err := saved.groupCommand(changes); err == nil && len(remaining) == 0 {
				return nil
			}
		}
		lastErr = errors.Join(runErr, readErr)
	}
	return errors.Join(errors.New("Magpie 未保存分组变更"), lastErr)
}

func runMagpieCommand(args []string) error {
	home, err := os.UserHomeDir()
	if err != nil {
		return err
	}
	bins := []string{"/Applications/magpie.app/Contents/MacOS/magpie", filepath.Join(home, "Applications/magpie.app/Contents/MacOS/magpie")}
	if runtime.GOOS == "windows" {
		bin, err := exec.LookPath("magpie.exe")
		if err != nil || !filepath.IsAbs(bin) {
			return errors.New("请将 Magpie 命令行加入 PATH")
		}
		bins = []string{bin}
	}
	for _, bin := range bins {
		if _, err := os.Stat(bin); errors.Is(err, os.ErrNotExist) {
			continue
		}
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		// No shell, credentials, or CLI output in the WebView or logs.
		return backgroundCommand(ctx, bin, args...).Run()
	}
	return errors.New("未找到 Magpie")
}
