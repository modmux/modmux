package service

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strconv"
	"testing"
	"time"

	"github.com/modmux/modmux/go/internal/testsystem"
)

const servicePID = 42

var testLimits = waitLimits{timeout: 400 * time.Millisecond, stopped: 150 * time.Millisecond, unknownPID: 150 * time.Millisecond}

// serveOnServicePort answers every request with body, and makes the port that of
// the login service. It returns the port.
func serveOnServicePort(t *testing.T, body string) int {
	t.Helper()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { fmt.Fprint(w, body) }))
	t.Cleanup(server.Close)
	address, _ := url.Parse(server.URL)
	port, _ := strconv.Atoi(address.Port())
	writeFile(t, filepath.Join(testsystem.TempHome(t), ".modmux", "config.json"), fmt.Sprintf(`{"port": %d}`, port))
	return port
}

func healthOf(pid int) string { return fmt.Sprintf(`{"status":"ok","pid":%d,"version":"1"}`, pid) }

// states is a service that is in each state once, and then stays in the last.
type states []Process

func (s *states) ReadProcess(context.Context) (Process, error) {
	current := (*s)[0]
	if len(*s) > 1 {
		*s = (*s)[1:]
	}
	return current, nil
}

func TestWaitForStart(t *testing.T) {
	for _, test := range []struct {
		name, body string
		service    states
		want       StartResult // Without the port
	}{
		{"own process", healthOf(servicePID), states{{Running, servicePID}}, StartResult{State: Running}},
		{"PID stays unknown", healthOf(servicePID), states{{Running, 0}}, StartResult{State: Running}},
		{"older version", `{"status":"ok"}`, states{{Running, servicePID}}, StartResult{State: Running}},
		{"stopped at first", healthOf(servicePID), states{{Stopped, 0}, {Running, servicePID}}, StartResult{State: Running}},
		{"another modmux", healthOf(7), states{{Running, servicePID}}, StartResult{State: Running, IsSilent: true}},
		{"another modmux, while starting", healthOf(7), states{{Running, 0}, {Retrying, 0}}, StartResult{State: Retrying}},
		{"another program", "null", states{{Running, servicePID}}, StartResult{State: Running, IsSilent: true}},
		{"stopped", "", states{{Stopped, 0}}, StartResult{State: Stopped}},
	} {
		test.want.Port = serveOnServicePort(t, test.body)
		if got := waitForStart(ctx, &test.service, time.Now(), testLimits); got != test.want {
			t.Errorf("%s: got %+v, want %+v", test.name, got, test.want)
		}
	}
}

func TestWaitForStartGivesTheLastErrorSinceTheStart(t *testing.T) {
	serveOnServicePort(t, "")
	now := time.Now()
	line := func(offset time.Duration, level, message string) string {
		return fmt.Sprintf("{\"ts\":%q,\"level\":%q,\"msg\":%q}\n", now.Add(offset).UTC().Format(time.RFC3339Nano), level, message)
	}
	serviceLog := filepath.Join(testsystem.TempHome(t), ".modmux", "modmux.log")
	old := line(-time.Minute, "error", "old")
	writeFile(t, serviceLog, old)
	if got := waitForStart(ctx, &states{{Retrying, 0}}, now, testLimits); got.LogError != "" {
		t.Errorf("got %q", got.LogError)
	}
	writeFile(t, serviceLog, old+line(time.Millisecond, "error", "the reason")+"panic: not JSON\n"+line(time.Second, "info", "x"))
	if got := waitForStart(ctx, &states{{Retrying, 0}}, now, testLimits); got.LogError != "the reason" {
		t.Errorf("got %q", got.LogError)
	}
}

func TestFindRunning(t *testing.T) {
	port := serveOnServicePort(t, healthOf(servicePID))
	if got, found := FindRunning(ctx, &states{{Running, servicePID}}); !found || got != port {
		t.Errorf("got %d, %v", got, found)
	}
	for _, other := range []Process{{Running, 7}, {Running, 0}, {Stopped, 0}} {
		if _, found := FindRunning(ctx, &states{other}); found {
			t.Errorf("found it for %v", other)
		}
	}
}
