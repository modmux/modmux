package main

import (
	"cmp"
	"context"
	"fmt"
	"strings"

	"github.com/modmux/modmux/go/internal/config"
	"github.com/modmux/modmux/go/internal/credentials"
	"github.com/modmux/modmux/go/internal/service"
)

// runStatus leaves out the usage of Copilot, which needs the provider's client.
func runStatus([]string) error {
	ctx := context.Background()
	manager, background := service.NewManager(), service.NewBackground()
	isInstalled := manager.IsInstalled(ctx)
	isRunning := background.IsRunning()

	port, agents := 0, "none"
	if settings, err := config.Load(); err == nil {
		port = settings.Port
		var names []string
		for _, agent := range settings.Agents {
			names = append(names, agent.Name)
		}
		agents = cmp.Or(strings.Join(names, ", "), agents)
	}
	serviceLabel, state := "Not installed", "Not running"
	if isInstalled {
		serviceLabel, state = "Installed", "Stopped"
		isRunning = manager.IsRunning(ctx)
	} else {
		port = cmp.Or(background.Port(), port)
	}
	if isRunning && port != 0 {
		state = fmt.Sprintf("Running at http://localhost:%d", port)
	}
	fmt.Printf("Service:  %s\nState:    %s\nAgents:   %s\nCopilot:  %s\nVersion:  v%s\n",
		serviceLabel, state, agents, signInLabel(ctx), version)
	if !isRunning {
		return exitCode(1)
	}
	return nil
}

func signInLabel(ctx context.Context) string {
	if tokenFromVariable(ctx) != "" {
		return "Using MODMUX_GITHUB_TOKEN"
	}
	token, err := credentials.NewStore().Load(ctx)
	switch {
	case err != nil:
		return "Unknown (run 'modmux auth' to see why)"
	case token.IsValid():
		return "Authenticated ✓"
	}
	return "Not authenticated"
}
