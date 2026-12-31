// Package service runs modmux in the background: as a process that "modmux
// start" leaves behind, or as a login service of the operating system.
package service

import (
	"context"
	"errors"
	"fmt"
	"os"
	"runtime"
	"time"

	"github.com/modmux/modmux/go/internal/config"
	"github.com/modmux/modmux/go/internal/process"
)

type State int

const (
	Stopped State = iota
	Running
	// Retrying means that it failed, and the system will start it again.
	Retrying
)

// Process is what the system says about the login service.
type Process struct {
	State State
	PID   int // 0 while the system does not know it, such as during a start
}

// Installation says what Install set up.
type Installation struct {
	Program string
	Config  string // Where the system keeps the service's settings
}

// Manager controls the login service.
type Manager interface {
	IsInstalled(ctx context.Context) bool
	// IsRunning is also false if the system cannot tell.
	IsRunning(ctx context.Context) bool
	// CheckRunning is like IsRunning, but fails if a service is installed and the
	// system cannot tell.
	CheckRunning(ctx context.Context) (bool, error)
	ReadProcess(ctx context.Context) (Process, error)
	// Install also starts the service, and replaces an earlier one.
	Install(ctx context.Context) (Installation, error)
	// Uninstall returns false if there was no service.
	Uninstall(ctx context.Context) (removed bool, err error)
	Start(ctx context.Context) error
	// Stop returns once the service has stopped.
	Stop(ctx context.Context) error
}

// NewManager returns the Manager for this system.
func NewManager() Manager {
	home := config.HomeDir()
	switch runtime.GOOS {
	case "darwin":
		return &launchd{run: process.Run, home: home, userID: os.Getuid()}
	case "windows":
		return newTaskScheduler()
	default:
		return &systemd{run: process.Run, home: home}
	}
}

const pollInterval = 100 * time.Millisecond

// stopTimeout is how long a service can take to stop.
const stopTimeout = 30 * time.Second

// waitUntil returns false if isDone stays false for too long.
func waitUntil(ctx context.Context, timeout time.Duration, isDone func() (bool, error)) (bool, error) {
	deadline := time.Now().Add(timeout)
	for {
		if done, err := isDone(); done || err != nil {
			return done, err
		}
		if !time.Now().Before(deadline) {
			return false, nil
		}
		select {
		case <-time.After(pollInterval):
		case <-ctx.Done():
			return false, ctx.Err()
		}
	}
}

func waitUntilStopped(ctx context.Context, isStopped func() (bool, error)) error {
	stopped, err := waitUntil(ctx, stopTimeout, isStopped)
	if err == nil && !stopped {
		err = fmt.Errorf("The Modmux service did not stop within %g seconds.", stopTimeout.Seconds())
	}
	return err
}

var errNotOnPath = errors.New("modmux is not on your PATH, so the login service cannot find it. Check that " +
	"the program's file is named modmux (modmux.exe on Windows) and that its " +
	"folder is in PATH, then run 'modmux install-service' again.")
