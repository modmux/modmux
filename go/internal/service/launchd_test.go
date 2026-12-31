package service

import (
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/modmux/modmux/go/internal/files"
	"github.com/modmux/modmux/go/internal/process"
	"github.com/modmux/modmux/go/internal/testsystem"
)

// What "launchctl print" does in each state, as seen on macOS 27.
var launchctlPrint = map[string]process.Result{
	"running":     {Stdout: "\tstate = running\n\tpid = 42\n"},
	"starting":    {Stdout: "\tstate = spawn scheduled\n"},
	"stopping":    {Stdout: "\tstate = SIGTERMed\n\tpid = 42\n"},
	"stopped":     {Stdout: "\tstate = not running\n\t\tpid = 7\n"},
	"notLoaded":   {Code: 113, Stderr: "Could not find service\n"},
	"noDesktop":   {Code: 112, Stderr: "Could not find domain for user gui: 501\n"},
	"unreachable": {Code: 125, Stderr: "Not permitted\n"},
}

type fakeLaunchd struct {
	state   atomic.Value
	actions map[string]func() process.Result
	calls   []string
}

func newLaunchd(t *testing.T, state string) (*launchd, *fakeLaunchd) {
	fake := &fakeLaunchd{actions: map[string]func() process.Result{}}
	fake.state.Store(state)
	launchctl := func(_ process.Options, args []string) (process.Result, error) {
		fake.calls = append(fake.calls, args[0])
		if args[0] == "print" {
			return launchctlPrint[fake.state.Load().(string)], nil
		}
		if action := fake.actions[args[0]]; action != nil {
			return action(), nil
		}
		return process.Result{}, nil
	}
	return &launchd{run: testsystem.Programs{"launchctl": launchctl}.Runner(), home: testsystem.TempHome(t), userID: 501}, fake
}

// become changes the state at once, and to a second one a moment later.
func (f *fakeLaunchd) become(state, later string, code int) func() process.Result {
	return func() process.Result {
		f.state.Store(state)
		if later != "" {
			time.AfterFunc(150*time.Millisecond, func() { f.state.Store(later) })
		}
		return process.Result{Code: code}
	}
}

func exitWith(code int) func() process.Result {
	return func() process.Result { return process.Result{Code: code} }
}

func TestLaunchdReadProcess(t *testing.T) {
	for state, want := range map[string]Process{
		"running": {Running, 42}, "starting": {Running, 0}, "stopping": {Running, 42},
		"stopped": {Stopped, 0}, "notLoaded": {Stopped, 0}, "noDesktop": {Stopped, 0},
	} {
		l, _ := newLaunchd(t, state)
		if got, err := l.ReadProcess(ctx); got != want || err != nil {
			t.Errorf("%s: got %v, %v", state, got, err)
		}
	}
	l, _ := newLaunchd(t, "unreachable")
	_, err := l.ReadProcess(ctx)
	testsystem.ExpectError(t, err, "Not permitted")
	if running, err := l.CheckRunning(ctx); running || err != nil {
		t.Errorf("without a service: got %v, %v", running, err)
	}
	writeFile(t, l.plistPath(), "old")
	_, err = l.CheckRunning(ctx)
	testsystem.ExpectError(t, err, "Not permitted")
}

func TestLaunchdStop(t *testing.T) {
	l, fake := newLaunchd(t, "running")
	fake.actions["stop"] = fake.become("stopping", "stopped", 0)
	testsystem.NoError(t, l.Stop(ctx))
	if fake.state.Load() != "stopped" {
		t.Error("did not wait for the service to end")
	}
	for _, state := range []string{"stopped", "notLoaded", "noDesktop"} {
		l, fake := newLaunchd(t, state)
		fake.actions["stop"] = exitWith(3)
		testsystem.NoError(t, l.Stop(ctx))
	}
	for state, message := range map[string]string{"running": "launchctl stop failed (exit 1)", "unreachable": "Not permitted"} {
		l, fake := newLaunchd(t, state)
		fake.actions["stop"] = exitWith(1)
		testsystem.ExpectError(t, l.Stop(ctx), message)
	}
}

func TestLaunchdInstallReplacesAServiceOnceItHasEnded(t *testing.T) {
	program := putOnPath(t)
	l, fake := newLaunchd(t, "running")
	writeFile(t, l.plistPath(), "old")
	fake.actions["bootout"] = fake.become("stopping", "notLoaded", launchdInProgress)
	fake.actions["bootstrap"] = func() process.Result {
		if fake.state.Load() != "notLoaded" {
			return process.Result{Code: 5}
		}
		return fake.become("running", "", 0)()
	}
	_, err := l.Install(ctx)
	testsystem.NoError(t, err)
	plist, _ := os.ReadFile(l.plistPath())
	if !strings.Contains(string(plist), "<string>"+program+"</string>") {
		t.Errorf("got %s", plist)
	}
}

func TestLaunchdInstallChangesNothingAfterAFailure(t *testing.T) {
	for state, message := range map[string]string{
		"running":     "launchctl bootout failed (exit 5)",
		"stopped":     "launchctl bootout failed (exit 5)",
		"unreachable": "Not permitted",
		"noDesktop":   "Sign in on this Mac's desktop",
	} {
		putOnPath(t)
		l, fake := newLaunchd(t, state)
		writeFile(t, l.plistPath(), "old")
		fake.actions["bootout"] = exitWith(5)
		_, err := l.Install(ctx)
		testsystem.ExpectError(t, err, message)
		plist, _ := os.ReadFile(l.plistPath())
		entries, _ := os.ReadDir(filepath.Dir(l.plistPath()))
		if string(plist) != "old" || len(entries) != 1 || slices.Contains(fake.calls, "bootstrap") {
			t.Errorf("%s: changed something", state)
		}
	}
}

func TestLaunchdUninstall(t *testing.T) {
	for _, test := range []struct {
		state, next string
		code        int
		removed     bool
	}{
		{"running", "notLoaded", 0, true},
		{"notLoaded", "notLoaded", 3, true},
		{"stopped", "stopped", 5, true}, // It is gone after the next sign-in.
		{"noDesktop", "noDesktop", 112, true},
		{"running", "running", 5, false},
		{"unreachable", "unreachable", 5, false},
	} {
		l, fake := newLaunchd(t, test.state)
		writeFile(t, l.plistPath(), "old")
		fake.actions["bootout"] = fake.become(test.next, "", test.code)
		removed, err := l.Uninstall(ctx)
		if removed != test.removed || (err == nil) != test.removed || files.Exists(l.plistPath()) == test.removed {
			t.Errorf("%+v: got %v, %v", test, removed, err)
		}
	}
}

func TestLaunchdStartNeedsADesktopSession(t *testing.T) {
	l, fake := newLaunchd(t, "noDesktop")
	fake.actions["start"] = exitWith(3)
	testsystem.ExpectError(t, l.Start(ctx), "Sign in on this Mac's desktop")
	fake.state.Store("notLoaded")
	testsystem.ExpectError(t, l.Start(ctx), "launchctl start failed (exit 3)")
}
