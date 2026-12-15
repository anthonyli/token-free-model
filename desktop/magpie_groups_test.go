package main

import (
	"context"
	"encoding/json"
	"slices"
	"strings"
	"testing"
	"testing/synctest"
)

func magpieGroupCommand(config *strings.Reader, address string, changes map[string]bool) ([]string, error) {
	p, err := readMagpieProvider(config, address)
	if err != nil || p == nil {
		return nil, err
	}
	return p.groupCommand(changes)
}

func TestMagpieGroupCommand(t *testing.T) {
	const address = "http://127.0.0.1:3426/v1"
	const old, added = "group/旧", "group/写作-1"
	local := magpieProvider{ID: appName, Chat: address, Models: []string{"auto", old, "group/chat", "provider/model"}}
	for _, test := range []struct {
		name     string
		provider magpieProvider
		changes  map[string]bool
		want     []string
	}{
		{"add", local, map[string]bool{added: true}, []string{"provider", "models", appName, "+" + added}},
		{"delete", local, map[string]bool{old: false}, []string{"provider", "models", appName, "-" + old}},
		{"rename", local, map[string]bool{old: false, added: true}, []string{"provider", "models", appName, "+" + added, "-" + old}},
		{"retry after CLI saved", local, map[string]bool{old: true, added: false}, nil},
		{"no matching provider", magpieProvider{ID: "other", Chat: address}, map[string]bool{old: false}, nil},
		{"different gateway", magpieProvider{ID: appName, Chat: "http://127.0.0.1:4000/v1"}, map[string]bool{old: false}, nil},
		{"preserve dynamic rules", magpieProvider{ID: appName, Chat: address}, map[string]bool{added: true}, []string{"provider", "refresh", appName}},
		{"remove final pick", magpieProvider{ID: appName, Chat: address, Models: []string{old}}, map[string]bool{old: false}, []string{"provider", "models", appName, "none"}},
		{"add after last removed", magpieProvider{ID: appName, Chat: address, NoModels: true}, map[string]bool{added: true}, []string{"provider", "models", appName, "+" + added}},
	} {
		t.Run(test.name, func(t *testing.T) {
			raw, err := json.Marshal(map[string]any{"providers": []magpieProvider{test.provider}})
			if err != nil {
				t.Fatal(err)
			}
			got, err := magpieGroupCommand(strings.NewReader(string(raw)), address, test.changes)
			if err != nil || !slices.Equal(got, test.want) {
				t.Fatalf("got %q, %v; want %q", got, err, test.want)
			}
		})
	}
}

func TestMagpieGroupConfigGuard(t *testing.T) {
	for _, raw := range []string{
		`{"providers":[`,
		`{"providers":[{"id":"token-free-model","chat":"http://127.0.0.1:3426/v1","modelsURL":"https://example.invalid"}]}`,
		`{"providers":[{"id":"token-free-model","chat":"http://127.0.0.1:3426/v1","listOff":true}]}`,
	} {
		if cmd, err := magpieGroupCommand(strings.NewReader(raw), "http://127.0.0.1:3426/v1", map[string]bool{"group/old": false}); err == nil || len(cmd) != 0 {
			t.Fatal("must not use invalid or custom catalogs")
		}
	}
}

func TestMagpieSelectionVerifiesWrite(t *testing.T) {
	const address = "http://127.0.0.1:3426/v1"
	const old, added, manual = "group/old", "group/reasoning-copy", "provider/manual"
	type step struct {
		command    []string
		picksAfter []string
		err        error
	}
	add := []string{"provider", "models", appName, "+" + added}
	for _, tc := range []struct {
		name      string
		picks     []string
		changes   map[string]bool
		steps     []step
		wantError bool
	}{
		{"zero exit without write", []string{manual}, map[string]bool{added: true}, []step{
			{add, []string{manual}, nil},
			{add, []string{manual}, nil},
		}, true},
		{"retry preserves new manual pick", []string{old}, map[string]bool{old: false}, []step{
			// The first command has no effect, but the user picks another model.
			{[]string{"provider", "models", appName, "none"}, []string{old, manual}, nil},
			{[]string{"provider", "models", appName, "-" + old}, []string{manual}, nil},
		}, false},
		{"timeout after write", []string{manual}, map[string]bool{added: true}, []step{
			{add, []string{manual, added}, context.DeadlineExceeded},
		}, false},
		{"dynamic catalog", nil, map[string]bool{added: true}, []step{
			{[]string{"provider", "refresh", appName}, nil, nil},
		}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				picks, calls := tc.picks, 0
				load := func() (*magpieProvider, error) {
					return &magpieProvider{ID: appName, Chat: address, Models: slices.Clone(picks)}, nil
				}
				run := func(args []string) error {
					if calls >= len(tc.steps) || !slices.Equal(args, tc.steps[calls].command) {
						t.Fatalf("unexpected command #%d: %q", calls+1, args)
					}
					step := tc.steps[calls]
					picks = step.picksAfter
					calls++
					return step.err
				}
				err := syncMagpieSelection(address, tc.changes, load, run)
				if (err != nil) != tc.wantError || calls != len(tc.steps) {
					t.Fatalf("got %d calls and error %v, want %d calls and error=%t", calls, err, len(tc.steps), tc.wantError)
				}
			})
		})
	}
}
