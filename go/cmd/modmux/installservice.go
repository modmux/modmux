package main

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/modmux/modmux/go/internal/service"
)

func runInstallService([]string) error {
	ctx := context.Background()
	manager, background := service.NewManager(), service.NewBackground()
	token, unreadable := readSignIn(ctx)
	if !token.IsValid() && (background.IsRunning() || manager.IsRunning(ctx)) {
		return errors.New("Modmux is running, but to start again its login service needs a valid saved sign-in. Run 'modmux auth login', then try again. Nothing was changed.")
	}
	if _, err := background.Stop(ctx); err != nil {
		return err
	}
	startedAt := time.Now()
	installation, err := manager.Install(ctx)
	if err != nil {
		return err
	}
	fmt.Println("Modmux service installed.")
	fmt.Println("  Config: " + installation.Config)
	fmt.Println("  Binary: " + installation.Program)
	switch {
	case unreadable != nil: // Already reported
		return nil
	case !token.IsValid():
		fmt.Println("Modmux is not running, because you are not signed in. " + howToSignInAndStart)
		return nil
	}
	return confirmStarted(ctx, manager, startedAt)
}

func runUninstallService([]string) error {
	removed, err := service.NewManager().Uninstall(context.Background())
	if err != nil {
		return err
	}
	if removed {
		fmt.Println("Modmux service removed. The daemon will not start on next login.")
	} else {
		fmt.Println("Modmux service is not installed.")
	}
	return nil
}
