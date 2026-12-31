package credentials

import (
	"os/exec"
	"strings"
	"testing"

	"github.com/modmux/modmux/go/internal/testsystem"
)

func TestRealCredentialManager(t *testing.T) {
	const target = "modmux-go-test"
	manager := windowsCredentials{}
	t.Cleanup(func() { manager.delete(target) })
	testsystem.NoError(t, manager.delete(target)) // There is none, which is fine.

	store := &credentialManagerStore{manager: manager, target: target, fallback: newTestFile(t)}
	expectLoad(t, store, nil)
	testsystem.NoError(t, store.Save(ctx, older))
	expectLoad(t, store, older)
	expectToken(t, store.fallback.load(), nil)
	list, err := exec.Command("cmdkey", "/list").Output()
	testsystem.NoError(t, err)
	if !strings.Contains(string(list), "target="+target) {
		t.Error("Windows does not list the credential")
	}
	testsystem.NoError(t, store.Clear(ctx))
	expectLoad(t, store, nil)
}
