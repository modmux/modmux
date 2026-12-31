package process

import "errors"

var (
	// ErrNotRunning means that no process has the PID.
	ErrNotRunning = errors.New("no such process")
	// ErrHidden means that the system does not show this user the process.
	ErrHidden = errors.New("the process is hidden")
)
