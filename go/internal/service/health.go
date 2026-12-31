package service

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"time"

	"github.com/modmux/modmux/go/internal/config"
	"github.com/modmux/modmux/go/internal/logfile"
)

// Health is what modmux answers on /health.
type Health struct {
	Status  string `json:"status"`
	PID     int    `json:"pid"`     // Missing in versions up to 0.8.0
	Version string `json:"version"` // Missing in versions up to 0.8.0
}

// localClient never uses the proxy in HTTP_PROXY.
var localClient = &http.Client{Transport: &http.Transport{}, Timeout: 5 * time.Second}

// PostToLocalPort sends an empty request to a program on this computer. It
// returns false if there is no answer.
func PostToLocalPort(port int, path string) (body []byte, answered bool) {
	response, err := localClient.Post("http://"+localAddress(port)+path, "", nil)
	if err != nil {
		return nil, false
	}
	defer response.Body.Close()
	body, err = io.ReadAll(response.Body)
	return body, err == nil
}

func readHealth(port int) Health {
	var health Health
	if body, answered := PostToLocalPort(port, "/health"); !answered || json.Unmarshal(body, &health) != nil {
		return Health{}
	}
	return health
}

// isAnswering reports whether modmux answers on the port. If pid is not 0, it
// must be that process.
func isAnswering(port, pid int) bool {
	health := readHealth(port)
	isOlderVersion := health.PID == 0
	return health.Status == "ok" && (pid == 0 || isOlderVersion || health.PID == pid)
}

// processReader is the part of Manager that waiting needs.
type processReader interface {
	ReadProcess(ctx context.Context) (Process, error)
}

// FindRunning returns the port on which the login service answers now.
func FindRunning(ctx context.Context, service processReader) (port int, found bool) {
	process, err := service.ReadProcess(ctx)
	// Without a known PID, another modmux could be the one that answers.
	if err != nil || process.State != Running || process.PID == 0 {
		return 0, false
	}
	port = config.ServicePort()
	return port, isAnswering(port, process.PID)
}

// StartResult is how the start of the login service ended.
type StartResult struct {
	// State is Running, or Stopped or Retrying after a failure.
	State State
	// IsSilent means that it has not answered yet. It may still be starting.
	IsSilent bool
	Port     int
	// LogError is what the service last logged since the start, or "".
	LogError string
}

type waitLimits struct {
	// timeout is long, because Windows can take over 10 seconds to scan a new
	// program before it runs.
	timeout time.Duration
	// stopped is needed because macOS and Windows can report "stopped" just before
	// the process starts.
	stopped time.Duration
	// unknownPID is after how long a service whose PID stays unknown counts as the
	// modmux that answers. It would have ended if another one had its port.
	unknownPID time.Duration
}

var defaultWaitLimits = waitLimits{timeout: 30 * time.Second, stopped: time.Second, unknownPID: 3 * time.Second}

// WaitForStart waits until the login service, started at startedAt, answers or
// has failed. Another program on its port does not count. If the system cannot
// tell which process is the service, any modmux counts.
func WaitForStart(ctx context.Context, service processReader, startedAt time.Time) StartResult {
	return waitForStart(ctx, service, startedAt, defaultWaitLimits)
}

func waitForStart(ctx context.Context, service processReader, startedAt time.Time, limits waitLimits) StartResult {
	port := config.ServicePort()
	var stoppedSince, unknownPIDSince time.Time
	deadline := time.Now().Add(limits.timeout)
	for time.Now().Before(deadline) && ctx.Err() == nil {
		process, err := service.ReadProcess(ctx)
		canTell := err == nil
		switch {
		case canTell && process.State == Retrying:
			return StartResult{State: Retrying, Port: port, LogError: logfile.LastErrorSince(startedAt)}
		case canTell && process.State == Stopped:
			unknownPIDSince = time.Time{}
			stoppedSince = firstTime(stoppedSince)
			if time.Since(stoppedSince) >= limits.stopped {
				return StartResult{State: Stopped, Port: port, LogError: logfile.LastErrorSince(startedAt)}
			}
		case canTell && process.PID == 0:
			stoppedSince = time.Time{}
			unknownPIDSince = firstTime(unknownPIDSince)
			if time.Since(unknownPIDSince) >= limits.unknownPID && isAnswering(port, 0) {
				return StartResult{State: Running, Port: port}
			}
		default:
			stoppedSince, unknownPIDSince = time.Time{}, time.Time{}
			if isAnswering(port, process.PID) {
				return StartResult{State: Running, Port: port}
			}
		}
		time.Sleep(pollInterval)
	}
	return StartResult{State: Running, IsSilent: true, Port: port}
}

func firstTime(earlier time.Time) time.Time {
	if earlier.IsZero() {
		return time.Now()
	}
	return earlier
}
