// Command modmux is the experiment of specs/033-go-exploration: the parts of
// modmux that exist in Go so far.
package main

import (
	"errors"
	"fmt"
	"os"
	"slices"
	"strings"
)

// version is set when a program is built, with -ldflags "-X main.version=1.0.0".
var version = "0.0.0-go"

// command runs a subcommand. Its arguments do not include its own name.
type command func(args []string) error

var commands = map[string]command{
	"auth":              runAuth,
	"install-service":   runInstallService,
	"models":            runModels,
	"restart":           runRestart,
	"start":             runStart,
	"status":            runStatus,
	"stop":              runStop,
	"uninstall-service": runUninstallService,
}

// exitCode ends modmux with that code and without a message.
type exitCode int

func (code exitCode) Error() string { return fmt.Sprintf("exit code %d", int(code)) }

func main() {
	err := run(os.Args[1:])
	var code exitCode
	switch {
	case err == nil:
	case errors.As(err, &code):
		os.Exit(int(code))
	default:
		fmt.Fprintf(os.Stderr, "Error: %v\n", err)
		os.Exit(1)
	}
}

func run(args []string) error {
	switch {
	case slices.Contains(args, "--help") || slices.Contains(args, "-h"):
		fmt.Println("Usage: modmux [" + strings.Join(commandNames(), "|") + "]")
		return nil
	case slices.Contains(args, "--version") || slices.Contains(args, "-v"):
		fmt.Println("Modmux v" + version)
		return nil
	case slices.Contains(args, "--daemon"):
		return runDaemon(args)
	}
	removeUpgradeLeftovers()
	if len(args) == 0 {
		return errors.New("the interactive screen is not part of this experiment. Try 'modmux --help'")
	}
	command, exists := commands[args[0]]
	if !exists {
		return fmt.Errorf("unknown command %q. Try 'modmux --help'", args[0])
	}
	return command(args[1:])
}

func commandNames() []string {
	var names []string
	for name := range commands {
		names = append(names, name)
	}
	slices.Sort(names)
	return names
}
