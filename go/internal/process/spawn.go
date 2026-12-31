package process

import (
	"fmt"
	"os"
	"os/exec"
)

// SpawnDetached starts a program that keeps running after this one ends, and
// returns its PID. It gets env on top of the current environment.
func SpawnDetached(env []string, name string, args ...string) (int, error) {
	cmd := exec.Command(name, args...)
	cmd.Env = append(os.Environ(), env...)
	cmd.SysProcAttr = detached()
	if err := cmd.Start(); err != nil {
		return 0, fmt.Errorf("could not start %s: %w", name, err)
	}
	// Otherwise a child that ends early stays a zombie, which looks alive.
	go cmd.Wait()
	return cmd.Process.Pid, nil
}
