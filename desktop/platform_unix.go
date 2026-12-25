//go:build !windows

package main

import (
	"context"
	"os"
	"os/exec"
	"syscall"
	"time"
)

func webViewReady() bool { return true }

func openExternal(link, bundle string) error {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	args := []string{link}
	if bundle != "" {
		args = []string{"-b", bundle, link}
	}
	return exec.CommandContext(ctx, "/usr/bin/open", args...).Run()
}

func backgroundCommand(ctx context.Context, binary string, args ...string) *exec.Cmd {
	return exec.CommandContext(ctx, binary, args...)
}

func openArchiveFile(path string) (*os.File, error) {
	return os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
}
