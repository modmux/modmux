package service

import (
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"

	"github.com/BurntSushi/toml"
	"github.com/modmux/modmux/go/internal/config"
	"github.com/modmux/modmux/go/internal/files"
)

// findProgram returns the modmux that a login service should start.
func findProgram() (string, error) {
	names := []string{"modmux"}
	if runtime.GOOS == "windows" {
		names = []string{"modmux.exe", "modmux.cmd", "modmux.bat", "modmux"}
	}
	home := config.HomeDir()
	dirs := append(filepath.SplitList(os.Getenv("PATH")),
		filepath.Join(home, ".local", "bin"), filepath.Join(home, "go", "bin"))
	for _, dir := range dirs {
		if dir == "" {
			continue
		}
		for _, name := range names {
			if program := filepath.Join(dir, name); files.IsFile(program) {
				return pathAcrossMiseUpgrades(program), nil
			}
		}
	}
	return "", errNotOnPath
}

// pathAcrossMiseUpgrades returns a path that stays right after an upgrade: mise
// deletes a version's folder some time later, but moves its links.
func pathAcrossMiseUpgrades(program string) string {
	toolDir, isMise := findMiseTool(program)
	if !isMise {
		return program
	}
	pathInTool, err := filepath.Rel(toolDir, program)
	if err != nil {
		return program
	}
	_, pathInVersion, _ := strings.Cut(pathInTool, string(filepath.Separator))

	// Leads to the version in use outside any project. Older mise does not make it.
	global := filepath.Join(toolDir, "global", pathInVersion)
	if files.IsFile(global) {
		return global
	}
	// Leads to the newest version, even if the user selected another one.
	latest := filepath.Join(toolDir, "latest", pathInVersion)
	if leadToSameFile(latest, program) {
		return latest
	}
	return program
}

func leadToSameFile(a, b string) bool {
	infoA, errA := os.Stat(a)
	infoB, errB := os.Stat(b)
	return errA == nil && errB == nil && os.SameFile(infoA, infoB)
}

// miseRecord is what mise notes about a tool that it installed.
type miseRecord struct {
	Short string `toml:"short"`
	Full  string `toml:"full"`
}

var modmuxBackend = regexp.MustCompile(`(?i)[:/]modmux/modmux(\[|$)`)

// findMiseTool returns the folder in which mise keeps the versions of modmux, if
// program is in one.
func findMiseTool(program string) (toolDir string, found bool) {
	for dir := filepath.Dir(program); dir != filepath.Dir(dir); dir = filepath.Dir(dir) {
		if record := readMiseRecord(dir); record.Short != "" && record.Full != "" {
			return dir, modmuxBackend.MatchString(record.Full)
		}
	}
	return "", false
}

// readMiseRecord looks in three places, because it depends on mise's version.
func readMiseRecord(toolDir string) miseRecord {
	var record miseRecord
	if _, err := toml.DecodeFile(filepath.Join(toolDir, ".mise.backend.toml"), &record); err == nil {
		return record
	}
	var allTools map[string]miseRecord
	if _, err := toml.DecodeFile(filepath.Join(filepath.Dir(toolDir), ".mise-installs.toml"), &allTools); err == nil {
		if listed, ok := allTools[filepath.Base(toolDir)]; ok {
			return listed
		}
	}
	contents, err := os.ReadFile(filepath.Join(toolDir, ".mise.backend"))
	if err != nil {
		return miseRecord{}
	}
	short, rest, _ := strings.Cut(string(contents), "\n")
	full, _, _ := strings.Cut(rest, "\n")
	return miseRecord{Short: strings.TrimSpace(short), Full: strings.TrimSpace(full)}
}
