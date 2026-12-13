package main

import (
	"crypto/rand"
	"errors"
	"io"
	"os"

	"github.com/egoist/mygo"
)

const themeFile = "theme"

func validTheme(mode mygo.ThemeSource) bool {
	return mode == mygo.ThemeSystem || mode == mygo.ThemeLight || mode == mygo.ThemeDark
}

// Restore before creating the first window. A missing or damaged preference
// must never stop the gateway from starting.
func savedTheme() mygo.ThemeSource {
	_, work, err := gatewayDirectories()
	if err != nil {
		return mygo.ThemeSystem
	}
	dir, err := providerDir(work, false)
	if err != nil || dir == nil {
		return mygo.ThemeSystem
	}
	defer dir.Close()
	info, err := dir.Lstat(themeFile)
	if err != nil || !info.Mode().IsRegular() {
		return mygo.ThemeSystem
	}
	file, err := dir.Open(themeFile)
	if err != nil {
		return mygo.ThemeSystem
	}
	defer file.Close()
	// One byte past the longest valid setting rejects a truncated prefix.
	raw, err := io.ReadAll(io.LimitReader(file, int64(len(mygo.ThemeSystem)+1)))
	if mode := mygo.ThemeSource(raw); err == nil && validTheme(mode) {
		return mode
	}
	return mygo.ThemeSystem
}

func (*Gateway) Theme() string {
	return string(mygo.Theme.Source())
}

func (*Gateway) SetTheme(value string) error {
	mode := mygo.ThemeSource(value)
	if err := saveTheme(mode); err != nil {
		return err
	}
	mygo.Theme.SetSource(mode)
	return nil
}

func saveTheme(mode mygo.ThemeSource) error {
	if !validTheme(mode) {
		return errors.New("未知主题")
	}
	_, work, err := gatewayDirectories()
	if err != nil {
		return err
	}
	dir, err := providerDir(work, true)
	if err != nil {
		return err
	}
	defer dir.Close()
	// Replace just the preference, without touching provider settings or
	// restarting the gateway. Rename also avoids following an existing link.
	temp := ".theme-" + rand.Text()
	file, err := dir.OpenFile(temp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	defer dir.Remove(temp)
	_, err = file.WriteString(string(mode))
	if closeErr := file.Close(); err != nil || closeErr != nil || dir.Rename(temp, themeFile) != nil {
		return errors.New("保存主题失败")
	}
	return nil
}
