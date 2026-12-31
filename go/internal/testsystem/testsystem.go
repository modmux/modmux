// Package testsystem stands in for the operating system in tests.
package testsystem

import (
	"context"
	"os/exec"
	"strings"
	"testing"

	"github.com/modmux/modmux/go/internal/process"
)

// Program answers a call to a program. The zero Result is success without output.
type Program func(options process.Options, args []string) (process.Result, error)

// Programs are the only programs that are installed.
type Programs map[string]Program

// Runner returns a Runner that starts nothing.
func (p Programs) Runner() process.Runner {
	return func(_ context.Context, options process.Options, name string, args ...string) (process.Result, error) {
		program, installed := p[name]
		if !installed {
			return process.Result{}, &exec.Error{Name: name, Err: exec.ErrNotFound}
		}
		return program(options, args)
	}
}

// Always answers every call with the same result.
func Always(code int, stdout, stderr string) Program {
	return func(process.Options, []string) (process.Result, error) {
		return process.Result{Code: code, Stdout: stdout, Stderr: stderr}, nil
	}
}

// TempHome keeps modmux away from the user's files. It returns the new home.
func TempHome(t *testing.T) string {
	t.Helper()
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	t.Setenv("MODMUX_CONFIG_DIR", "")
	return home
}

// ExpectError fails the test unless err contains every text.
func ExpectError(t *testing.T, err error, texts ...string) {
	t.Helper()
	if err == nil {
		t.Fatalf("no error, want one with %q", texts)
	}
	for _, text := range texts {
		if !strings.Contains(err.Error(), text) {
			t.Errorf("error %q does not contain %q", err, text)
		}
	}
}

// NoError ends the test if err is not nil.
func NoError(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}
