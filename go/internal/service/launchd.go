package service

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"

	"github.com/modmux/modmux/go/internal/files"
	"github.com/modmux/modmux/go/internal/process"
)

const launchdLabel = "com.modmux.modmux"

// Exit codes of launchctl. "launchctl error <code>" describes them.
const (
	launchdInProgress    = 36
	launchdNoSuchDomain  = 112
	launchdNoSuchService = 113
)

// launchd runs modmux as a LaunchAgent on macOS.
type launchd struct {
	run    process.Runner
	home   string
	userID int
}

func (l *launchd) plistPath() string {
	return filepath.Join(l.home, "Library", "LaunchAgents", launchdLabel+".plist")
}

func plistFor(program, home string) string {
	log := filepath.Join(home, ".modmux", "modmux.log")
	return fmt.Sprintf(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN"
  "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>%s</string>
  <key>ProgramArguments</key>
  <array>
    <string>%s</string>
    <string>--daemon</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <false/>
  <key>StandardOutPath</key>
  <string>%s</string>
  <key>StandardErrorPath</key>
  <string>%[3]s</string>
</dict>
</plist>
`, launchdLabel, program, log)
}

type agentState int

const (
	agentStopped agentState = iota
	agentRunning
	agentNotLoaded
	noDesktopSession
)

func (l *launchd) launchctl(ctx context.Context, args ...string) (process.Result, error) {
	return l.run(ctx, process.Options{}, "launchctl", args...)
}

func launchctlError(command string, result process.Result) error {
	problem := fmt.Sprintf("%s failed (exit %d)", command, result.Code)
	if reason := strings.TrimSpace(result.Stderr); reason != "" {
		problem += ": " + reason
	}
	return errors.New(problem)
}

var errNoDesktopSession = errors.New("The Modmux service only runs while you are signed in. " +
	"Sign in on this Mac's desktop, then try again.")

// domain is the user's desktop session, also when used over SSH.
func (l *launchd) domain() string { return fmt.Sprintf("gui/%d", l.userID) }

func (l *launchd) target() string { return l.domain() + "/" + launchdLabel }

// "launchctl print" indents the service's own properties with one tab.
var (
	launchdPID      = regexp.MustCompile(`(?m)^\tpid = (\d+)$`)
	launchdStarting = regexp.MustCompile(`(?m)^\tstate = spawn scheduled$`)
)

// readAgent returns a PID of 0 while a service starts. It fails if launchctl
// cannot tell.
func (l *launchd) readAgent(ctx context.Context) (state agentState, pid int, err error) {
	result, err := l.launchctl(ctx, "print", l.target())
	switch {
	case err != nil:
		return 0, 0, err
	case result.Code == launchdNoSuchService:
		return agentNotLoaded, 0, nil
	case result.Code == launchdNoSuchDomain:
		return noDesktopSession, 0, nil
	case !result.OK():
		return 0, 0, fmt.Errorf("Could not check the Modmux service: %w\n"+
			"Sign in as this user directly, not with su or sudo.", launchctlError("launchctl print", result))
	}
	if match := launchdPID.FindStringSubmatch(result.Stdout); match != nil {
		pid, _ = strconv.Atoi(match[1])
		return agentRunning, pid, nil
	}
	if launchdStarting.MatchString(result.Stdout) {
		return agentRunning, 0, nil
	}
	return agentStopped, 0, nil
}

func (l *launchd) IsInstalled(context.Context) bool { return files.Exists(l.plistPath()) }

func (l *launchd) IsRunning(ctx context.Context) bool {
	running, _ := l.CheckRunning(ctx)
	return running
}

func (l *launchd) CheckRunning(ctx context.Context) (bool, error) {
	state, _, err := l.readAgent(ctx)
	if err != nil && !l.IsInstalled(ctx) {
		return false, nil
	}
	return err == nil && state == agentRunning, err
}

func (l *launchd) ReadProcess(ctx context.Context) (Process, error) {
	state, pid, err := l.readAgent(ctx)
	if err != nil || state != agentRunning {
		return Process{State: Stopped}, err
	}
	return Process{State: Running, PID: pid}, nil
}

func (l *launchd) Install(ctx context.Context) (Installation, error) {
	program, err := findProgram()
	if err != nil {
		return Installation{}, err
	}
	state, _, err := l.readAgent(ctx)
	if err != nil {
		return Installation{}, err
	}
	if state == noDesktopSession {
		return Installation{}, errNoDesktopSession
	}
	// Until the old service has ended, a failure must leave it as it was.
	newPlist := l.plistPath() + ".new"
	if err := files.Write(newPlist, []byte(plistFor(program, l.home)), 0); err != nil {
		return Installation{}, err
	}
	err = l.unload(ctx)
	if err == nil {
		err = os.Rename(newPlist, l.plistPath())
	}
	if err != nil {
		os.Remove(newPlist)
		return Installation{}, err
	}
	result, err := l.launchctl(ctx, "bootstrap", l.domain(), l.plistPath())
	if err == nil && !result.OK() {
		err = launchctlError("launchctl bootstrap", result)
	}
	return Installation{Program: program, Config: l.plistPath()}, err
}

// unload ends the service and makes launchd forget it.
func (l *launchd) unload(ctx context.Context) error {
	isUnloaded := func() (bool, error) {
		state, _, err := l.readAgent(ctx)
		return state == agentNotLoaded || state == noDesktopSession, err
	}
	result, err := l.launchctl(ctx, "bootout", l.target())
	if err != nil {
		return err
	}
	if result.OK() || result.Code == launchdInProgress {
		// launchctl returns before the service has ended.
		return waitUntilStopped(ctx, isUnloaded)
	}
	if unloaded, err := isUnloaded(); unloaded || err != nil {
		return err
	}
	return launchctlError("Could not stop the Modmux service: launchctl bootout", result)
}

func (l *launchd) Uninstall(ctx context.Context) (bool, error) {
	if !l.IsInstalled(ctx) {
		return false, nil
	}
	if unloadErr := l.unload(ctx); unloadErr != nil {
		// Without its plist, a stopped service is gone after the next sign-in.
		state, _, err := l.readAgent(ctx)
		if err != nil {
			return false, err
		}
		if state != agentStopped {
			return false, unloadErr
		}
	}
	os.Remove(l.plistPath())
	return true, nil
}

func (l *launchd) Start(ctx context.Context) error {
	result, err := l.launchctl(ctx, "start", launchdLabel)
	if err != nil || result.OK() {
		return err
	}
	state, _, err := l.readAgent(ctx)
	if err != nil {
		return err
	}
	if state == noDesktopSession {
		return errNoDesktopSession
	}
	return launchctlError("launchctl start", result)
}

func (l *launchd) Stop(ctx context.Context) error {
	isStopped := func() (bool, error) {
		state, _, err := l.readAgent(ctx)
		return state != agentRunning, err
	}
	// Unlike "launchctl kill", this also ends a service that ignores SIGTERM.
	result, err := l.launchctl(ctx, "stop", launchdLabel)
	if err != nil {
		return err
	}
	if stopped, err := isStopped(); stopped || err != nil {
		return err
	}
	if !result.OK() {
		return launchctlError("Could not stop the Modmux service: launchctl stop", result)
	}
	return waitUntilStopped(ctx, isStopped)
}
