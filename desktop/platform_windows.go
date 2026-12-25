package main

import (
	"context"
	"os"
	"os/exec"
	"syscall"

	"github.com/egoist/mygo"
	"golang.org/x/sys/windows"
)

func webViewReady() bool {
	if mygo.WebViewAvailable() {
		return true
	}
	title, _ := windows.UTF16PtrFromString(displayName)
	message, _ := windows.UTF16PtrFromString("请先安装 Microsoft Edge WebView2 Runtime，再重新打开 TF。\nPlease install Microsoft Edge WebView2 Runtime and restart TF.")
	windows.MessageBox(0, message, title, windows.MB_OK|windows.MB_ICONERROR)
	return false
}

// Callers build or validate each URL. Pass it directly to the registered
// handler, never through cmd.exe (query strings can contain shell operators).
func openExternal(link, _ string) error {
	target, err := windows.UTF16PtrFromString(link)
	if err != nil {
		return err
	}
	return windows.ShellExecute(0, nil, target, nil, nil, windows.SW_SHOWNORMAL)
}

func backgroundCommand(ctx context.Context, binary string, args ...string) *exec.Cmd {
	cmd := exec.CommandContext(ctx, binary, args...)
	cmd.SysProcAttr = &syscall.SysProcAttr{CreationFlags: windows.CREATE_NO_WINDOW}
	return cmd
}

// Match O_NOFOLLOW when reading a downloaded archive. Windows builds never
// install macOS updates, but archive validation is shared.
func openArchiveFile(path string) (*os.File, error) {
	name, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return nil, err
	}
	h, err := windows.CreateFile(name, windows.GENERIC_READ, windows.FILE_SHARE_READ, nil, windows.OPEN_EXISTING, windows.FILE_FLAG_OPEN_REPARSE_POINT, 0)
	if err != nil {
		return nil, err
	}
	return os.NewFile(uintptr(h), path), nil
}
