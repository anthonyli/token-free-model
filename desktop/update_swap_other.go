//go:build !darwin

package main

import "os"

func swapUpdate(string, string, os.FileInfo) error { return os.ErrInvalid }
