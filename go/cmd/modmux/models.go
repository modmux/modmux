package main

import (
	"context"
	"errors"
	"fmt"

	"github.com/modmux/modmux/go/internal/copilot"
	"github.com/modmux/modmux/go/internal/credentials"
)

func runModels([]string) error {
	models, err := newCopilotClient().Models(context.Background())
	if err != nil {
		return err
	}
	if len(models) == 0 {
		return errors.New("Could not fetch model list from GitHub Copilot.")
	}
	fmt.Print("Available models (via GitHub Copilot):\n\n")
	for _, model := range models {
		fmt.Printf("  %s\n", model.ID)
	}
	fmt.Println("\nRun 'modmux configure <agent>' to route an agent through Modmux.")
	return nil
}

func newCopilotClient() *copilot.Client {
	return copilot.NewClient(copilot.NewTransport(), savedGitHubToken)
}

func savedGitHubToken(ctx context.Context) (string, error) {
	token, err := credentials.NewStore().Load(ctx)
	if err != nil || !token.IsValid() {
		return "", err
	}
	return token.AccessToken, nil
}
