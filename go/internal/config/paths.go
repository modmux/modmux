package config

import (
	"cmp"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"github.com/modmux/modmux/go/internal/files"
)

const fileName = "config.json"

// HomeDir is the user's home folder. A shell such as Git Bash also sets HOME on
// Windows, and then it counts.
func HomeDir() string {
	return cmp.Or(os.Getenv("HOME"), os.Getenv("USERPROFILE"), ".")
}

func defaultDir() string { return filepath.Join(HomeDir(), ".modmux") }

// Dir is the folder with modmux's own files.
func Dir() string {
	if dir := os.Getenv("MODMUX_CONFIG_DIR"); strings.TrimSpace(dir) != "" {
		return dir
	}
	return defaultDir()
}

// ServiceDir is the folder that the login service uses. It gets neither
// MODMUX_CONFIG_DIR nor the HOME that a shell can set on Windows.
func ServiceDir() string {
	profile := os.Getenv("USERPROFILE")
	if runtime.GOOS != "windows" || profile == "" {
		return defaultDir()
	}
	return windowsServiceDir(filepath.Join(profile, ".modmux"), defaultDir())
}

func windowsServiceDir(profileDir, homeDir string) string {
	// The service saves its config at every start, unless it also gets HOME.
	isProfileUsed := files.Exists(filepath.Join(profileDir, fileName))
	isHomeUsed := files.Exists(filepath.Join(homeDir, fileName))
	if isProfileUsed || !isHomeUsed {
		return profileDir
	}
	return homeDir
}
