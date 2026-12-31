package service

import (
	"fmt"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/modmux/modmux/go/internal/files"
	"github.com/modmux/modmux/go/internal/process"
	"github.com/modmux/modmux/go/internal/testsystem"
)

const daemonPID = 4242

// fakeWindows has one task, which runs one daemon.
type fakeWindows struct {
	scheduler    *taskScheduler
	programs     testsystem.Programs
	taskResult   string // The last result of the task, or "" if there is no task
	createdTask  string
	isRunning    bool
	writesNoPID  bool
	olderService string // Its state, or "" if there is none
}

func newFakeWindows(t *testing.T) *fakeWindows {
	putOnPath(t)
	fake := &fakeWindows{}
	fake.programs = testsystem.Programs{"schtasks.exe": fake.schtasks, "sc.exe": fake.sc}
	identify := identifierOf("", "", true)
	identify.image = func(pid int) (string, error) {
		if pid == daemonPID && fake.isRunning {
			return "modmux.exe", nil
		}
		return "", process.ErrNotRunning
	}
	identify.exists = func(pid int) bool { return pid == daemonPID && fake.isRunning }
	fake.scheduler = &taskScheduler{
		run:            fake.programs.Runner(),
		home:           testsystem.TempHome(t),
		userSID:        func() (string, error) { return "S-1-5-21-7", nil },
		identify:       identify,
		terminate:      func(int) error { fake.isRunning = false; return nil },
		pidFileTimeout: 150 * time.Millisecond,
	}
	return fake
}

func (f *fakeWindows) schtasks(_ process.Options, args []string) (process.Result, error) {
	switch args[0] {
	case "/create":
		contents, err := os.ReadFile(args[4])
		f.createdTask, f.taskResult = string(contents), "0"
		return process.Result{}, err
	case "/run":
		f.taskResult, f.isRunning = "267009", true
		if !f.writesNoPID {
			return process.Result{}, files.Write(f.scheduler.pidFile(), fmt.Appendln(nil, daemonPID), 0)
		}
	case "/end":
		f.taskResult = "267014"
	case "/delete":
		f.taskResult = ""
	case "/query":
		if f.taskResult == "" {
			return process.Result{Code: 0x80070002}, nil
		}
		return process.Result{Stdout: `"pc","` + f.taskResult + "\"\n"}, nil
	}
	return process.Result{}, nil
}

func (f *fakeWindows) sc(_ process.Options, args []string) (process.Result, error) {
	if f.olderService == "" {
		return process.Result{Code: 1060}, nil
	}
	switch args[0] {
	case "stop":
		f.olderService = "STOPPED"
	case "delete":
		if f.olderService != "STOPPED" {
			return process.Result{Code: 5}, nil
		}
		f.olderService = ""
	}
	return process.Result{Stdout: f.olderService}, nil
}

func TestTaskSchedulerInstallStopAndUninstall(t *testing.T) {
	fake := newFakeWindows(t)
	s := fake.scheduler
	for range 2 { // The second replaces the first.
		installation, err := s.Install(ctx)
		testsystem.NoError(t, err)
		if want := taskFor("S-1-5-21-7", installation.Program, s.pidFile()); fake.createdTask != want {
			t.Errorf("got task %s", fake.createdTask)
		}
		if got, err := s.ReadProcess(ctx); got != (Process{Running, daemonPID}) || err != nil {
			t.Errorf("got %v, %v", got, err)
		}
	}
	testsystem.NoError(t, s.Stop(ctx))
	if fake.isRunning || files.Exists(s.pidFile()) || !s.IsInstalled(ctx) {
		t.Error("the daemon or its PID is left, or the task is gone")
	}
	for _, want := range []bool{true, false} {
		if removed, err := s.Uninstall(ctx); removed != want || err != nil {
			t.Errorf("got %v, %v", removed, err)
		}
	}
}

func TestTaskForEscapesPaths(t *testing.T) {
	task := taskFor("S-1", `C:\é&\modmux.exe`, `C:\p`)
	if want := `--headless &#34;C:\&#233;&#38;\modmux.exe&#34; --daemon --pid-file &#34;C:\p&#34;`; !strings.Contains(task, want) {
		t.Errorf("got %s", task)
	}
}

func TestTaskSchedulerReportsADaemonItCannotFind(t *testing.T) {
	fake := newFakeWindows(t)
	fake.writesNoPID = true
	_, err := fake.scheduler.Install(ctx)
	testsystem.NoError(t, err)
	testsystem.ExpectError(t, fake.scheduler.Stop(ctx), "Could not find the running Modmux process")
}

func TestTaskSchedulerStopsADaemonWhoseTaskHasEnded(t *testing.T) {
	fake := newFakeWindows(t)
	_, err := fake.scheduler.Install(ctx)
	testsystem.NoError(t, err)
	fake.taskResult = "-2147020576"
	if !fake.scheduler.IsRunning(ctx) {
		t.Error("does not report that it runs")
	}
	testsystem.NoError(t, fake.scheduler.Stop(ctx))
	if fake.isRunning {
		t.Error("the daemon still runs")
	}
}

func TestTaskSchedulerWhereSchtasksIsBlocked(t *testing.T) {
	fake := newFakeWindows(t)
	s := fake.scheduler
	allowed := fake.programs["schtasks.exe"]
	fake.programs["schtasks.exe"] = testsystem.Always(5, "", "Access denied\n")
	if s.IsInstalled(ctx) || s.IsRunning(ctx) {
		t.Error("reports a service that is not there")
	}
	_, err := s.Uninstall(ctx)
	testsystem.ExpectError(t, err, "Could not check", "Access denied")

	fake.programs["schtasks.exe"] = allowed
	_, err = s.Install(ctx)
	testsystem.NoError(t, err)
	fake.programs["schtasks.exe"] = testsystem.Always(5, "", "Access denied\n")
	if !s.IsInstalled(ctx) || !s.IsRunning(ctx) {
		t.Error("does not report the service that runs")
	}
	testsystem.NoError(t, s.Start(ctx)) // It already runs.
	testsystem.ExpectError(t, s.Stop(ctx), "Access denied")
	if !fake.isRunning {
		t.Error("ended the daemon")
	}
}

func TestTaskSchedulerRemovesTheServiceOfAnOlderVersion(t *testing.T) {
	fake := newFakeWindows(t)
	fake.olderService = "RUNNING"
	if removed, err := fake.scheduler.Uninstall(ctx); !removed || err != nil || fake.olderService != "" {
		t.Errorf("got %v, %v", removed, err)
	}
	fake.programs["sc.exe"] = func(_ process.Options, args []string) (process.Result, error) {
		if args[0] == "query" {
			return process.Result{}, nil
		}
		return process.Result{Code: 5}, nil
	}
	_, err := fake.scheduler.Install(ctx)
	testsystem.ExpectError(t, err, "sc.exe delete modmux")
}
