package config

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"github.com/modmux/modmux/go/internal/testsystem"
)

func writeConfig(t *testing.T, home, contents string) {
	t.Helper()
	dir := filepath.Join(home, ".modmux")
	testsystem.NoError(t, os.MkdirAll(dir, 0o777))
	testsystem.NoError(t, os.WriteFile(filepath.Join(dir, fileName), []byte(contents), 0o666))
}

func TestLoadWithoutFileReturnsDefaults(t *testing.T) {
	testsystem.TempHome(t)
	config, err := Load()
	testsystem.NoError(t, err)
	if config.Port != DefaultPort || !config.Updates.CheckEnabled {
		t.Errorf("got %+v", config)
	}
}

func TestSaveKeepsEverythingInTheFile(t *testing.T) {
	home := testsystem.TempHome(t)
	const saved = `{
		"port": 12000, "agents": [{"agentName":"codex","configPath":"/c","backupPath":null,"endpoint":"http://x","appliedAt":"a","validatedAt":null}],
		"modelMap": {"a<b": "c"}, "githubUsage": {"old": 1}, "usageMetrics": {"persist": true, "later": [1]}
	}`
	writeConfig(t, home, saved)
	config, err := Load()
	testsystem.NoError(t, err)
	testsystem.NoError(t, config.Save())

	contents, err := os.ReadFile(Path())
	testsystem.NoError(t, err)
	var before, after map[string]any
	testsystem.NoError(t, json.Unmarshal([]byte(saved), &before))
	testsystem.NoError(t, json.Unmarshal(contents, &after))
	expectContains(t, "", after, before)
}

// expectContains fails if a value of want is missing or different in got.
func expectContains(t *testing.T, path string, got, want map[string]any) {
	t.Helper()
	for name, value := range want {
		if group, isGroup := value.(map[string]any); isGroup {
			gotGroup, _ := got[name].(map[string]any)
			expectContains(t, path+name+".", gotGroup, group)
			continue
		}
		wanted, _ := json.Marshal(value)
		found, _ := json.Marshal(got[name])
		if string(wanted) != string(found) {
			t.Errorf("%s%s: got %s, want %s", path, name, found, wanted)
		}
	}
}

func TestSaveWritesEmptyListsThatTypeScriptCanRead(t *testing.T) {
	home := testsystem.TempHome(t)
	writeConfig(t, home, `{"agents": null, "modelMap": null}`)
	config, err := Load()
	testsystem.NoError(t, err)
	testsystem.NoError(t, config.Save())
	contents, _ := os.ReadFile(Path())
	var after struct{ Agents, ModelMap json.RawMessage }
	testsystem.NoError(t, json.Unmarshal(contents, &after))
	if string(after.Agents) != "[]" || string(after.ModelMap) != "{}" {
		t.Errorf("got agents %s and modelMap %s", after.Agents, after.ModelMap)
	}
}

func TestLoadAcceptsNumbersAsTypeScriptDoes(t *testing.T) {
	home := testsystem.TempHome(t)
	writeConfig(t, home, `{"port": "12000", "usageMetrics": {"snapshotIntervalMs": 6e4}, "streaming": {"highWaterMark": 2048.0}}`)
	config, err := Load()
	testsystem.NoError(t, err)
	if config.Port != 12000 || config.UsageMetrics.SnapshotIntervalMs != 60_000 || config.Streaming.HighWaterMark != 2048 {
		t.Errorf("got %+v", config)
	}
	if port := ServicePort(); port != 12000 {
		t.Errorf("got service port %d", port)
	}
}

func TestVariablesReplaceSettings(t *testing.T) {
	testsystem.TempHome(t)
	t.Setenv("MODMUX_PORT", "12345abc") // As parseInt accepts it
	t.Setenv("MODMUX_AUTO_ROUTING_ENABLED", "true")
	config, err := Load()
	testsystem.NoError(t, err)
	if config.Port != 12345 || !config.AutoRouting.Enabled {
		t.Errorf("got %+v", config)
	}
}

func TestLoadRejectsInvalidSettings(t *testing.T) {
	for _, test := range []struct{ contents, variable, value, message string }{
		{contents: `{"port": 80}`, message: "Invalid port: 80"},
		{contents: `{"logLevel": "loud"}`, message: "Invalid logLevel: loud"},
		{contents: `{"modelMap": {"a": " "}}`, message: "empty key or value"},
		{contents: `{`, message: "Failed to parse"},
		{variable: "MODMUX_PORT", value: "x", message: "Invalid MODMUX_PORT value: x"},
		{variable: "MODMUX_UPDATE_CHECK_ENABLED", value: "1", message: "Invalid MODMUX_UPDATE_CHECK_ENABLED"},
		{variable: "MODMUX_AUTO_ROUTING_FALLBACK_MODE", value: "x", message: "Invalid MODMUX_AUTO_ROUTING_FALLBACK_MODE"},
	} {
		t.Run(test.message, func(t *testing.T) {
			home := testsystem.TempHome(t)
			if test.contents != "" {
				writeConfig(t, home, test.contents)
			}
			if test.variable != "" {
				t.Setenv(test.variable, test.value)
			}
			_, err := Load()
			testsystem.ExpectError(t, err, test.message)
		})
	}
}

func TestServicePortIgnoresTheShell(t *testing.T) {
	home := testsystem.TempHome(t)
	writeConfig(t, home, `{"port": 12000}`)
	t.Setenv("MODMUX_PORT", "13000")
	t.Setenv("MODMUX_CONFIG_DIR", t.TempDir())
	if port := ServicePort(); port != 12000 {
		t.Errorf("got %d", port)
	}
}

func TestWindowsServiceDirPrefersTheProfile(t *testing.T) {
	profile, home := t.TempDir(), t.TempDir()
	expect := func(want string) {
		t.Helper()
		if got := windowsServiceDir(profile, home); got != want {
			t.Errorf("got %s, want %s", got, want)
		}
	}
	expect(profile)
	testsystem.NoError(t, os.WriteFile(filepath.Join(home, fileName), nil, 0o666))
	expect(home)
	testsystem.NoError(t, os.WriteFile(filepath.Join(profile, fileName), nil, 0o666))
	expect(profile)
}
