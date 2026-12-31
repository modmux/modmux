package service

import (
	"context"
	"os"
	"slices"
	"strings"
	"testing"

	"github.com/modmux/modmux/go/internal/files"
	"github.com/modmux/modmux/go/internal/process"
	"github.com/modmux/modmux/go/internal/testsystem"
)

var ctx = context.Background()

const (
	noBus     = "Failed to connect to bus: No medium found"
	notLoaded = "Failed to stop modmux.service: Unit modmux.service not loaded."
)

// newSystemd has a systemctl whose "stop" fails with stopError. Without a state,
// it cannot reach the user's systemd at all.
func newSystemd(t *testing.T, stopError, state string) (*systemd, *[]string) {
	calls := &[]string{}
	systemctl := func(_ process.Options, args []string) (process.Result, error) {
		*calls = append(*calls, strings.Join(args, " "))
		switch {
		case slices.Contains(args, "stop"):
			return process.Result{Code: 1, Stderr: stopError}, nil
		case !slices.Contains(args, "show"):
			return process.Result{}, nil
		case state == "":
			return process.Result{Code: 1, Stderr: noBus}, nil
		}
		return process.Result{Stdout: "ActiveState=" + state + "\n"}, nil
	}
	return &systemd{run: testsystem.Programs{"systemctl": systemctl}.Runner(), home: testsystem.TempHome(t)}, calls
}

func TestSystemdStop(t *testing.T) {
	for _, state := range []string{"active", "activating", "deactivating"} {
		s, _ := newSystemd(t, "canceled", state)
		testsystem.ExpectError(t, s.Stop(ctx), "canceled")
		if running, err := s.CheckRunning(ctx); !running || err != nil {
			t.Errorf("%s: got %v, %v", state, running, err)
		}
	}
	for _, state := range []string{"inactive", "failed"} {
		s, _ := newSystemd(t, notLoaded, state)
		testsystem.NoError(t, s.Stop(ctx))
	}
	s, _ := newSystemd(t, noBus, "")
	testsystem.ExpectError(t, s.Stop(ctx), noBus)
}

func TestSystemdReadProcess(t *testing.T) {
	for output, want := range map[string]Process{
		"ActiveState=active\nSubState=running\nMainPID=42\n":         {Running, 42},
		"ActiveState=activating\nSubState=start\nMainPID=0\n":        {Running, 0},
		"ActiveState=activating\nSubState=auto-restart\nMainPID=0\n": {Retrying, 0},
		"ActiveState=inactive\nSubState=dead\nMainPID=0\n":           {Stopped, 0},
	} {
		s := &systemd{run: testsystem.Programs{"systemctl": testsystem.Always(0, output, "")}.Runner()}
		if got, err := s.ReadProcess(ctx); got != want || err != nil {
			t.Errorf("%q: got %v, %v", output, got, err)
		}
	}
}

func TestSystemdThatCannotBeReached(t *testing.T) {
	putOnPath(t)
	s, calls := newSystemd(t, noBus, "")
	if running, err := s.CheckRunning(ctx); running || err != nil {
		t.Errorf("without a service: got %v, %v", running, err)
	}
	_, err := s.Install(ctx)
	testsystem.ExpectError(t, err, noBus)
	if s.IsInstalled(ctx) {
		t.Error("wrote a unit file")
	}

	writeFile(t, s.unitPath(), "[Unit]")
	_, err = s.CheckRunning(ctx)
	testsystem.ExpectError(t, err, noBus)
	_, err = s.Uninstall(ctx)
	testsystem.ExpectError(t, err, noBus)
	if !s.IsInstalled(ctx) || slices.Contains(*calls, "--user disable modmux.service") {
		t.Error("removed a service that did not stop")
	}
	s.run = testsystem.Programs{}.Runner()
	testsystem.ExpectError(t, s.Stop(ctx), "outside it")
}

func TestSystemdInstallAndUninstall(t *testing.T) {
	program := putOnPath(t)
	s, calls := newSystemd(t, notLoaded, "inactive")
	installation, err := s.Install(ctx)
	testsystem.NoError(t, err)
	unit, _ := os.ReadFile(installation.Config)
	if installation.Program != program || !strings.Contains(string(unit), "\nExecStart="+program+" --daemon\n") {
		t.Errorf("got %+v and %s", installation, unit)
	}
	removed, err := s.Uninstall(ctx)
	if !removed || err != nil || files.Exists(installation.Config) {
		t.Errorf("got %v, %v", removed, err)
	}
	for _, want := range []string{"--user enable --now modmux.service", "--user disable modmux.service"} {
		if !slices.Contains(*calls, want) {
			t.Errorf("did not run %q", want)
		}
	}
}
