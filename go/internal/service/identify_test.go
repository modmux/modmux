package service

import (
	"testing"

	"github.com/modmux/modmux/go/internal/process"
	"github.com/modmux/modmux/go/internal/testsystem"
)

const recorded = `C:\José\mm.exe --daemon`

// identifierOf sees one process. An empty image or command line is hidden.
func identifierOf(image, commandLine string, isWindows bool) *identifier {
	orHidden := func(text string) func(int) (string, error) {
		return func(int) (string, error) {
			if text == "" {
				return "", process.ErrHidden
			}
			return text, nil
		}
	}
	return &identifier{
		image:       orHidden(image),
		commandLine: orHidden(commandLine),
		exists:      func(int) bool { return true },
		isListening: func(int) bool { return false },
		program:     "/tools/gateway.exe",
		isWindows:   isWindows,
	}
}

func TestIsDaemon(t *testing.T) {
	testsystem.TempHome(t)
	for _, test := range []struct {
		name, image, commandLine, recorded string
		want                               bool
	}{
		{name: "compiled", image: "modmux.exe", want: true},
		{name: "release file name", image: "modmux-windows-x64.exe", want: true},
		{name: "name of this program", image: "gateway.exe", want: true},
		{name: "another program", image: "notepad.exe"},
		{name: "hidden image", commandLine: `"C:\bin\modmux.exe" --daemon`, want: true},
		{name: "renamed", image: "mm.exe", commandLine: `"C:\José\mm.exe" --daemon`, recorded: recorded, want: true},
		{name: "renamed elsewhere", image: "mm.exe", commandLine: `"C:\other\mm.exe" --daemon`, recorded: recorded},
		{name: "not a daemon", image: "mm.exe", commandLine: `"C:\José\mm.exe" status`, recorded: recorded},
		{name: "system service", image: "svchost.exe", recorded: recorded},
		{name: "system service in Node", image: "node.exe", recorded: recorded},
		{name: "Deno", image: "deno.exe", commandLine: `"C:\deno.exe" run --allow-all "C:\Jane Doe\cli\src\main.ts" --daemon`, want: true},
		{name: "Bun", image: "bun.exe", commandLine: `C:\bun.exe C:\modmux\cli\src\bun\main.ts --daemon`, want: true},
		{name: "another Deno program", image: "deno.exe", commandLine: `C:\deno.exe run C:\other\main.ts --daemon`},
		{name: "Node with a daemon of its own", image: "node.exe", commandLine: `C:\node.exe C:\other\server.js --daemon`},
		{name: "argument of another program", image: "x.exe", commandLine: `x.exe -c modmux --daemon`},
	} {
		got, err := identifierOf(test.image, test.commandLine, true).isDaemon(42, test.recorded)
		if err != nil || got != test.want {
			t.Errorf("%s: got %v, %v", test.name, got, err)
		}
	}
	// A process that has ended can still have its PID, but no command line.
	ended := identifierOf("", "", false)
	ended.commandLine = func(int) (string, error) { return "", nil }
	if got, err := ended.isDaemon(42, "/usr/local/bin/modmux --daemon"); got || err != nil {
		t.Errorf("ended: got %v, %v", got, err)
	}
	if got, err := ended.isDaemon(42, ""); got || err != nil {
		t.Errorf("ended, without a recorded command line: got %v, %v", got, err)
	}
	got, err := identifierOf("", "/usr/local/bin/modmux --daemon", false).isDaemon(42, "")
	if err != nil || !got {
		t.Errorf("on Unix: got %v, %v", got, err)
	}
}

func TestIsDaemonDoesNotGuess(t *testing.T) {
	testsystem.TempHome(t)
	_, err := identifierOf("", "", true).isDaemon(42, "")
	testsystem.ExpectError(t, err, "process 42 is Modmux")
	_, err = identifierOf("mm.exe", "", true).isDaemon(42, recorded)
	testsystem.ExpectError(t, err, "process 42 is Modmux")
	// The name of a runtime does not say which program it runs.
	_, err = identifierOf("node.exe", "", true).isDaemon(42, "")
	testsystem.ExpectError(t, err, "process 42 is Modmux")

	renamed := identifierOf("mm.exe", `"C:\José\mm.exe" --daemon`, true)
	if got, err := renamed.isDaemon(42, ""); got || err != nil {
		t.Errorf("got %v, %v", got, err)
	}
	// As when another program has the configured port, 11435.
	renamed.isListening = func(port int) bool { return port == 11436 }
	_, err = renamed.isDaemon(42, "")
	testsystem.ExpectError(t, err, "process 42 is Modmux")
}

func TestScriptsOfOtherProgramsAreNoRenamedModmux(t *testing.T) {
	testsystem.TempHome(t)
	for _, commandLine := range []string{
		"/usr/bin/node /srv/other/server.js --daemon",
		`C:\Program Files\nodejs\node.exe C:\other\server.js --daemon`,
		"bun other.ts --daemon",
		"deno run other.ts --daemon",
	} {
		script := identifierOf("", commandLine, false)
		script.isListening = func(int) bool { return true }
		if got, err := script.isDaemon(42, ""); got || err != nil {
			t.Errorf("%s: got %v, %v", commandLine, got, err)
		}
	}
}
