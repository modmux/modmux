package main

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"os"
	"slices"
	"strings"
	"time"

	"github.com/modmux/modmux/go/internal/credentials"
	"github.com/modmux/modmux/go/internal/service"
)

// signInLifetime is how long 0.9.0 uses a sign-in.
const signInLifetime = 30 * 24 * time.Hour

func runAuth(args []string) error {
	subcommand := "status"
	if len(args) > 0 {
		subcommand = args[0]
	}
	ctx := context.Background()
	switch subcommand {
	case "login":
		return signIn(ctx, slices.Contains(args, "--with-token"))
	case "logout":
		return signOut(ctx)
	case "status":
		return showSignIn(ctx)
	}
	return fmt.Errorf("Unknown auth subcommand '%s'.\nUsage: modmux auth [login|logout|status]", subcommand)
}

// signIn stands in for GitHub's device flow: it saves a token from stdin.
func signIn(ctx context.Context, withToken bool) error {
	if !withToken {
		return errNoSignIn
	}
	line, _ := bufio.NewReader(os.Stdin).ReadString('\n')
	accessToken := strings.TrimSpace(line)
	if accessToken == "" {
		return errors.New("there is no token on stdin")
	}
	now := time.Now()
	err := credentials.NewStore().Save(ctx, &credentials.Token{
		AccessToken: accessToken,
		ExpiresAt:   now.Add(signInLifetime).UnixMilli(),
		CreatedAt:   now.UnixMilli(),
	})
	if err != nil {
		return err
	}
	running, err := service.ForgetSignIn(ctx, service.NewManager(), service.NewBackground())
	if err != nil {
		fmt.Printf("%v Then run 'modmux start' to use this sign-in.\n", err)
	} else if running == service.UsesTokenVariable {
		fmt.Println("The running Modmux still uses the token in MODMUX_GITHUB_TOKEN. To use this sign-in, remove that variable, then run 'modmux restart'.")
	}
	fmt.Println("Authenticated successfully.")
	if tokenFromVariable(ctx) != "" {
		fmt.Println("MODMUX_GITHUB_TOKEN is set, so modmux uses that token instead of this sign-in.")
	}
	return nil
}

func signOut(ctx context.Context) error {
	var problems []error
	if err := credentials.NewStore().Clear(ctx); err != nil {
		problems = append(problems, fmt.Errorf("Could not delete your saved sign-in: %w", err))
	}
	// Even if the sign-in stays: when it cannot be read, this still ends access.
	running, err := service.ForgetSignIn(ctx, service.NewManager(), service.NewBackground())
	if err != nil {
		problems = append(problems, err)
	}
	if len(problems) > 0 {
		for _, problem := range problems {
			fmt.Fprintf(os.Stderr, "Error: %v\n", problem)
		}
		return exitCode(1)
	}
	fmt.Println("Logged out. Run 'modmux auth login' to re-authenticate.")
	switch running {
	case service.UsesTokenVariable:
		fmt.Println("Modmux is still running with the token in MODMUX_GITHUB_TOKEN. Run 'modmux stop' to end that.")
	case service.Forgot:
		fmt.Println("Modmux is still running, but agents cannot use it until you sign in again.")
	}
	return nil
}

// showSignIn leaves out the name of the account, which only GitHub knows.
func showSignIn(ctx context.Context) error {
	if tokenFromVariable(ctx) != "" {
		fmt.Println("Auth status: using the token in MODMUX_GITHUB_TOKEN")
		return nil
	}
	token, err := readSignIn(ctx)
	if err != nil {
		return err
	}
	if !token.IsValid() {
		fmt.Println("Auth status: not authenticated\n\nRun 'modmux auth login' to authenticate.")
		return nil
	}
	expiresAt := time.UnixMilli(token.ExpiresAt)
	days := int(time.Until(expiresAt).Hours() / 24)
	plural := "s"
	if days == 1 {
		plural = ""
	}
	fmt.Printf("Auth status: authenticated\n  Expires : %s (%d day%s)\n", expiresAt.UTC().Format(time.DateOnly), days, plural)
	return nil
}
