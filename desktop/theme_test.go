package main

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/egoist/mygo"
)

func TestDesktopTheme(t *testing.T) {
	work := isolatedSettings(t, "")
	if savedTheme() != mygo.ThemeSystem {
		t.Fatal("first launch must follow the system")
	}
	for _, mode := range []mygo.ThemeSource{mygo.ThemeLight, mygo.ThemeDark, mygo.ThemeSystem} {
		if err := saveTheme(mode); err != nil || savedTheme() != mode {
			t.Fatalf("could not restore %s: %v", mode, err)
		}
	}
	if err := saveTheme(mygo.ThemeDark); err != nil {
		t.Fatal(err)
	}
	if new(Gateway).SetTheme("invalid") == nil || savedTheme() != mygo.ThemeDark {
		t.Fatal("bad selection changed the preference")
	}
	path := filepath.Join(work, ".tfm", themeFile)
	if err := os.WriteFile(path, []byte("dark-extra"), 0600); err != nil {
		t.Fatal(err)
	}
	if savedTheme() != mygo.ThemeSystem {
		t.Fatal("invalid stored theme must fall back to system")
	}
}
