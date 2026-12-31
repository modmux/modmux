package service

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"

	"github.com/modmux/modmux/go/internal/testsystem"
)

const miseName = "github:modmux/modmux"

func programName() string {
	if runtime.GOOS == "windows" {
		return "modmux.exe"
	}
	return "modmux"
}

func writeFile(t *testing.T, path, contents string) string {
	t.Helper()
	testsystem.NoError(t, os.MkdirAll(filepath.Dir(path), 0o777))
	testsystem.NoError(t, os.WriteFile(path, []byte(contents), 0o777))
	return path
}

// putOnPath makes modmux the only program on PATH.
func putOnPath(t *testing.T) string {
	program := writeFile(t, filepath.Join(t.TempDir(), programName()), "")
	t.Setenv("PATH", filepath.Dir(program))
	return program
}

// miseTool creates the folder of a tool, with these versions.
func miseTool(t *testing.T, folder, record string, versions ...string) string {
	dir := filepath.Join(t.TempDir(), "installs", folder)
	writeFile(t, filepath.Join(dir, ".mise.backend.toml"), record)
	for _, version := range versions {
		writeFile(t, filepath.Join(dir, version, programName()), "")
	}
	return dir
}

func link(t *testing.T, toolDir, name, version string) {
	t.Helper()
	if err := os.Symlink(filepath.Join(toolDir, version), filepath.Join(toolDir, name)); err != nil {
		t.Skip("this user may not create links: ", err)
	}
}

func TestFindMiseTool(t *testing.T) {
	for _, test := range []struct {
		backend string
		want    bool
	}{
		{miseName, true},
		{"ubi:modmux/modmux", true},
		{"github:Modmux/modmux", true},
		{miseName + "[bin=modmux]", true},
		{"core:node", false},
		{"github:someone/modmux", false},
		{miseName + "-extras", false},
	} {
		dir := miseTool(t, "tool", "short = \"mm\"\nfull = \""+test.backend+"\"\nexplicit_backend = true\n", "0.9.0")
		if _, found := findMiseTool(filepath.Join(dir, "0.9.0", programName())); found != test.want {
			t.Errorf("%s: got %v", test.backend, found)
		}
	}
}

func TestFindMiseToolReadsOlderRecords(t *testing.T) {
	dir := miseTool(t, "tool", "short = ", "0.9.0") // Damaged
	program := filepath.Join(dir, "0.9.0", programName())
	if _, found := findMiseTool(program); found {
		t.Error("found a tool without a record")
	}
	writeFile(t, filepath.Join(dir, ".mise.backend"), miseName+"\n"+miseName+"\n")
	if _, found := findMiseTool(program); !found {
		t.Error("did not read the record of mise 2025.10")
	}
	writeFile(t, filepath.Join(filepath.Dir(dir), ".mise-installs.toml"), "[tool]\nshort = \"n\"\nfull = \"core:node\"\n")
	if _, found := findMiseTool(program); found {
		t.Error("did not read the list of mise 2026.3 first")
	}
}

func TestFindProgramFollowsMise(t *testing.T) {
	record := "short = \"" + miseName + "\"\nfull = \"" + miseName + "\"\n"
	dir := miseTool(t, "modmux", record, "0.8.0", "0.9.0")
	t.Setenv("PATH", filepath.Join(dir, "0.8.0"))
	expect := func(version string) {
		t.Helper()
		got, err := findProgram()
		testsystem.NoError(t, err)
		if want := filepath.Join(dir, version, programName()); got != want {
			t.Errorf("got %s, want %s", got, want)
		}
	}
	expect("0.8.0")
	link(t, dir, "latest", "0.9.0")
	expect("0.8.0") // The newest version is not the selected one.
	t.Setenv("PATH", filepath.Join(dir, "0.9.0"))
	expect("latest")
	link(t, dir, "global", "0.8.0")
	expect("global")
}

func TestFindProgramSaysThatItMustBeOnPath(t *testing.T) {
	testsystem.TempHome(t)
	t.Setenv("PATH", t.TempDir())
	_, err := findProgram()
	testsystem.ExpectError(t, err, "not on your PATH")
}
