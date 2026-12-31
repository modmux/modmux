package service

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/modmux/modmux/go/internal/files"
	"github.com/modmux/modmux/go/internal/process"
)

const unitName = "modmux.service"

// systemd runs modmux as a service of the user on Linux.
type systemd struct {
	run  process.Runner
	home string
}

func (s *systemd) unitPath() string {
	return filepath.Join(s.home, ".config", "systemd", "user", unitName)
}

func unitFor(program, home string) string {
	log := filepath.Join(home, ".modmux", "modmux.log")
	return fmt.Sprintf(`[Unit]
Description=Modmux — GitHub Copilot gateway for coding agents
After=network.target

[Service]
Type=simple
ExecStart=%s --daemon
StandardOutput=append:%s
StandardError=append:%[2]s
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
`, program, log)
}

// systemctl fails only if there is no systemctl.
func (s *systemd) systemctl(ctx context.Context, args ...string) (process.Result, error) {
	result, err := s.run(ctx, process.Options{}, "systemctl", append([]string{"--user"}, args...)...)
	if err != nil {
		return result, errors.New("Could not find systemctl, which controls the Modmux service.\n" +
			"If this is a container, run modmux outside it, where you installed the service.")
	}
	return result, nil
}

func (s *systemd) mustSystemctl(ctx context.Context, args ...string) error {
	result, err := s.systemctl(ctx, args...)
	if err == nil && !result.OK() {
		err = fmt.Errorf("Command failed (exit %d): systemctl --user %s", result.Code, strings.Join(args, " "))
	}
	return err
}

// unitState is what "systemctl show" says about the service.
type unitState struct {
	active, sub string
	mainPID     int
}

// isStopped reports whether no process is left.
func (u unitState) isStopped() bool { return u.active == "inactive" || u.active == "failed" }

// readState fails if the user's systemd cannot be reached.
func (s *systemd) readState(ctx context.Context) (unitState, error) {
	result, err := s.systemctl(ctx, "show", "--property=ActiveState,SubState,MainPID", unitName)
	if err != nil {
		return unitState{}, err
	}
	if !result.OK() {
		return unitState{}, fmt.Errorf("Could not reach systemd for this user: %s\n"+
			"Sign in as this user directly, not with su or sudo.", strings.TrimSpace(result.Stderr))
	}
	var state unitState
	for line := range strings.Lines(result.Stdout) {
		name, value, _ := strings.Cut(strings.TrimSpace(line), "=")
		switch name {
		case "ActiveState":
			state.active = value
		case "SubState":
			state.sub = value
		case "MainPID":
			state.mainPID, _ = strconv.Atoi(value)
		}
	}
	return state, nil
}

func (s *systemd) IsInstalled(context.Context) bool { return files.Exists(s.unitPath()) }

func (s *systemd) IsRunning(ctx context.Context) bool {
	result, err := s.systemctl(ctx, "is-active", unitName)
	return err == nil && result.OK()
}

func (s *systemd) CheckRunning(ctx context.Context) (bool, error) {
	state, err := s.readState(ctx)
	if err != nil && !s.IsInstalled(ctx) {
		return false, nil
	}
	return err == nil && !state.isStopped(), err
}

func (s *systemd) ReadProcess(ctx context.Context) (Process, error) {
	state, err := s.readState(ctx)
	switch {
	case err != nil:
		return Process{}, err
	case state.isStopped():
		return Process{State: Stopped}, nil
	case strings.HasPrefix(state.sub, "auto-restart"):
		return Process{State: Retrying}, nil
	}
	return Process{State: Running, PID: state.mainPID}, nil
}

var errNoSystemd = errors.New("Autostart service support for Linux (non-systemd) is coming soon. " +
	"Run 'modmux start' manually after each login.")

func (s *systemd) hasSystemd(ctx context.Context) bool {
	result, err := s.run(ctx, process.Options{}, "systemctl", "--version")
	return err == nil && result.OK()
}

func (s *systemd) Install(ctx context.Context) (Installation, error) {
	if !s.hasSystemd(ctx) {
		return Installation{}, errNoSystemd
	}
	program, err := findProgram()
	if err != nil {
		return Installation{}, err
	}
	// Once the unit file exists, every command relies on systemd.
	if _, err := s.readState(ctx); err != nil {
		return Installation{}, err
	}
	if err := files.Write(s.unitPath(), []byte(unitFor(program, s.home)), 0); err != nil {
		return Installation{}, err
	}
	if err := s.mustSystemctl(ctx, "daemon-reload"); err != nil {
		return Installation{}, err
	}
	if err := s.mustSystemctl(ctx, "enable", "--now", unitName); err != nil {
		return Installation{}, err
	}
	return Installation{Program: program, Config: s.unitPath()}, nil
}

func (s *systemd) Uninstall(ctx context.Context) (bool, error) {
	if !s.IsInstalled(ctx) {
		return false, nil
	}
	if !s.hasSystemd(ctx) {
		return false, errNoSystemd
	}
	// First, because without the unit file the service is hard to stop.
	if err := s.Stop(ctx); err != nil {
		return false, err
	}
	s.systemctl(ctx, "disable", unitName)
	os.Remove(s.unitPath())
	s.systemctl(ctx, "daemon-reload")
	return true, nil
}

func (s *systemd) Start(ctx context.Context) error { return s.mustSystemctl(ctx, "start", unitName) }

// Stop relies on systemd to wait for the service, and to kill it if that takes
// too long.
func (s *systemd) Stop(ctx context.Context) error {
	result, err := s.systemctl(ctx, "stop", unitName)
	if err != nil || result.OK() {
		return err
	}
	// It also fails when systemd has not loaded the service.
	state, err := s.readState(ctx)
	if err != nil || state.isStopped() {
		return err
	}
	return fmt.Errorf("Could not stop the Modmux service: %s", strings.TrimSpace(result.Stderr))
}
