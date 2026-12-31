package service

import (
	"context"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/modmux/modmux/go/internal/config"
	"github.com/modmux/modmux/go/internal/files"
	"github.com/modmux/modmux/go/internal/logfile"
	"github.com/modmux/modmux/go/internal/process"
)

const (
	pidFileName = "modmux.pid"
	// portCandidates is how many ports modmux tries.
	portCandidates          = 20
	backgroundStopTimeout   = 10 * time.Second
	backgroundStartAttempts = 10
)

// Background is the modmux that "modmux start" leaves running when there is no
// login service.
type Background struct{ identify *identifier }

func NewBackground() *Background { return &Background{identify: newIdentifier()} }

// record is the PID file. Older versions read only its first line.
type record struct {
	pid     int
	port    int    // 0 in a file from a version that did not record it
	command string // The command line that started it, or ""
}

func pidPaths() []string {
	// The second is for a daemon that was started without MODMUX_CONFIG_DIR.
	return []string{
		filepath.Join(config.Dir(), pidFileName),
		filepath.Join(config.HomeDir(), ".modmux", pidFileName),
	}
}

func readRecord() *record {
	for _, path := range pidPaths() {
		contents, err := os.ReadFile(path)
		if err != nil {
			continue
		}
		lines := append(strings.Split(string(contents), "\n"), "", "")
		pid, err := config.LeadingInt(lines[0])
		if err != nil {
			continue
		}
		port, _ := config.LeadingInt(lines[1])
		return &record{pid: pid, port: port, command: lines[2]}
	}
	return nil
}

func (r *record) write() error {
	return files.Write(pidPaths()[0], fmt.Appendf(nil, "%d\n%d\n%s\n", r.pid, r.port, r.command), 0)
}

// remove deletes the PID file, unless a new daemon started in the meantime.
func (r *record) remove() {
	if current := readRecord(); current == nil || current.pid != r.pid {
		return
	}
	for _, path := range pidPaths() {
		os.Remove(path)
	}
}

// running returns the record of the running daemon, or nil.
func (b *Background) running() *record {
	record := readRecord()
	if record == nil {
		return nil
	}
	if !b.identify.isProbablyDaemon(record.pid, record.command) {
		record.remove()
		return nil
	}
	return record
}

func (b *Background) IsRunning() bool { return b.running() != nil }

// Port is 0 if it is not running, or did not record its port.
func (b *Background) Port() int {
	if record := b.running(); record != nil {
		return record.port
	}
	return 0
}

// Start runs this program with --daemon. It returns the port, and whether a
// daemon was already running.
func (b *Background) Start(ctx context.Context) (port int, already bool, err error) {
	settings, configErr := config.Load()
	if existing := readRecord(); existing != nil {
		isDaemon, err := b.identify.isDaemon(existing.pid, existing.command)
		if err != nil {
			return 0, false, err
		}
		if isDaemon {
			if configErr != nil {
				return 0, false, configErr
			}
			if existing.port == 0 {
				return settings.Port, true, nil
			}
			return existing.port, true, nil
		}
		existing.remove()
	}
	if configErr != nil {
		return 0, false, configErr
	}
	port, err = findFreePort(settings.Port)
	if err != nil {
		return 0, false, err
	}
	if port != settings.Port {
		logfile.Write(logfile.Info, fmt.Sprintf("Port %d occupied; using %d", settings.Port, port))
	}

	program := b.identify.program
	// The port replaces a MODMUX_PORT that the user set, which may be in use.
	pid, err := process.SpawnDetached([]string{fmt.Sprintf("MODMUX_PORT=%d", port)}, program, "--daemon")
	if err != nil {
		return 0, false, err
	}
	started := &record{pid: pid, port: port, command: normalizeCommandLine(program + " --daemon")}
	if err := started.write(); err != nil {
		return 0, false, err
	}
	for range backgroundStartAttempts {
		time.Sleep(pollInterval)
		if b.identify.isProbablyDaemon(pid, started.command) {
			logfile.Write(logfile.Info, fmt.Sprintf("Daemon started successfully on port %d", port))
			return port, false, nil
		}
	}
	logfile.Write(logfile.Error, fmt.Sprintf("Daemon process (PID %d) exited immediately", pid))
	started.remove()
	return 0, false, fmt.Errorf("Failed to start daemon process. Check ~/.modmux/modmux.log for details.")
}

// Stop returns false if it was not running. It fails, and keeps the PID file, if
// the daemon still runs afterwards or if it cannot tell.
func (b *Background) Stop(ctx context.Context) (wasRunning bool, err error) {
	record := readRecord()
	if record == nil {
		return false, nil
	}
	isDaemon, err := b.identify.isDaemon(record.pid, record.command)
	if err != nil {
		return false, err
	}
	if !isDaemon {
		record.remove()
		return false, nil
	}

	isStopped := func() (bool, error) { return !b.identify.isProbablyDaemon(record.pid, record.command), nil }
	if err := process.Terminate(record.pid); err != nil {
		// It can end just before the signal, which also fails then.
		if stopped, _ := isStopped(); !stopped {
			return false, fmt.Errorf("Modmux is still running (process %d), because this user could not stop it: %w. If another user started it, stop it as that user.", record.pid, err)
		}
	}
	stopped, err := waitUntil(ctx, backgroundStopTimeout, isStopped)
	if err != nil {
		return false, err
	}
	if !stopped {
		return false, fmt.Errorf("Modmux is still running (process %d). It was asked to stop, but did not within %g seconds. Wait a moment and try again, or end the process yourself.", record.pid, backgroundStopTimeout.Seconds())
	}
	record.remove()
	return true, nil
}

func findFreePort(preferred int) (int, error) {
	for port := preferred; port < preferred+portCandidates; port++ {
		listener, err := net.Listen("tcp", localAddress(port))
		if err == nil {
			listener.Close()
			return port, nil
		}
	}
	return 0, fmt.Errorf("No free port found in range %d-%d", preferred, preferred+portCandidates-1)
}
