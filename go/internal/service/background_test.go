package service

import (
	"fmt"
	"net"
	"os"
	"path/filepath"
	"testing"

	"github.com/modmux/modmux/go/internal/config"
	"github.com/modmux/modmux/go/internal/files"
	"github.com/modmux/modmux/go/internal/testsystem"
)

// The test program runs as the daemon: it answers to --daemon by waiting.
func TestMain(m *testing.M) {
	if len(os.Args) == 2 && os.Args[1] == "--daemon" {
		listener, err := net.Listen("tcp", localAddress(mustPort()))
		if err != nil {
			os.Exit(1)
		}
		listener.Accept()
		os.Exit(0)
	}
	os.Exit(m.Run())
}

func mustPort() int {
	port, err := config.LeadingInt(os.Getenv("MODMUX_PORT"))
	if err != nil {
		os.Exit(1)
	}
	return port
}

func TestBackgroundLifecycle(t *testing.T) {
	home := testsystem.TempHome(t)
	listener, err := net.Listen("tcp", localAddress(0))
	testsystem.NoError(t, err)
	defer listener.Close()
	taken := listener.Addr().(*net.TCPAddr).Port
	t.Setenv("MODMUX_PORT", fmt.Sprint(taken))

	background := NewBackground()
	port, already, err := background.Start(ctx)
	testsystem.NoError(t, err)
	t.Cleanup(func() { background.Stop(ctx) })
	if already || port <= taken || background.Port() != port {
		t.Errorf("got port %d, already %v", port, already)
	}
	pidFile := filepath.Join(home, ".modmux", "modmux.pid")
	contents, _ := os.ReadFile(pidFile)
	// 0.9.0 reads this file after going back.
	want := fmt.Sprintf("%d\n%d\n%s --daemon\n", readRecord().pid, port, background.identify.program)
	if string(contents) != want {
		t.Errorf("got PID file %q, want %q", contents, want)
	}

	if again, already, err := background.Start(ctx); again != port || !already || err != nil {
		t.Errorf("second start: got %d, %v, %v", again, already, err)
	}
	for _, want := range []bool{true, false} {
		if wasRunning, err := background.Stop(ctx); wasRunning != want || err != nil {
			t.Errorf("stop: got %v, %v", wasRunning, err)
		}
	}
	if files.Exists(pidFile) {
		t.Error("left the PID file")
	}
}

func TestStopKeepsAnotherProgramThatHasThePID(t *testing.T) {
	home := testsystem.TempHome(t)
	pidFile := writeFile(t, filepath.Join(home, ".modmux", "modmux.pid"), fmt.Sprintln(os.Getpid()))
	background := NewBackground()
	background.identify.program = "/other"
	if wasRunning, err := background.Stop(ctx); wasRunning || err != nil {
		t.Errorf("got %v, %v", wasRunning, err)
	}
	if files.Exists(pidFile) {
		t.Error("left the PID file")
	}
}

func TestForgetSignIn(t *testing.T) {
	for _, test := range []struct {
		body, message string
		want          Forgetting
	}{
		{body: `{"status":"forgotten","usesTokenVariable":false}`, want: Forgot},
		{body: `{"status":"forgotten","usesTokenVariable":true}`, want: UsesTokenVariable},
		{body: "Not found", want: NothingRunning},
		{body: UnknownPathAnswer, message: "older Modmux"},
	} {
		serveOnServicePort(t, test.body)
		manager := &systemd{run: testsystem.Programs{}.Runner(), home: t.TempDir()}
		got, err := ForgetSignIn(ctx, manager, NewBackground())
		if test.message != "" {
			testsystem.ExpectError(t, err, test.message)
		} else if got != test.want || err != nil {
			t.Errorf("%s: got %v, %v", test.body, got, err)
		}
	}
}
