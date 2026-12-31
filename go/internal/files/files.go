// Package files writes files in the way that a running modmux expects.
package files

import (
	"io/fs"
	"os"
	"path/filepath"
)

// Private is for files that hold secrets.
const Private fs.FileMode = 0o600

// Write replaces the contents of a file, and creates it and its folder if
// needed. A mode other than 0 also applies to an existing file.
func Write(path string, contents []byte, mode fs.FileMode) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o777); err != nil {
		return err
	}
	createMode := mode
	if mode == 0 {
		createMode = 0o666
	}
	file, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE, createMode)
	if err != nil {
		return err
	}
	defer file.Close()
	// Before writing, so that other users can never read a secret.
	if mode != 0 {
		if err := file.Chmod(mode); err != nil {
			return err
		}
	}
	// Another modmux can be reading. Shortening last means that it never sees an
	// empty file.
	if _, err := file.Write(contents); err != nil {
		return err
	}
	if err := file.Truncate(int64(len(contents))); err != nil {
		return err
	}
	return file.Close()
}

func Exists(path string) bool {
	_, err := os.Stat(path)
	return err == nil
}

// IsFile also follows links.
func IsFile(path string) bool {
	info, err := os.Stat(path)
	return err == nil && info.Mode().IsRegular()
}
