package credentials

import (
	"context"
	"encoding/hex"
	"errors"
	"fmt"

	"github.com/modmux/modmux/go/internal/process"
)

const (
	// security -i splits longer lines, which would run part of the token as a
	// command.
	maxSecurityCommandLength = 4000
	// securityNotFound is how security exits when the Keychain has no such entry.
	securityNotFound = 44

	howToUnlockKeychain = "Unlock the Keychain, then try again. Over SSH, run 'security unlock-keychain' first."
)

// keychainStore uses the security program of macOS. The Keychain gives an entry
// only to the program that saved it, and that is security, whichever modmux
// runs it. Calling the Keychain directly would tie the entry to one build of
// modmux instead.
type keychainStore struct{ run process.Runner }

func (s *keychainStore) Save(ctx context.Context, token *Token) error {
	// -U replaces an existing entry.
	command := fmt.Sprintf("add-generic-password -s %s -a %s -U -X %s\n",
		serviceName, accountName, hex.EncodeToString(token.encode()))
	if len(command) > maxSecurityCommandLength {
		return errors.New("Keychain save failed: the token is too long")
	}
	// Other programs can read a command's arguments, so send the token as input.
	result, err := s.run(ctx, process.Options{Input: command}, "security", "-i")
	if err != nil {
		return err
	}
	if !result.OK() {
		return fmt.Errorf("Keychain save failed (%s). %s", result.Reason(), howToUnlockKeychain)
	}
	return nil
}

// Load fails if the Keychain cannot be read, for example while it is locked.
func (s *keychainStore) Load(ctx context.Context) (*Token, error) {
	result, err := s.run(ctx, process.Options{}, "security",
		"find-generic-password", "-s", serviceName, "-a", accountName, "-w")
	if err != nil {
		return nil, err
	}
	if result.Code == securityNotFound {
		return nil, nil
	}
	if !result.OK() {
		return nil, fmt.Errorf("The Keychain did not give it to modmux (%s). %s", result.Reason(), howToUnlockKeychain)
	}
	return parseToken(result.Stdout), nil
}

func (s *keychainStore) Clear(ctx context.Context) error {
	result, err := s.run(ctx, process.Options{}, "security",
		"delete-generic-password", "-s", serviceName, "-a", accountName)
	if err != nil {
		return err
	}
	if !result.OK() && result.Code != securityNotFound {
		return fmt.Errorf("The Keychain kept it (%s). Unlock the Keychain, or delete %q in Keychain Access, then try again.", result.Reason(), serviceName)
	}
	return nil
}
