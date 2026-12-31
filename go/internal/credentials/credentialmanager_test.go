package credentials

import (
	"errors"
	"testing"

	"github.com/modmux/modmux/go/internal/testsystem"
)

// fakeCredentials holds one credential. Every call fails with err, if it is set.
type fakeCredentials struct {
	password []byte
	err      error
}

func (f *fakeCredentials) read(string) ([]byte, error) { return f.password, f.err }
func (f *fakeCredentials) delete(string) error         { return f.err }
func (f *fakeCredentials) write(_, _ string, password []byte) error {
	if f.err == nil {
		f.password = password
	}
	return f.err
}

func newCredentialManagerStore(t *testing.T, saved *Token) (*credentialManagerStore, *fakeCredentials) {
	manager := &fakeCredentials{}
	if saved != nil {
		manager.password = toWide(string(saved.encode()))
	}
	return &credentialManagerStore{manager: manager, target: "modmux-test", fallback: newTestFile(t)}, manager
}

func TestWideText(t *testing.T) {
	const text = "é€😀"
	if got := string(toWide(text)); got != "\xe9\x00\xac\x20\x3d\xd8\x00\xde\x00\x00" {
		t.Errorf("got %x", got)
	}
	if got := fromWide(toWide(text)); got != text {
		t.Errorf("got %q", got)
	}
}

func TestCredentialManagerMovesANewerTokenFromTheFile(t *testing.T) {
	store, _ := newCredentialManagerStore(t, older)
	testsystem.NoError(t, store.fallback.save(newer))
	expectLoad(t, store, newer)
	expectToken(t, store.fallback.load(), nil)
	expectLoad(t, store, newer)
}

func TestCredentialManagerIgnoresAnOlderTokenInTheFile(t *testing.T) {
	store, _ := newCredentialManagerStore(t, newer)
	testsystem.NoError(t, store.fallback.save(older))
	expectLoad(t, store, newer)
}

func TestCredentialManagerThatFails(t *testing.T) {
	store, manager := newCredentialManagerStore(t, nil)
	manager.err = errors.New("blocked")
	_, err := store.Load(ctx)
	testsystem.ExpectError(t, err, "blocked")
	testsystem.NoError(t, store.Save(ctx, newer))
	expectLoad(t, store, newer)
	testsystem.ExpectError(t, store.Clear(ctx), "Credential Manager kept it (blocked)")
	expectToken(t, store.fallback.load(), nil)
}
