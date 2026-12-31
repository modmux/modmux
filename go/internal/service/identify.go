package service

import (
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"time"

	"github.com/modmux/modmux/go/internal/config"
	"github.com/modmux/modmux/go/internal/process"
)

// identifier tells whether a PID is still a modmux, and not another program that
// was given the PID later. Tests replace what it asks the system.
type identifier struct {
	image       func(pid int) (string, error)
	commandLine func(pid int) (string, error)
	exists      func(pid int) bool
	isListening func(port int) bool
	program     string // The path of this program
	isWindows   bool
}

func newIdentifier() *identifier {
	program, _ := os.Executable()
	return &identifier{
		image:       process.Image,
		commandLine: process.CommandLine,
		exists:      process.Exists,
		isListening: isListening,
		program:     program,
		isWindows:   runtime.GOOS == "windows",
	}
}

// modmuxProgram also matches a download that is still named after its platform.
var modmuxProgram = regexp.MustCompile(`(?i)^modmux[^\\/]*$`)

// These run modmux from source, so their name does not identify it.
var (
	runtimeImage         = regexp.MustCompile(`(?i)^(deno|node|bun)\.exe$`)
	runtimeWithArguments = regexp.MustCompile(`(?i)(^|[\\/])(deno|node|bun)(\.exe)? `)
)

// isDaemon fails if it cannot tell. startCommand is the recorded command line of
// the daemon, or "". It identifies a daemon whose program is not called modmux.
func (i *identifier) isDaemon(pid int, startCommand string) (bool, error) {
	image := ""
	if i.isWindows {
		found, err := i.image(pid)
		if errors.Is(err, process.ErrNotRunning) {
			return false, nil
		}
		if err == nil && i.isModmuxProgram(found) {
			return true, nil
		}
		couldRunSource := startCommand == "" && runtimeImage.MatchString(found)
		if !couldRunSource {
			image = found
		}
	}
	commandLine, err := i.commandLine(pid)
	switch {
	case err == nil:
		return i.isDaemonCommand(pid, commandLine, startCommand)
	case errors.Is(err, process.ErrNotRunning):
		return false, nil
	// Windows hides the command line of its own services, which often reuse a PID.
	case image != "" && !strings.Contains(startCommand, image):
		return false, nil
	}
	return false, unknownProcessError(pid)
}

// isProbablyDaemon trusts the PID if it cannot tell. Do not use this to decide
// whether to end the process.
func (i *identifier) isProbablyDaemon(pid int, startCommand string) bool {
	is, err := i.isDaemon(pid, startCommand)
	if err != nil {
		return i.exists(pid)
	}
	return is
}

// isModmuxProgram also accepts this program's own name, because it can have been
// renamed.
func (i *identifier) isModmuxProgram(name string) bool {
	return modmuxProgram.MatchString(name) || name == filepath.Base(i.program)
}

// modmuxSource is modmux run from source, as versions in TypeScript can be.
var modmuxSource = regexp.MustCompile(`(^|[\\/])cli[\\/]src[\\/](bun[\\/])?main\.ts$`)

var daemonOption = regexp.MustCompile(` --daemon(\s|$)`)

// isDaemonCommand fails if it might be a renamed modmux, and startCommand cannot
// tell.
func (i *identifier) isDaemonCommand(pid int, commandLine, startCommand string) (bool, error) {
	commandLine = normalizeCommandLine(commandLine)
	// A process that has ended can still have its PID, but no command line.
	if startCommand != "" && commandLine == startCommand {
		return true, nil
	}
	// How Deno ran version 0.8.0 and earlier from source.
	commandLine = strings.Replace(commandLine, " run --allow-all ", " ", 1)
	option := daemonOption.FindStringIndex(commandLine)
	// With other options first, the name can be an argument of another program.
	if option == nil || strings.Contains(commandLine[:option[0]], " -") {
		return false, nil
	}
	program := commandLine[:option[0]]
	if i.isModmuxProgram(program[strings.LastIndexAny(program, `\/`)+1:]) || modmuxSource.MatchString(program) {
		return true, nil
	}
	hasOtherArguments := option[1] < len(commandLine)
	couldBeRenamed := !hasOtherArguments && !runtimeWithArguments.MatchString(program)
	if startCommand == "" && couldBeRenamed && i.isAnyModmuxPortListening() {
		return false, unknownProcessError(pid)
	}
	return false, nil
}

// isAnyModmuxPortListening also checks the ports that modmux uses when the
// configured one is taken.
func (i *identifier) isAnyModmuxPortListening() bool {
	first := config.DefaultPort
	if settings, err := config.Load(); err == nil {
		first = settings.Port
	}
	for port := first; port < first+portCandidates && port <= 65535; port++ {
		if i.isListening(port) {
			return true
		}
	}
	return false
}

func unknownProcessError(pid int) error {
	return fmt.Errorf("Could not check whether process %d is Modmux. If it is, end it yourself. Then delete modmux.pid from the Modmux folder and try again.", pid)
}

// normalizeCommandLine makes command lines comparable, however each system
// quotes them.
func normalizeCommandLine(commandLine string) string {
	return strings.Join(strings.Fields(strings.ReplaceAll(commandLine, `"`, "")), " ")
}

func isListening(port int) bool {
	connection, err := net.DialTimeout("tcp", localAddress(port), time.Second)
	if err != nil {
		return false
	}
	connection.Close()
	return true
}

func localAddress(port int) string { return net.JoinHostPort("127.0.0.1", strconv.Itoa(port)) }
