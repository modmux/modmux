// Command modmux is the Go experiment of modmux.
package main

import (
	"errors"
	"fmt"
	"os"
	"strings"
)

// version is set when a release is built.
var version = "0.0.0-go"

type command func(args []string) error

var commands = map[string]command{
	"--version": runVersion,
	"models":    runModels,
}

// exitCode ends the program with this code and no message.
type exitCode int

func (code exitCode) Error() string { return fmt.Sprintf("exit code %d", int(code)) }

func main() {
	if len(os.Args) < 2 || commands[os.Args[1]] == nil {
		fmt.Fprintf(os.Stderr, "Unknown command: %s\n", strings.Join(os.Args[1:], " "))
		os.Exit(1)
	}
	err := commands[os.Args[1]](os.Args[2:])
	var code exitCode
	if errors.As(err, &code) {
		os.Exit(int(code))
	}
	if err != nil {
		fmt.Fprintf(os.Stderr, "Error: %v\n", err)
		os.Exit(1)
	}
}

func runVersion([]string) error {
	fmt.Printf("Modmux v%s\n", version)
	return nil
}
