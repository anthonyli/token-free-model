package main

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"sync/atomic"
	"testing"
)

func TestCCSwitchCatalogAndSelection(t *testing.T) {
	var deleted atomic.Bool
	local := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet || r.RequestURI != "/v1/models" || r.Header.Get("Authorization") != "" {
			t.Error("unexpected catalog request")
		}
		fmt.Fprint(w, `{"data":[{"id":"auto"}`)
		if !deleted.Load() {
			fmt.Fprint(w, `,{"id":"group/写作"}`)
		}
		for i := range 201 {
			fmt.Fprintf(w, `,{"id":"mock/m%d"}`, i)
		}
		fmt.Fprint(w, "]}")
	}))
	defer local.Close()
	g := &Gateway{}
	address := local.URL + "/v1"
	for _, locked := range []any{nil, "true", false} {
		state := ccSwitchTestState(address)
		state["localNoKey"] = locked
		g.publish(state)
		if _, err := g.CCSwitchModels(); err == nil {
			t.Fatal("read key-protected catalog")
		}
		if _, err := g.ccSwitchLink("claude", "auto", false); err == nil {
			t.Fatal("created keyless import for protected gateway")
		}
	}
	g.publish(ccSwitchTestState(address))
	ids, err := g.CCSwitchModels()
	if err != nil || len(ids) != 203 || ids[1] != "group/写作" || ids[202] != "mock/m200" {
		t.Fatal("unexpected CC Switch catalog", err)
	}
	if _, err := g.ccSwitchLink("claude", "group/写作", true); err == nil {
		t.Fatal("imported unconfigured app")
	}
	const group = "group/写作"
	routes := map[string]any{}
	for _, app := range ccSwitchTestApps {
		routes[app.id] = group
	}
	state := ccSwitchTestState(address)
	state["ccSwitchRoutes"] = routes
	g.publish(state)
	for _, app := range ccSwitchTestApps {
		t.Run(app.id, func(t *testing.T) {
			for _, follow := range []bool{false, true} {
				link, err := g.ccSwitchLink(app.id, group, follow)
				if app.format == "" {
					if err == nil || link != "" {
						t.Fatalf("imported unsupported app (follow=%t)", follow)
					}
					continue
				}
				if err != nil {
					t.Fatal(err)
				}
				u, err := url.Parse(link)
				if err != nil {
					t.Fatal(err)
				}
				model, name := group, "TF · "+group
				if follow {
					model, name = "tf-ccswitch-"+app.id, "TF"
				}
				q := u.Query()
				if q.Get("model") != model || q.Get("name") != name || q.Get("apiKey") != "tf-cc" ||
					q.Get("endpoint") != local.URL+app.path || q.Get("apiFormat") != app.format ||
					q.Get("enabled") != strconv.FormatBool(ccSwitchTestAdditive(app.id)) {
					t.Errorf("wrong target (follow=%t): %v", follow, q)
				}
			}
		})
	}
	if _, err := g.ccSwitchLink("codex", "auto", true); err == nil {
		t.Fatal("accepted selection inconsistent with the saved route")
	}
	if _, err := g.ccSwitchLink("codex", "mock/m200", false); err != nil {
		t.Fatal("fixed selection must not depend on the saved route or the first 200 entries", err)
	}
	deleted.Store(true)
	if _, err := g.ccSwitchLink("codex", group, true); err == nil {
		t.Fatal("accepted a deleted group via its saved route")
	}
	for _, model := range []string{"group/写作", "unlisted", "auto\nrefresh", ""} {
		if _, err := g.ccSwitchLink("claude", model, false); err == nil {
			t.Fatal("accepted stale or invalid model")
		}
	}
}
