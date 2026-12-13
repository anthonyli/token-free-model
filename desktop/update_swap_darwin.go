package main

import (
	"errors"
	"os"
	"path/filepath"

	"golang.org/x/sys/unix"
)

func swapUpdate(app, staged string, original os.FileInfo) error {
	dir, err := os.Open(filepath.Dir(app))
	if err != nil {
		return err
	}
	defer dir.Close()
	if err := unix.Flock(int(dir.Fd()), unix.LOCK_EX|unix.LOCK_NB); err != nil {
		return err
	}
	info, err := os.Lstat(app)
	if err != nil || !os.SameFile(original, info) {
		return errors.New("应用已被替换")
	}
	return unix.RenamexNp(app, staged, unix.RENAME_SWAP)
}
