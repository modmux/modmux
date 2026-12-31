package credentials

import (
	"bytes"
	"cmp"
	"context"
	"encoding/binary"
	"errors"
	"fmt"
	"os"
	"unicode/utf16"
)

// credentialManager is the part of Windows Credential Manager that modmux uses.
type credentialManager interface {
	// read returns nil if there is no such credential.
	read(target string) ([]byte, error)
	write(target, username string, password []byte) error
	// delete does nothing if there is no such credential.
	delete(target string) error
}

// credentialTarget is the name of the credential. Tests set another one to keep
// away from the user's saved sign-in.
func credentialTarget() string {
	return cmp.Or(os.Getenv("MODMUX_CREDENTIAL_TARGET"), serviceName)
}

// credentialManagerStore keeps the token in Credential Manager, or in a file
// when that fails.
type credentialManagerStore struct {
	manager  credentialManager
	target   string
	fallback *fileStore
}

func (s *credentialManagerStore) Save(_ context.Context, token *Token) error {
	if s.write(token) != nil {
		return s.fallback.save(token)
	}
	clearOlderToken(s.fallback)
	return nil
}

// Load fails if Credential Manager cannot be read and there is no token file.
func (s *credentialManagerStore) Load(context.Context) (*Token, error) {
	fileToken := s.fallback.load()
	password, err := s.manager.read(s.target)
	if err != nil {
		if fileToken != nil {
			return fileToken, nil
		}
		return nil, err
	}
	stored := parseToken(fromWide(password))
	// The file is newer if the last sign-in could not reach Credential Manager.
	if fileToken == nil || stored != nil && !fileToken.isNewerThan(stored) {
		return stored, nil
	}
	if s.write(fileToken) == nil {
		clearOlderToken(s.fallback)
	}
	return fileToken, nil
}

func (s *credentialManagerStore) Clear(context.Context) error {
	err := s.manager.delete(s.target)
	if err != nil {
		err = fmt.Errorf("Credential Manager kept it (%w). Delete %q in Credential Manager, then try again.", err, s.target)
	}
	return joinErrors(err, s.fallback.clear())
}

func (s *credentialManagerStore) write(token *Token) error {
	password := toWide(string(token.encode()))
	if err := s.manager.write(s.target, accountName, password); err != nil {
		return err
	}
	stored, err := s.manager.read(s.target)
	if err == nil && !bytes.Equal(stored, password) {
		err = errors.New("the credential was not stored")
	}
	return err
}

// toWide returns UTF-16 bytes that end with a null character, as earlier
// versions stored them.
func toWide(text string) []byte {
	var wide []byte
	for _, unit := range append(utf16.Encode([]rune(text)), 0) {
		wide = binary.LittleEndian.AppendUint16(wide, unit)
	}
	return wide
}

func fromWide(wide []byte) string {
	units := make([]uint16, len(wide)/2)
	for i := range units {
		units[i] = binary.LittleEndian.Uint16(wide[2*i:])
	}
	if n := len(units); n > 0 && units[n-1] == 0 {
		units = units[:n-1]
	}
	return string(utf16.Decode(units))
}
