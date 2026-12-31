// Package credentials keeps the user's sign-in where modmux 0.9.0 keeps it, in
// the same format, so that either version can read what the other saved.
package credentials

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/modmux/modmux/go/internal/config"
	"github.com/modmux/modmux/go/internal/logfile"
	"github.com/modmux/modmux/go/internal/process"
)

const (
	serviceName = "modmux"
	accountName = "copilot"
)

// Token is a saved GitHub sign-in. Times are in milliseconds since 1970.
type Token struct {
	AccessToken  string `json:"accessToken"`
	ExpiresAt    int64  `json:"expiresAt"`
	RefreshToken string `json:"refreshToken,omitempty"`
	CreatedAt    int64  `json:"createdAt"` // 0 in files from early versions
}

// IsValid reports whether there is a token and it has not expired.
func (t *Token) IsValid() bool { return t != nil && t.ExpiresAt > time.Now().UnixMilli() }

func (t *Token) isNewerThan(other *Token) bool { return t.CreatedAt > other.CreatedAt }

// Store keeps one sign-in.
type Store interface {
	Save(ctx context.Context, token *Token) error
	// Load returns nil if nobody is signed in. An error means that it cannot tell.
	Load(ctx context.Context) (*Token, error)
	// Clear deletes the token, if there is one. It fails if the token is known to
	// remain.
	Clear(ctx context.Context) error
}

// NewStore returns the store for this system.
func NewStore() Store {
	file := newFileStore(filepath.Join(config.HomeDir(), ".modmux"))
	switch runtime.GOOS {
	case "darwin":
		return &keychainStore{run: process.Run}
	case "windows":
		return &credentialManagerStore{
			manager:  windowsCredentials{},
			target:   credentialTarget(),
			fallback: file,
		}
	default:
		return &keyringStore{run: process.Run, limits: defaultKeyringLimits, fallback: file}
	}
}

// TokenFromVariable returns the token in MODMUX_GITHUB_TOKEN, or "". It comes
// before the saved sign-in.
func TokenFromVariable() string { return os.Getenv("MODMUX_GITHUB_TOKEN") }

// parseToken returns nil if text is not a token.
func parseToken(text string) *Token {
	var token *Token
	if json.Unmarshal([]byte(strings.TrimSpace(text)), &token) != nil {
		return nil
	}
	return token
}

func (t *Token) encode() []byte {
	encoded, err := json.Marshal(t)
	if err != nil {
		panic(err) // Text and numbers can always be encoded.
	}
	return encoded
}

// clearOlderToken is for after a sign-in, which has worked even if an older
// token stays in the file.
func clearOlderToken(file *fileStore) {
	if err := file.clear(); err != nil {
		logfile.Write(logfile.Warn, fmt.Sprintf("An older sign-in is still saved. %v", err))
	}
}

// joinErrors is errors.Join on one line, for messages that people read.
func joinErrors(errs ...error) error {
	var messages []string
	for _, err := range errs {
		if err != nil {
			messages = append(messages, err.Error())
		}
	}
	if messages == nil {
		return nil
	}
	return errors.New(strings.Join(messages, " "))
}
