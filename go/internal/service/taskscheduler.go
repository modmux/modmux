package service

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/modmux/modmux/go/internal/config"
	"github.com/modmux/modmux/go/internal/files"
	"github.com/modmux/modmux/go/internal/process"
)

const (
	// taskRunning is SCHED_S_TASK_RUNNING. The status text is translated, but this
	// code is not.
	taskRunning = `"267009"`
	// errorFileNotFound is what schtasks uses for a task that does not exist.
	errorFileNotFound = 2
	// windowsErrorBits hold the Windows error in an HRESULT such as 0x80070002.
	windowsErrorBits = 0xffff
	// olderServiceName is the Windows service that versions up to 0.8.0 registered.
	olderServiceName = "modmux"
	// pidFileTimeout is how long a daemon that just started can take to write its
	// PID file.
	pidFileTimeout = 10 * time.Second
)

// taskScheduler starts modmux when the user signs in to Windows. A Windows
// service would need administrator rights, and could not read the user's saved
// GitHub token.
type taskScheduler struct {
	run      process.Runner
	home     string
	userSID  func() (string, error)
	identify *identifier
	// terminate and pidFileTimeout are replaced in tests.
	terminate      func(pid int) error
	pidFileTimeout time.Duration
}

func newTaskScheduler() *taskScheduler {
	return &taskScheduler{
		run:            process.Run,
		home:           cmp.Or(os.Getenv("USERPROFILE"), config.HomeDir()),
		userSID:        process.UserSID,
		identify:       newIdentifier(),
		terminate:      process.Terminate,
		pidFileTimeout: pidFileTimeout,
	}
}

func (t *taskScheduler) pidFile() string { return filepath.Join(t.home, ".modmux", "service.pid") }

// taskName contains the user, because all users of a computer share the names.
func (t *taskScheduler) taskName() (string, error) {
	sid, err := t.userSID()
	return "modmux-" + sid, err
}

// taskFor describes the task. "conhost --headless" keeps the daemon from opening
// a console window. Tasks otherwise stop after 3 days or on battery power, and
// run at low priority.
func taskFor(userSID, program, pidFile string) string {
	args := fmt.Sprintf(`--headless "%s" --daemon --pid-file "%s"`, program, pidFile)
	return fmt.Sprintf(`<?xml version="1.0"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>Modmux: GitHub Copilot gateway for coding agents</Description>
  </RegistrationInfo>
  <Triggers>
    <LogonTrigger>
      <UserId>%s</UserId>
    </LogonTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>%[1]s</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>5</Priority>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>conhost.exe</Command>
      <Arguments>%[2]s</Arguments>
    </Exec>
  </Actions>
</Task>
`, userSID, escapeXML(args))
}

// escapeXML also escapes non-ASCII text, so the encoding of the file does not
// matter.
func escapeXML(text string) string {
	var escaped strings.Builder
	for _, char := range text {
		if char < ' ' || char > '~' || strings.ContainsRune(`&<>"`, char) {
			fmt.Fprintf(&escaped, "&#%d;", char)
		} else {
			escaped.WriteRune(char)
		}
	}
	return escaped.String()
}

func schtasksError(action string, result process.Result) error {
	return fmt.Errorf("schtasks /%s failed (exit %d): %s", action, result.Code, strings.TrimSpace(result.Stderr))
}

func (t *taskScheduler) schtasks(ctx context.Context, action string, args ...string) (process.Result, error) {
	name, err := t.taskName()
	if err != nil {
		return process.Result{}, err
	}
	return t.run(ctx, process.Options{}, "schtasks.exe", append([]string{"/" + action, "/tn", name}, args...)...)
}

func (t *taskScheduler) mustSchtasks(ctx context.Context, action string, args ...string) error {
	result, err := t.schtasks(ctx, action, args...)
	if err == nil && !result.OK() {
		err = schtasksError(action, result)
	}
	return err
}

type taskState int

const (
	taskNotInstalled taskState = iota
	taskStopped
	taskIsRunning
)

// queryTask fails if Windows does not tell, as some managed computers block
// schtasks.
func (t *taskScheduler) queryTask(ctx context.Context) (output string, exists bool, err error) {
	result, err := t.schtasks(ctx, "query", "/v", "/fo", "csv", "/nh", "/hresult")
	if err == nil && result.Code&windowsErrorBits == errorFileNotFound {
		return "", false, nil
	}
	if err == nil && !result.OK() {
		err = schtasksError("query", result)
	}
	if err != nil {
		return "", false, fmt.Errorf("Could not check the Modmux service: %w", err)
	}
	return result.Stdout, true, nil
}

func (t *taskScheduler) readTaskState(ctx context.Context) (taskState, error) {
	task, exists, err := t.queryTask(ctx)
	if err != nil || !exists {
		return taskNotInstalled, err
	}
	if strings.Contains(task, taskRunning) {
		return taskIsRunning, nil
	}
	// The code can change while the task runs, for example at a second start.
	running, err := t.isDaemonRunning()
	if running {
		return taskIsRunning, err
	}
	return taskStopped, err
}

// daemonPID returns the process that the task started, or 0 if it is not known.
func (t *taskScheduler) daemonPID() int {
	contents, err := os.ReadFile(t.pidFile())
	if err != nil {
		return 0
	}
	pid, err := config.LeadingInt(string(contents))
	// A daemon that crashed leaves its PID, which this process can then get.
	if err != nil || pid == os.Getpid() {
		return 0
	}
	return pid
}

