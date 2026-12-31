package credentials

import (
	"encoding/hex"
	"strings"
	"testing"

	"github.com/modmux/modmux/go/internal/process"
	"github.com/modmux/modmux/go/internal/testsystem"
)

func keychainWith(security testsystem.Program) *keychainStore {
	return &keychainStore{run: testsystem.Programs{"security": security}.Runner()}
}

func TestKeychainLoad(t *testing.T) {
	expectLoad(t, keychainWith(testsystem.Always(0, string(older.encode())+"\n", "")), older)
	expectLoad(t, keychainWith(testsystem.Always(44, "", "could not be found")), nil)

	_, err := keychainWith(testsystem.Always(36, "", "User interaction is not allowed.")).Load(ctx)
	testsystem.ExpectError(t, err, "User interaction is not allowed.", "security unlock-keychain")
	_, err = keychainWith(testsystem.Always(36, "", "")).Load(ctx)
	testsystem.ExpectError(t, err, "exited with code 36")
}

func TestKeychainSaveSendsTheTokenAsInput(t *testing.T) {
	var input, args string
	store := keychainWith(func(options process.Options, given []string) (process.Result, error) {
		input, args = options.Input, strings.Join(given, " ")
		return process.Result{}, nil
	})
	token := &Token{AccessToken: `secret-é"'$x`, ExpiresAt: 1}
	testsystem.NoError(t, store.Save(ctx, token))
	fields := strings.Fields(input)
	saved, err := hex.DecodeString(fields[len(fields)-1])
	testsystem.NoError(t, err)
	expectToken(t, parseToken(string(saved)), token)
	if args != "-i" {
		t.Errorf("args are %q", args)
	}
	testsystem.ExpectError(t, store.Save(ctx, &Token{AccessToken: strings.Repeat("x", 2000)}), "too long")
}

func TestKeychainClear(t *testing.T) {
	testsystem.NoError(t, keychainWith(testsystem.Always(44, "", "")).Clear(ctx))
	testsystem.ExpectError(t, keychainWith(testsystem.Always(36, "", "locked")).Clear(ctx), "kept it (locked)")
	store := &keychainStore{run: testsystem.Programs{}.Runner()}
	testsystem.ExpectError(t, store.Clear(ctx), "security")
}
