//go:build unix

package process

import (
	"context"
	"os"
	"runtime"
	"strconv"
	"strings"
	"syscall"
)

func detached() *syscall.SysProcAttr { return &syscall.SysProcAttr{Setsid: true} }

// Exists reports whether there is a process that this user may signal.
func Exists(pid int) bool { return syscall.Kill(pid, 0) == nil }

// Terminate asks a process to end.
func Terminate(pid int) error { return syscall.Kill(pid, syscall.SIGTERM) }

// CommandLine returns how a process was started, also for other users' processes.
func CommandLine(pid int) (string, error) {
	commandLine := ""
	if runtime.GOOS == "linux" {
		contents, _ := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/cmdline")
		commandLine = strings.ReplaceAll(string(contents), "\x00", " ")
	} else {
		// Without a UTF-8 locale, ps replaces letters such as "é".
		result, err := Run(context.Background(), Options{}, "/usr/bin/env",
			"LC_ALL=en_US.UTF-8", "ps", "-ww", "-o", "command=", "-p", strconv.Itoa(pid))
		if err == nil && result.OK() {
			commandLine = result.Stdout
		}
	}
	if commandLine = strings.TrimSpace(commandLine); commandLine != "" {
		return commandLine, nil
	}
	if Exists(pid) {
		return "", ErrHidden
	}
	return "", ErrNotRunning
}

// Image is only needed on Windows, where a command line can be hidden.
func Image(int) (string, error) { return "", ErrHidden }

// UserSID is only needed on Windows.
func UserSID() (string, error) { return "", ErrHidden }
