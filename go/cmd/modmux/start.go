package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"strings"
	"time"

	"github.com/modmux/modmux/go/internal/config"
	"github.com/modmux/modmux/go/internal/logfile"
	"github.com/modmux/modmux/go/internal/service"
)

func runStart([]string) error {
	ctx := context.Background()
	if err := ensureCanStart(ctx); err != nil {
		return err
	}
	if service.NewManager().IsInstalled(ctx) {
		// A mistake in the settings would keep the service from starting.
		if _, err := config.Load(); err != nil {
			return err
		}
		return startLoginService(ctx)
	}
	port, already, err := service.NewBackground().Start(ctx)
	if err != nil {
		return err
	}
	reportRunning(port, already)
	warnAboutAgents(port)
	return nil
}

// warnAboutAgents stands in for changing the agents' files, which 0.9.0 does when
// modmux has to use another port.
func warnAboutAgents(port int) {
	settings, err := config.Load()
	if err != nil {
		return
	}
	for _, agent := range settings.Agents {
		if !strings.HasSuffix(agent.Endpoint, fmt.Sprintf(":%d", port)) {
			fmt.Fprintf(os.Stderr, "Warning: %s still uses %s. Changing it is not part of this experiment.\n", agent.Name, agent.Endpoint)
		}
	}
}

func reportRunning(port int, already bool) {
	state := "running"
	if already {
		state = "already running"
	}
	fmt.Printf("Modmux is %s on http://localhost:%d\n", state, port)
}

func startLoginService(ctx context.Context) error {
	manager := service.NewManager()
	if port, found := service.FindRunning(ctx, manager); found {
		reportRunning(port, true)
		return nil
	}
	startedAt := time.Now()
	if err := manager.Start(ctx); err != nil {
		return err
	}
	return confirmStarted(ctx, manager, startedAt)
}

// confirmStarted says where the login service runs, once it answers.
func confirmStarted(ctx context.Context, manager service.Manager, startedAt time.Time) error {
	result := service.WaitForStart(ctx, manager, startedAt)
	log := logfile.ServicePath()
	if result.IsSilent {
		return fmt.Errorf("Modmux has not answered on port %d yet. It may still be starting.\n"+
			"Check it with 'modmux status', or see %s. If that does not help, run 'modmux restart'.", result.Port, log)
	}
	if result.State == service.Running {
		reportRunning(result.Port, false)
		return nil
	}
	isRetrying := result.State == service.Retrying
	message := "Modmux did not start"
	if isRetrying {
		message = "Modmux is not running yet"
	}
	if result.LogError != "" {
		message += ". Its log says: " + result.LogError
	} else {
		message += ". For the reason, see " + log + ". If that says nothing, the program may have been moved or deleted: run 'modmux install-service' to set up the login service again."
	}
	if isRetrying {
		message += "\nIts login service keeps trying to start it."
	}
	return errors.New(message)
}
