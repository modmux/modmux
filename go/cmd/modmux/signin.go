package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"runtime"

	"github.com/modmux/modmux/go/internal/credentials"
	"github.com/modmux/modmux/go/internal/logfile"
	"github.com/modmux/modmux/go/internal/service"
)

// errNoSignIn stands in for the GitHub sign-in, which "start" begins in 0.9.0.
var errNoSignIn = errors.New("Authentication failed: signing in is not part of this experiment. " +
	"Save a made-up token with 'modmux auth login --with-token'")

// readSignIn returns nil if nobody is signed in. It says so itself if the saved
// sign-in cannot be read.
func readSignIn(ctx context.Context) (*credentials.Token, error) {
	token, err := credentials.NewStore().Load(ctx)
	if err == nil {
		return token, nil
	}
	problem := fmt.Sprintf("Could not read your saved sign-in: %v", err)
	fmt.Fprintf(os.Stderr, "Error: %s\n", problem)
	logfile.Write(logfile.Error, problem)
	// On macOS, a new sign-in could not be saved either.
	if runtime.GOOS != "darwin" {
		fmt.Fprintln(os.Stderr, "Run 'modmux auth login' to sign in again.")
	}
	return nil, exitCode(1)
}

// tokenFromVariable is "" with a login service, which does not get the variables
// of the shell that starts it.
func tokenFromVariable(ctx context.Context) string {
	token := credentials.TokenFromVariable()
	if token == "" || service.NewManager().IsInstalled(ctx) {
		return ""
	}
	return token
}

// ensureCanStart fails if the background service would have no token to use.
func ensureCanStart(ctx context.Context) error {
	if tokenFromVariable(ctx) != "" {
		return nil
	}
	token, err := readSignIn(ctx)
	if err == nil && !token.IsValid() {
		err = errNoSignIn
	}
	if err != nil {
		reportRetryingService(ctx)
	}
	return err
}

func reportRetryingService(ctx context.Context) {
	manager := service.NewManager()
	if !manager.IsInstalled(ctx) {
		return
	}
	if process, err := manager.ReadProcess(ctx); err == nil && process.State == service.Retrying {
		fmt.Fprintln(os.Stderr, "Modmux is not running yet. Its login service keeps trying to start it.")
	}
}
