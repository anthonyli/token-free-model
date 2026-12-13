package main

import (
	"archive/zip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
)

const (
	updateBundle     = appName + ".app"
	maxUpdateEntries = 4096
	maxUpdateBytes   = 512 << 20
)

func verifyArchive(path string, m updateManifest) error {
	f, err := openUpdateArchive(context.Background(), path, m)
	if err != nil {
		return err
	}
	return f.Close()
}

// Hash and unzip through the same descriptor, even if a new download replaces the path.
func openUpdateArchive(ctx context.Context, path string, m updateManifest) (*os.File, error) {
	if !m.valid() {
		return nil, errors.New("更新清单无效。")
	}
	f, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, err
	}
	info, err := f.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Size() != m.Bytes {
		f.Close()
		return nil, errors.New("更新包类型或大小与清单不符。")
	}
	hash := sha256.New()
	if err := copyUpdateBytes(ctx, hash, f, m.Bytes); err != nil {
		f.Close()
		return nil, err
	}
	if hex.EncodeToString(hash.Sum(nil)) != m.SHA256 {
		f.Close()
		return nil, errors.New("更新包校验失败。")
	}
	return f, nil
}

type updateReader struct {
	ctx context.Context
	io.Reader
}

func (r updateReader) Read(p []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	return r.Reader.Read(p)
}

func copyUpdateBytes(ctx context.Context, dst io.Writer, src io.Reader, size int64) error {
	n, err := io.Copy(dst, io.LimitReader(updateReader{ctx, src}, size+1))
	if err == nil && n != size {
		return errors.New("更新包文件大小异常。")
	}
	return err
}

func unpackUpdate(ctx context.Context, path, dest string, m updateManifest) error {
	f, err := openUpdateArchive(ctx, path, m)
	if err != nil {
		return err
	}
	defer f.Close()
	archive, err := zip.NewReader(f, m.Bytes)
	if err != nil {
		return err
	}
	if err := extractUpdate(ctx, archive, dest); err != nil {
		return err
	}
	return verifyUpdateBundle(ctx, filepath.Join(dest, updateBundle), m)
}

func extractUpdate(ctx context.Context, archive *zip.Reader, dest string) error {
	if len(archive.File) == 0 || len(archive.File) > maxUpdateEntries {
		return errors.New("更新包文件数量异常。")
	}
	root, err := os.OpenRoot(dest)
	if err != nil {
		return err
	}
	defer root.Close()
	remaining := uint64(maxUpdateBytes)
	for _, entry := range archive.File {
		if err := ctx.Err(); err != nil {
			return err
		}
		name := strings.TrimSuffix(entry.Name, "/")
		if !fs.ValidPath(name) || strings.ContainsAny(name, "\\:\x00") ||
			(name != updateBundle && !strings.HasPrefix(name, updateBundle+"/")) {
			return errors.New("更新包包含无效路径。")
		}
		if entry.Mode().Type() == fs.ModeDir && entry.UncompressedSize64 == 0 {
			if err := root.MkdirAll(name, 0755); err != nil {
				return err
			}
			continue
		}
		if !entry.Mode().IsRegular() || name == updateBundle || entry.UncompressedSize64 > remaining {
			return errors.New("更新包包含不支持的文件或解压后过大。")
		}
		remaining -= entry.UncompressedSize64
		if err := root.MkdirAll(filepath.Dir(name), 0755); err != nil {
			return err
		}
		in, err := entry.Open()
		if err != nil {
			return err
		}
		mode := fs.FileMode(0644) | (entry.Mode().Perm() & 0111)
		out, err := root.OpenFile(name, os.O_CREATE|os.O_EXCL|os.O_WRONLY, mode)
		if err != nil {
			in.Close()
			return err
		}
		err = copyUpdateBytes(ctx, out, in, int64(entry.UncompressedSize64))
		if err := errors.Join(err, in.Close(), out.Close()); err != nil {
			return err
		}
	}
	return nil
}

func verifyUpdateBundle(ctx context.Context, app string, m updateManifest) error {
	exe, err := os.Stat(filepath.Join(app, "Contents", "MacOS", appName))
	if err != nil || !exe.Mode().IsRegular() || exe.Mode()&0100 == 0 {
		return errors.New("新版应用缺少可执行的启动程序。")
	}
	verify := exec.CommandContext(ctx, "/usr/bin/codesign", "--verify", "--strict", "--deep", "-R", `=identifier "me.sangmu.token-free-model"`, app)
	if verify.Run() != nil {
		return errors.New("新版应用的签名或标识无效。")
	}
	details, err := exec.CommandContext(ctx, "/usr/bin/codesign", "-d", "--verbose=4", app).CombinedOutput()
	if err != nil || !strings.Contains(string(details), "\nCDHash="+m.CDHash+"\n") {
		return errors.New("新版应用的签名摘要与清单不符。")
	}
	plist := filepath.Join(app, "Contents", "Info.plist")
	for key, want := range map[string]string{
		"CFBundleVersion":            strconv.FormatInt(m.Build, 10),
		"CFBundleShortVersionString": m.Version,
		"CFBundleExecutable":         appName,
	} {
		value, err := exec.CommandContext(ctx, "/usr/bin/plutil", "-extract", key, "raw", "-o", "-", plist).Output()
		if err != nil || strings.TrimSuffix(string(value), "\n") != want {
			return errors.New("新版应用的版本或启动程序与清单不符。")
		}
	}
	return nil
}
