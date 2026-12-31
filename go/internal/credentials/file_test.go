package credentials

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"testing"

	"github.com/modmux/modmux/go/internal/testsystem"
)

var (
	ctx   = context.Background()
	older = &Token{AccessToken: "made-up-older", ExpiresAt: 4102444800000, CreatedAt: 1}
	newer = &Token{AccessToken: "made-up-newer", ExpiresAt: 4102444800000, CreatedAt: 2}
)

func expectToken(t *testing.T, got, want *Token) {
	t.Helper()
	if got == nil || want == nil {
		if got != want {
			t.Errorf("got token %v, want %v", got, want)
		}
	} else if *got != *want {
		t.Errorf("got token %v, want %v", *got, *want)
	}
}

func expectLoad(t *testing.T, store Store, want *Token) {
	t.Helper()
	got, err := store.Load(ctx)
	testsystem.NoError(t, err)
	expectToken(t, got, want)
}

func newTestFile(t *testing.T) *fileStore {
	return newFileStore(filepath.Join(testsystem.TempHome(t), ".modmux"))
}

func writeTokenFile(t *testing.T, file *fileStore, contents string) {
	t.Helper()
	testsystem.NoError(t, os.MkdirAll(filepath.Dir(file.path), 0o777))
	testsystem.NoError(t, os.WriteFile(file.path, []byte(contents), 0o644))
}

func TestFileReadsWhat090Wrote(t *testing.T) {
	file := newTestFile(t)
	writeTokenFile(t, file, "{\n  \"copilot\": {\n    \"accessToken\": \"made-up-older\",\n    \"expiresAt\": 4102444800000,\n    \"createdAt\": 1\n  }\n}")
	expectToken(t, file.load(), older)
}

func TestFileIsPrivateAndKeepsOtherEntries(t *testing.T) {
	file := newTestFile(t)
	writeTokenFile(t, file, `{"other": 1}`)
	testsystem.NoError(t, file.save(older))
	if info, _ := os.Stat(file.path); runtime.GOOS != "windows" && info.Mode().Perm() != 0o600 {
		t.Errorf("mode is %v", info.Mode())
	}
	testsystem.NoError(t, file.clear())
	contents, _ := os.ReadFile(file.path)
	var left map[string]int
	testsystem.NoError(t, json.Unmarshal(contents, &left))
	if len(left) != 1 || left["other"] != 1 {
		t.Errorf("left %s", contents)
	}
}

func TestFileClearEmptiesADamagedFile(t *testing.T) {
	for _, contents := range []string{`{"copilot":{"accessToken":"made-up-older`, "null", `["a"]`} {
		file := newTestFile(t)
		writeTokenFile(t, file, contents)
		testsystem.NoError(t, file.clear())
		if left, _ := os.ReadFile(file.path); string(left) != "{}" {
			t.Errorf("%s: left %s", contents, left)
		}
	}
}

func TestFileClearReportsAFileItCannotChange(t *testing.T) {
	if os.Getuid() == 0 {
		t.Skip("root can change every file")
	}
	file := newTestFile(t)
	testsystem.NoError(t, file.save(older))
	testsystem.NoError(t, os.Chmod(file.path, 0o444))
	t.Cleanup(func() { os.Chmod(file.path, 0o600) })
	testsystem.ExpectError(t, file.clear(), file.path, "could not be changed")
	expectToken(t, file.load(), older)
}

func TestFileClearNeedsNoFile(t *testing.T) {
	file := newTestFile(t)
	testsystem.NoError(t, file.clear())
	if _, err := os.Stat(file.path); err == nil {
		t.Error("created a file")
	}
}
