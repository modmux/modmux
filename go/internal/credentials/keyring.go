package credentials

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"time"

	"github.com/modmux/modmux/go/internal/process"
)

const (
	keyringLabel = "Modmux Copilot Token"
	secretsName  = "org.freedesktop.secrets"

	// gnomeKeyringProcess is the only keyring known to answer a search without
	// opening a window. KeePassXC opens one for every search while locked, and
	// later hides what modmux saved. Linux shortens process names to 15 characters.
	gnomeKeyringProcess = "gnome-keyring-d"
)

type keyringLimits struct {
	// answer is for commands that never wait for a person.
	answer time.Duration
	// unlock is for saving, which can open a window that asks for the keyring's
	// password.
	unlock time.Duration
}

var defaultKeyringLimits = keyringLimits{answer: 5 * time.Second, unlock: time.Minute}

// keyringStore keeps the token in GNOME Keyring, or in a file when the keyring
// cannot save it or the system uses another one. Only Save can open a window
// that asks to unlock the keyring.
type keyringStore struct {
	run      process.Runner
	limits   keyringLimits
	fallback *fileStore
}

type keyringState int

const (
	keyringUnreachable keyringState = iota
	keyringAbsent
	keyringLocked
	keyringReadable
)

type keyringEntry struct {
	state  keyringState
	token  *Token // if readable
	reason string // if unreachable
}

func (s *keyringStore) Save(ctx context.Context, token *Token) error {
	if !s.saveToKeyring(ctx, token) {
		return s.fallback.save(token)
	}
	clearOlderToken(s.fallback)
	s.fallback.recordKeyringUse(true)
	return nil
}

// Load fails if there is no token file, and the keyring does not answer or has a
// token that cannot be read. It never moves a token from the file, because
// saving can open a window.
func (s *keyringStore) Load(ctx context.Context) (*Token, error) {
	// First, so that a sign-in that moves the token meanwhile is not missed.
	fileToken := s.fallback.load()
	entry, err := s.findEntry(ctx)
	if entry.state == keyringReadable {
		// The file is newer if the last sign-in could not use the keyring.
		if fileToken != nil && fileToken.isNewerThan(entry.token) {
			return fileToken, nil
		}
		return entry.token, nil
	}
	switch {
	case fileToken != nil:
		return fileToken, nil
	case err != nil:
		return nil, err
	case entry.state == keyringLocked:
		return nil, errors.New("Your keyring is locked. Unlock it, for example by logging in to your desktop, then try again.")
	case entry.state == keyringUnreachable && s.fallback.usesKeyring():
		return nil, fmt.Errorf("It is in GNOME Keyring, which modmux cannot read here (%s).", entry.reason)
	}
	return nil, nil
}

func (s *keyringStore) Clear(ctx context.Context) error {
	fileErr := s.fallback.clear()
	return joinErrors(s.clearKeyring(ctx), fileErr)
}

func (s *keyringStore) saveToKeyring(ctx context.Context, token *Token) bool {
	if missing, err := s.findGnomeKeyring(ctx); err != nil || missing != "" {
		return false
	}
	result, err := s.run(ctx, process.Options{Input: string(token.encode()), Timeout: s.limits.unlock},
		"secret-tool", withAttributes("store", "--label="+keyringLabel)...)
	if err != nil || !result.OK() {
		return false
	}
	entry, err := s.findEntry(ctx)
	return err == nil && entry.state == keyringReadable && entry.token.AccessToken == token.AccessToken
}

