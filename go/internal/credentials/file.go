package credentials

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"

	"github.com/modmux/modmux/go/internal/files"
	"github.com/modmux/modmux/go/internal/logfile"
)

// keyringMarker is an entry in the token file that says that the keyring has
// the token.
const keyringMarker = "savedInKeyring"

// fileStore keeps the token in a file that only the user can read. The other
// stores fall back to it.
type fileStore struct{ path string }

func newFileStore(dir string) *fileStore {
	return &fileStore{path: filepath.Join(dir, "tokens.json")}
}

type entries map[string]json.RawMessage

// read returns nil entries if the file is missing or is not a JSON object.
func (s *fileStore) read() (entries, error) {
	contents, err := os.ReadFile(s.path)
	if err != nil {
		return nil, err
	}
	var found entries
	if json.Unmarshal(contents, &found) != nil {
		return nil, nil
	}
	return found, nil
}

func (s *fileStore) write(contents entries) error {
	encoded, err := json.MarshalIndent(contents, "", "  ")
	if err != nil {
		return err
	}
	return files.Write(s.path, encoded, files.Private)
}

func (s *fileStore) save(token *Token) error {
	found, _ := s.read()
	if found == nil {
		found = entries{}
	}
	found[accountName] = token.encode()
	return s.write(found)
}

// load returns nil if the file cannot be read or has no token.
func (s *fileStore) load() *Token {
	found, _ := s.read()
	return parseToken(string(found[accountName]))
}

// clear also empties a file that is not valid, which can still hold the token.
func (s *fileStore) clear() error {
	found, err := s.read()
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err == nil {
		if _, hasToken := found[accountName]; found != nil && !hasToken {
			return nil
		}
		if found == nil {
			found = entries{}
		}
		delete(found, accountName)
		err = s.write(found)
	}
	if err != nil {
		return fmt.Errorf("%s could not be changed (%w). Close any program that uses this file, or delete the file yourself, then try again.", s.path, err)
	}
	return nil
}

// usesKeyring reports whether the last known place of a token is the keyring.
func (s *fileStore) usesKeyring() bool {
	found, _ := s.read()
	return string(found[keyringMarker]) == "true"
}

// recordKeyringUse never fails, because the sign-in or sign-out itself has worked.
func (s *fileStore) recordKeyringUse(used bool) {
	if used == s.usesKeyring() {
		return
	}
	found, _ := s.read()
	if found == nil {
		found = entries{}
	}
	if used {
		found[keyringMarker] = json.RawMessage("true")
	} else {
		delete(found, keyringMarker)
	}
	if err := s.write(found); err != nil {
		logfile.Write(logfile.Warn, fmt.Sprintf("Could not update %s. %v", s.path, err))
	}
}
