// Package process runs other programs and looks at running processes.
package process

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os/exec"
	"strings"
	"time"
)

// Options changes how a Runner runs a program. The zero value gives it no
// input and no time limit.
type Options struct {
	Input   string
	Timeout time.Duration
}

// Result is how a program ended.
type Result struct {
	Code           int
	Stdout, Stderr string
}

func (r Result) OK() bool { return r.Code == 0 }

// Reason says why the program failed.
func (r Result) Reason() string {
	if reason := strings.TrimSpace(r.Stderr); reason != "" {
		return reason
	}
	return fmt.Sprintf("exited with code %d", r.Code)
}

// Runner runs a program and waits for it. A failing exit code is a Result, not
// an error. Tests replace it to keep away from the real system.
type Runner func(ctx context.Context, options Options, name string, args ...string) (Result, error)

// Run is the Runner that starts real programs.
func Run(ctx context.Context, options Options, name string, args ...string) (Result, error) {
	if options.Timeout > 0 {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, options.Timeout)
		defer cancel()
	}
	var stdout, stderr bytes.Buffer
	cmd := exec.CommandContext(ctx, name, args...)
	cmd.Stdin = strings.NewReader(options.Input)
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	// Programs it started can keep its output open after it ended.
	cmd.WaitDelay = 100 * time.Millisecond

	err := cmd.Run()
	if options.Timeout > 0 && ctx.Err() == context.DeadlineExceeded {
		return Result{}, fmt.Errorf("%s did not finish within %g seconds", name, options.Timeout.Seconds())
	}
	var exit *exec.ExitError
	hasEnded := err == nil || errors.As(err, &exit) || errors.Is(err, exec.ErrWaitDelay)
	if !hasEnded {
		return Result{}, err
	}
	return Result{Code: cmd.ProcessState.ExitCode(), Stdout: stdout.String(), Stderr: stderr.String()}, nil
}

// IsNotInstalled reports whether a Runner failed because there is no such program.
func IsNotInstalled(err error) bool {
	return errors.Is(err, exec.ErrNotFound) || errors.Is(err, fs.ErrNotExist)
}