func (s *keyringStore) clearKeyring(ctx context.Context) error {
	missing, err := s.findGnomeKeyring(ctx)
	if err != nil {
		return err
	}
	if missing == "" {
		// Its exit code is the same for a locked entry and for no entry.
		if _, _, err := s.runIfInstalled(ctx, "secret-tool", withAttributes("clear")...); err != nil {
			return err
		}
	}
	entry, err := s.findEntry(ctx)
	if err != nil {
		return err
	}
	switch entry.state {
	case keyringReadable:
		return fmt.Errorf("Secret Service kept it. Delete %q in your keyring app, then try again.", keyringLabel)
	case keyringLocked:
		return errors.New("Your keyring is locked and still has it. Unlock the keyring, then try again.")
	case keyringUnreachable:
		if !s.fallback.usesKeyring() {
			return nil
		}
		return fmt.Errorf("It is in GNOME Keyring, which modmux cannot reach here (%s). Log out from your desktop session, with secret-tool installed.", entry.reason)
	}
	s.fallback.recordKeyringUse(false)
	return nil
}

// findEntry fails if the keyring does not answer in time.
func (s *keyringStore) findEntry(ctx context.Context) (keyringEntry, error) {
	missing, err := s.findGnomeKeyring(ctx)
	if err != nil || missing != "" {
		return keyringEntry{reason: missing}, err
	}
	// "secret-tool lookup" would open a window if the keyring is locked.
	result, installed, err := s.runIfInstalled(ctx, "secret-tool", withAttributes("search", "--all")...)
	switch {
	case err != nil:
		return keyringEntry{}, err
	case !installed:
		return keyringEntry{reason: "secret-tool is not installed"}, nil
	case !result.OK():
		return keyringEntry{reason: result.Reason()}, nil
	}
	return parseSearchOutput(result.Stdout), nil
}

var busOwnerName = regexp.MustCompile(`(?m)^Comm=(.*)$`)

// findGnomeKeyring asks the message bus, which never opens a window. It returns
// "" if GNOME Keyring runs, and otherwise why modmux cannot use it.
func (s *keyringStore) findGnomeKeyring(ctx context.Context) (missing string, err error) {
	// Starts the system's keyring. This fails if another program already runs as
	// the keyring, which is fine.
	_, _, err = s.runIfInstalled(ctx, "busctl", "--user", "call",
		"org.freedesktop.DBus", "/org/freedesktop/DBus", "org.freedesktop.DBus",
		"StartServiceByName", "su", secretsName, "0")
	if err != nil {
		return "", err
	}
	status, installed, err := s.runIfInstalled(ctx, "busctl", "--user", "status", secretsName)
	if err != nil {
		return "", err
	}
	if !installed {
		return "busctl is not installed", nil
	}
	if !status.OK() {
		return status.Reason(), nil
	}
	owner := "an unknown keyring"
	if match := busOwnerName.FindStringSubmatch(status.Stdout); match != nil {
		owner = match[1]
	}
	if owner != gnomeKeyringProcess {
		return "the system uses " + owner, nil
	}
	return "", nil
}

func (s *keyringStore) runIfInstalled(ctx context.Context, program string, args ...string) (result process.Result, installed bool, err error) {
	result, err = s.run(ctx, process.Options{Timeout: s.limits.answer}, program, args...)
	if process.IsNotInstalled(err) {
		return process.Result{}, false, nil
	}
	return result, true, err
}

func withAttributes(args ...string) []string {
	return append(args, "service", serviceName, "account", accountName)
}

var (
	searchEntry  = regexp.MustCompile(`(?m)^\[`)
	searchSecret = regexp.MustCompile(`(?m)^secret = (.*)$`)
)

// parseSearchOutput reads "secret-tool search --all", which lists a locked entry
// without its secret. It returns the newest token that it can read.
func parseSearchOutput(output string) keyringEntry {
	secrets := searchSecret.FindAllStringSubmatch(output, -1)
	var newest *Token
	for _, secret := range secrets {
		token := parseToken(secret[1])
		if token != nil && (newest == nil || token.isNewerThan(newest)) {
			newest = token
		}
	}
	if newest != nil {
		return keyringEntry{state: keyringReadable, token: newest}
	}
	if len(searchEntry.FindAllString(output, -1)) > len(secrets) {
		return keyringEntry{state: keyringLocked}
	}
	return keyringEntry{state: keyringAbsent}
}