// isDaemonRunning reports whether the daemon that the task started runs.
func (t *taskScheduler) isDaemonRunning() (bool, error) {
	pid := t.daemonPID()
	if pid == 0 {
		return false, nil
	}
	running, err := t.identify.isDaemon(pid, "")
	if err == nil || !t.identify.exists(pid) {
		return running, nil
	}
	return false, fmt.Errorf("Could not check whether process %d is the Modmux service. If it is, end it in Task Manager. Then delete %s and try again.", pid, t.pidFile())
}

func (t *taskScheduler) IsInstalled(ctx context.Context) bool {
	_, exists, err := t.queryTask(ctx)
	if err != nil {
		exists, _ = t.isDaemonRunning()
	}
	return exists
}

func (t *taskScheduler) IsRunning(ctx context.Context) bool {
	running, _ := t.CheckRunning(ctx)
	return running
}

func (t *taskScheduler) CheckRunning(ctx context.Context) (bool, error) {
	state, err := t.readTaskState(ctx)
	if err != nil {
		// Without a PID file, there is no service or it has stopped.
		return t.isDaemonRunning()
	}
	return state == taskIsRunning, nil
}

func (t *taskScheduler) ReadProcess(ctx context.Context) (Process, error) {
	running, err := t.CheckRunning(ctx)
	if err != nil || !running {
		return Process{State: Stopped}, err
	}
	// The daemon may not have been able to write its PID.
	pid := t.daemonPID()
	if !t.identify.exists(pid) {
		pid = 0
	}
	return Process{State: Running, PID: pid}, nil
}

func (t *taskScheduler) Install(ctx context.Context) (Installation, error) {
	program, err := findProgram()
	if err != nil {
		return Installation{}, err
	}
	sid, err := t.userSID()
	if err != nil {
		return Installation{}, err
	}
	if _, err := t.removeOlderService(ctx); err != nil {
		return Installation{}, err
	}
	if err := t.Stop(ctx); err != nil {
		return Installation{}, err
	}
	taskFile := filepath.Join(t.home, ".modmux", "windows-task.xml")
	if err := files.Write(taskFile, []byte(taskFor(sid, program, t.pidFile())), 0); err != nil {
		return Installation{}, err
	}
	defer os.Remove(taskFile)
	if err := t.mustSchtasks(ctx, "create", "/xml", taskFile, "/f"); err != nil {
		return Installation{}, err
	}
	name, _ := t.taskName()
	return Installation{Program: program, Config: "Task Scheduler: " + name}, t.Start(ctx)
}

func (t *taskScheduler) Uninstall(ctx context.Context) (bool, error) {
	installed := t.IsInstalled(ctx)
	if installed {
		if err := t.Stop(ctx); err != nil {
			return false, err
		}
		if err := t.mustSchtasks(ctx, "delete", "/f"); err != nil {
			return false, err
		}
	}
	hadOlderService, err := t.removeOlderService(ctx)
	if err == nil && !installed && !hadOlderService {
		// Fails if Windows did not tell whether the task exists.
		_, _, err = t.queryTask(ctx)
	}
	return installed || hadOlderService, err
}

func (t *taskScheduler) Start(ctx context.Context) error {
	err := t.mustSchtasks(ctx, "run")
	if err != nil && t.IsRunning(ctx) {
		return nil
	}
	return err
}

func (t *taskScheduler) Stop(ctx context.Context) error {
	isStopped := func() (bool, error) {
		state, err := t.readTaskState(ctx)
		return state != taskIsRunning, err
	}
	if stopped, err := isStopped(); stopped || err != nil {
		return err
	}
	// Ending the task ends conhost, but leaves the daemon inside it running.
	if err := t.endDaemon(ctx); err != nil {
		return err
	}
	// Exits with an error if the task has already ended, which is fine here.
	if _, err := t.schtasks(ctx, "end"); err != nil {
		return err
	}
	if err := waitUntilStopped(ctx, isStopped); err != nil {
		return err
	}
	// Windows can give the PID to another program.
	os.Remove(t.pidFile())
	return nil
}

func (t *taskScheduler) endDaemon(ctx context.Context) error {
	ended, err := waitUntil(ctx, t.pidFileTimeout, func() (bool, error) {
		if !t.IsRunning(ctx) {
			return true, nil
		}
		pid := t.daemonPID()
		if pid == 0 {
			return false, nil
		}
		if isDaemon, err := t.identify.isDaemon(pid, ""); !isDaemon {
			return false, err
		}
		if err := t.terminate(pid); err != nil {
			return false, err
		}
		return true, waitUntilStopped(ctx, func() (bool, error) {
			isDaemon, err := t.identify.isDaemon(pid, "")
			return !isDaemon, err
		})
	})
	if err == nil && !ended {
		err = errors.New("Could not find the running Modmux process. End modmux.exe in Task Manager, then try again.")
	}
	return err
}

// removeOlderService returns whether there was a service of an older version.
func (t *taskScheduler) removeOlderService(ctx context.Context) (bool, error) {
	sc := func(action string) process.Result {
		result, err := t.run(ctx, process.Options{}, "sc.exe", action, olderServiceName)
		if err != nil {
			return process.Result{Code: -1}
		}
		return result
	}
	isStopped := func() (bool, error) { return strings.Contains(sc("query").Stdout, "STOPPED"), nil }

	if !sc("query").OK() {
		return false, nil
	}
	stopped, _ := isStopped()
	if !stopped && sc("stop").OK() {
		if err := waitUntilStopped(ctx, isStopped); err != nil {
			return false, err
		}
		stopped = true
	}
	if !stopped || !sc("delete").OK() {
		return false, fmt.Errorf("The Windows service from an older version is still installed. Run these "+
			"as an administrator, then try again: sc.exe stop %s, then sc.exe delete %[1]s", olderServiceName)
	}
	return true, nil
}
