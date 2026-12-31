package main

import (
	"context"
	"fmt"

	"github.com/modmux/modmux/go/internal/service"
)

func runStop([]string) error {
	ctx := context.Background()
	if manager := service.NewManager(); manager.IsInstalled(ctx) {
		if err := manager.Stop(ctx); err != nil {
			return err
		}
		fmt.Println("Modmux stopped.")
		return nil
	}
	wasRunning, err := service.NewBackground().Stop(ctx)
	if err != nil {
		return err
	}
	if wasRunning {
		fmt.Println("Modmux stopped.")
	} else {
		fmt.Println("Modmux is not running.")
	}
	return nil
}

func runRestart([]string) error {
	ctx := context.Background()
	// A sign-in that cannot be read must not leave a working gateway stopped.
	if err := ensureCanStart(ctx); err != nil {
		return err
	}
	wasStopped, err := service.NewBackground().Stop(ctx)
	if err != nil {
		return err
	}
	if manager := service.NewManager(); manager.IsInstalled(ctx) {
		wasStopped = manager.IsRunning(ctx) || wasStopped
		if err := manager.Stop(ctx); err != nil {
			return err
		}
	}
	if wasStopped {
		fmt.Println("Modmux stopped.")
	}
	return runStart(nil)
}
