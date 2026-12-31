package credentials

import (
	"errors"
	"fmt"
	"slices"
	"strings"
	"testing"

	"github.com/modmux/modmux/go/internal/process"
	"github.com/modmux/modmux/go/internal/testsystem"
)

// fakeKeyring answers like secret-tool 0.21.7 with GNOME Keyring.
type fakeKeyring struct {
	programs testsystem.Programs
	state    string // "locked", "unreachable", "hanging", or "" when it is unlocked
	entry    string
	calls    []string
}

func newKeyringStore(t *testing.T, state string, saved *Token) (*keyringStore, *fakeKeyring) {
	keyring := &fakeKeyring{state: state}
	if saved != nil {
		keyring.entry = string(saved.encode())
	}
	keyring.programs = testsystem.Programs{"secret-tool": keyring.secretTool}
	keyring.setOwner("gnome-keyring-d")
	return &keyringStore{run: keyring.programs.Runner(), fallback: newTestFile(t)}, keyring
}

func (k *fakeKeyring) setOwner(process string) {
	k.programs["busctl"] = testsystem.Always(0, "PID=1\nComm="+process+"\n", "")
}

func (k *fakeKeyring) secretTool(options process.Options, args []string) (process.Result, error) {
	k.calls = append(k.calls, strings.Join(args, " "))
	action := args[0]
	switch {
	case k.state == "hanging":
		return process.Result{}, errors.New("secret-tool did not finish within 5 seconds")
	case k.state == "unreachable":
		return process.Result{Code: 1, Stderr: "secret-tool: Cannot autolaunch D-Bus"}, nil
	case action == "search" && k.entry == "":
		return process.Result{}, nil
	case action == "search" && k.state == "locked":
		return process.Result{Stdout: "[/1]\nlabel = \ncreated = \n"}, nil
	case action == "search":
		return process.Result{Stdout: fmt.Sprintf("[/1]\nlabel = T\nsecret = %s\ncreated = \n", k.entry)}, nil
	case k.state == "locked":
		return process.Result{Code: 1}, nil
	case action == "store":
		k.entry = options.Input
	case action == "clear" && k.entry == "":
		return process.Result{Code: 1}, nil
	case action == "clear":
		k.entry = ""
	}
	return process.Result{}, nil
}

func TestKeyringSave(t *testing.T) {
	store, keyring := newKeyringStore(t, "", nil)
	testsystem.NoError(t, store.fallback.save(older))
	testsystem.NoError(t, store.Save(ctx, newer))
	expectLoad(t, store, newer)
	expectToken(t, store.fallback.load(), nil)
	if !store.fallback.usesKeyring() {
		t.Error("did not note that the keyring is used")
	}
	if slices.ContainsFunc(keyring.calls, func(call string) bool { return strings.Contains(call, newer.AccessToken) }) {
		t.Error("passed the token as an argument")
	}
}

func TestKeyringSaveFallsBackToTheFile(t *testing.T) {
	for _, state := range []string{"locked", "unreachable", "hanging"} {
		store, _ := newKeyringStore(t, state, older)
		testsystem.NoError(t, store.Save(ctx, newer))
		expectToken(t, store.fallback.load(), newer)
		expectLoad(t, store, newer)
	}
	store := &keyringStore{run: testsystem.Programs{}.Runner(), fallback: newTestFile(t)}
	testsystem.NoError(t, store.Save(ctx, newer))
	expectLoad(t, store, newer)
	testsystem.NoError(t, store.Clear(ctx))
}

func TestKeyringLoadPrefersTheNewestToken(t *testing.T) {
	for _, test := range []struct{ inKeyring, inFile, want *Token }{
		{older, newer, newer},
		{newer, older, newer},
		{nil, older, older},
		{older, &Token{AccessToken: "no-creation-time", ExpiresAt: 1}, older},
	} {
		store, keyring := newKeyringStore(t, "", test.inKeyring)
		testsystem.NoError(t, store.fallback.save(test.inFile))
		expectLoad(t, store, test.want)
		// Other commands can open a window that asks for a password.
		if want := []string{"search --all service modmux account copilot"}; !slices.Equal(keyring.calls, want) {
			t.Errorf("ran %q", keyring.calls)
		}
	}
}

func TestKeyringLoadReportsATokenItCannotRead(t *testing.T) {
	for state, message := range map[string]string{"locked": "locked", "hanging": "did not finish"} {
		store, _ := newKeyringStore(t, state, older)
		_, err := store.Load(ctx)
		testsystem.ExpectError(t, err, message)
	}
	store, _ := newKeyringStore(t, "unreachable", nil)
	expectLoad(t, store, nil)
}

func TestKeyringThatCanNoLongerBeChecked(t *testing.T) {
	for reason, change := range map[string]func(*fakeKeyring){
		"Cannot autolaunch":            func(k *fakeKeyring) { k.state = "unreachable" },
		"keepassxc":                    func(k *fakeKeyring) { k.setOwner("keepassxc") },
		"secret-tool is not installed": func(k *fakeKeyring) { delete(k.programs, "secret-tool") },
	} {
		store, keyring := newKeyringStore(t, "", nil)
		testsystem.NoError(t, store.Save(ctx, newer))
		change(keyring)
		_, err := store.Load(ctx)
		testsystem.ExpectError(t, err, reason)
		testsystem.ExpectError(t, store.Clear(ctx), reason)
		testsystem.NoError(t, store.Save(ctx, older))
		expectLoad(t, store, older)
	}
}

func TestKeyringLeavesOtherKeyringsAlone(t *testing.T) {
	store, keyring := newKeyringStore(t, "", nil)
	keyring.setOwner("keepassxc")
	testsystem.NoError(t, store.Save(ctx, newer))
	testsystem.NoError(t, store.Clear(ctx))
	expectLoad(t, store, nil)
	if len(keyring.calls) > 0 {
		t.Errorf("ran %q", keyring.calls)
	}
}

func TestKeyringClear(t *testing.T) {
	store, keyring := newKeyringStore(t, "", older)
	testsystem.NoError(t, store.fallback.save(newer))
	testsystem.NoError(t, store.Clear(ctx))
	expectLoad(t, store, nil)
	keyring.state = "unreachable"
	expectLoad(t, store, nil)

	for state, message := range map[string]string{"locked": "locked", "hanging": "did not finish"} {
		store, _ := newKeyringStore(t, state, older)
		testsystem.NoError(t, store.fallback.save(newer))
		testsystem.ExpectError(t, store.Clear(ctx), message)
		expectToken(t, store.fallback.load(), nil)
	}
}

func TestParseSearchOutputUsesTheNewestOfSeveralEntries(t *testing.T) {
	entry := func(secret string) string { return "[/1]\nlabel = T\n" + secret + "created = \n" }
	saved := func(token *Token) string { return "secret = " + string(token.encode()) + "\n" }
	found := parseSearchOutput(entry(saved(older)) + entry("") + entry(saved(newer)))
	expectToken(t, found.token, newer)
}
