package main

import (
	"encoding/json"
	"net/url"
	"strings"
	"testing"
)

func TestFreeDirectory(t *testing.T) {
	isolatedSettings(t, "")
	t.Setenv("GATEWAY_CONFIG", "missing.json")
	t.Setenv("AGNES_API_KEY", "directory-must-not-read-keys")
	raw, err := (&Gateway{}).FreeDirectory()
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(raw, "directory-must-not-read-keys") {
		t.Fatal("directory exposed an account key")
	}
	var directory struct {
		Checked string
		Offers  []struct {
			ID, Provider, URL, Access, Reason, Type string
		}
		Providers map[string]struct {
			Name, Hint, AccountLabel string
			Capped, Anonymous        bool
		}
	}
	if err := json.Unmarshal([]byte(raw), &directory); err != nil {
		t.Fatal(err)
	}
	if directory.Checked == "" || len(directory.Offers) == 0 {
		t.Fatal("missing publication date or offers")
	}
	// Expired promotions disappear, but the saved provider must still be editable.
	listed := make(map[string]bool)
	for id, preset := range directory.Providers {
		if providerURLs[id] == "" || preset.Name == "" || preset.Hint == "" || preset.Capped != needsBudget(id) {
			t.Errorf("%s metadata does not match its desktop editor", id)
		}
		listed[id] = true
	}
	if !directory.Providers["bilibili"].Anonymous || directory.Providers["cloudflare"].AccountLabel == "" {
		t.Error("missing special authentication fields")
	}
	for _, offer := range directory.Offers {
		if !listedOffer(raw, offer.URL) {
			t.Errorf("%s has an invalid official link", offer.ID)
		}
		if offer.Provider == "" {
			if offer.Reason == "" {
				t.Errorf("%s has no connection or explanation", offer.ID)
			}
			continue
		}
		if offer.Type == "app" || (offer.Provider != "kilo" && providerURLs[offer.Provider] == "") {
			t.Errorf("unexpected connection for %s via %s", offer.ID, offer.Provider)
		}
		if (offer.Access == "account") != (offer.Provider != "kilo" && needsBudget(offer.Provider)) {
			t.Errorf("%s has inconsistent budget requirements", offer.Provider)
		}
		listed[offer.Provider] = true
		// The permanent zero-price listing and the expiring credit offer
		// share one platform, with separate desktop configuration IDs.
		if offer.ID == "siliconflow" && offer.Provider == "siliconflow-free" {
			listed[offer.ID] = true
		}
	}
	for id, link := range providerURLs {
		u, err := url.Parse(link)
		if !listed[id] || err != nil || u.Scheme != "https" || u.Hostname() == "" || u.User != nil {
			t.Errorf("missing directory entry or invalid desktop link for %s", id)
		}
	}
}

func TestListedOfferRequiresExactHTTPSLink(t *testing.T) {
	const link = "https://example.test/path?a=1"
	const raw = `{"offers":[{"url":"https://example.test/path?a=1"}]}`
	if !listedOffer(raw, link) || listedOffer("{", link) || listedOffer("{}", link) {
		t.Fatal("unexpected link validation for a valid offer or invalid directory")
	}
	for _, other := range []string{link + "#extra", link + "&other=true", "https://example.test/", "https://other.test/"} {
		if listedOffer(raw, other) {
			t.Errorf("unlisted URL accepted: %q", other)
		}
	}
	for _, unsafe := range []string{"", "/path", "http://example.test/", "file:///tmp/path",
		"javascript:alert(1)", "https:///path", "https://user@example.test/", link + "\n", link + "\t"} {
		b, err := json.Marshal(map[string]any{"offers": []map[string]string{{"url": unsafe}}})
		if err != nil || listedOffer(string(b), unsafe) {
			t.Errorf("unsafe URL in directory: %q", unsafe)
		}
	}
}

func TestDirectoryProviderPersistence(t *testing.T) {
	work := isolatedSettings(t, "")
	t.Setenv("BILIBILI_FREE", "")
	g := &Gateway{}
	if err := g.SaveProvider("bilibili", "", "", ""); err != nil {
		t.Fatal(err)
	}
	if g.SaveProvider("bilibili", "unexpected", "", "") == nil {
		t.Fatal("anonymous translation accepted a key")
	}
	const key = "desktop-test-token"
	const account = "0123456789abcdef0123456789abcdef"
	if err := g.SaveCloudflare(key, " "+account+" "); err != nil {
		t.Fatal(err)
	}
	if g.SaveCloudflare(key, strings.Repeat("z", 32)) == nil || g.SaveCloudflare(account, account) == nil {
		t.Fatal("invalid Cloudflare account ID accepted")
	}
	entries, err := readProviders(work)
	if err != nil {
		t.Fatal(err)
	}
	if entry, ok := entries["bilibili"]; !ok || entry != (providerEntry{}) {
		t.Fatal("anonymous provider was lost or stored extra fields")
	}
	if entries["cloudflare"] != (providerEntry{Key: key, AccountID: account}) {
		t.Fatal("Cloudflare token or account ID did not round-trip")
	}
	settings, err := (&Gateway{}).ProviderSettings()
	if err != nil {
		t.Fatal(err)
	}
	view := settings["providers"].(map[string]any)
	bili := view["bilibili"].(map[string]any)
	cloud := view["cloudflare"].(map[string]any)
	if bili["managed"] != true || bili["enabled"] != true || bili["hasKey"] != false {
		t.Fatal("stored anonymous translation is not enabled without a key")
	}
	if cloud["managed"] != true || cloud["enabled"] != true || cloud["hasKey"] != true || cloud["accountId"] != account {
		t.Fatal("desktop did not restore the Cloudflare account")
	}
	if data, err := json.Marshal(settings); err != nil || strings.Contains(string(data), key) {
		t.Fatal("desktop settings exposed the Cloudflare token")
	}
}
