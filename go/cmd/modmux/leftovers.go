package main

import (
	"cmp"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"github.com/modmux/modmux/go/internal/config"
)

// removeUpgradeLeftovers deletes what upgrades of earlier versions left behind.
func removeUpgradeLeftovers() {
	// The mise hook of modmux 0.8.0 and earlier can restart the old version.
	configHome := cmp.Or(os.Getenv("XDG_CONFIG_HOME"), filepath.Join(config.HomeDir(), ".config"))
	os.Remove(filepath.Join(configHome, "mise", "conf.d", "modmux-restart.toml"))

	// Windows cannot delete a program while the upgrade that replaced it runs.
	if runtime.GOOS == "windows" {
		if program, err := os.Executable(); err == nil {
			removeReplacedPrograms(program)
		}
	}
}

// removeReplacedPrograms skips old programs that still run.
func removeReplacedPrograms(program string) {
	entries, err := os.ReadDir(filepath.Dir(program))
	if err != nil {
		return
	}
	for _, entry := range entries {
		suffix, isRelated := strings.CutPrefix(entry.Name(), filepath.Base(program))
		if isRelated && (strings.HasPrefix(suffix, ".upgrade-old") || strings.HasPrefix(suffix, ".upgrade-helper")) {
			os.Remove(filepath.Join(filepath.Dir(program), entry.Name()))
		}
	}
}
