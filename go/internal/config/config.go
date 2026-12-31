// Package config reads and writes ~/.modmux/config.json.
package config

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"

	"github.com/modmux/modmux/go/internal/files"
)

const DefaultPort = 11435

type Config struct {
	Port               int               `json:"port"`
	LogLevel           string            `json:"logLevel"`
	ModelMap           map[string]string `json:"modelMap"`
	Agents             []Agent           `json:"agents"`
	ModelMappingPolicy string            `json:"modelMappingPolicy"`
	LastStarted        *string           `json:"lastStarted"`
	Streaming          Streaming         `json:"streaming"`
	UsageMetrics       UsageMetrics      `json:"usageMetrics"`
	Updates            Updates           `json:"updates"`
	AutoRouting        AutoRouting       `json:"autoRouting"`

	// saved is the file as it was, so that Save keeps settings this version
	// does not know.
	saved map[string]any
}

type Agent struct {
	Name        string  `json:"agentName"`
	ConfigPath  string  `json:"configPath"`
	BackupPath  *string `json:"backupPath"`
	Endpoint    string  `json:"endpoint"`
	AppliedAt   string  `json:"appliedAt"`
	ValidatedAt *string `json:"validatedAt"`
}

type Streaming struct {
	HighWaterMark int `json:"highWaterMark"`
}

type UsageMetrics struct {
	Persist            bool    `json:"persist"`
	SnapshotIntervalMs int     `json:"snapshotIntervalMs"`
	FilePath           *string `json:"filePath"`
}

type Updates struct {
	CheckEnabled bool `json:"checkEnabled"`
}

type AutoRouting struct {
	Enabled           bool      `json:"enabled"`
	Endpoints         Endpoints `json:"endpoints"`
	FallbackMode      string    `json:"fallbackMode"`
	CatalogTTLMs      int       `json:"catalogTtlMs"`
	AllowStaleCatalog bool      `json:"allowStaleCatalog"`
	LogDecisions      bool      `json:"logDecisions"`
}

type Endpoints struct {
	Responses       bool `json:"responses"`
	ChatCompletions bool `json:"chatCompletions"`
	Messages        bool `json:"messages"`
}

func Default() *Config {
	return &Config{
		Port:               DefaultPort,
		LogLevel:           "info",
		ModelMap:           map[string]string{},
		Agents:             []Agent{},
		ModelMappingPolicy: "compatible",
		Streaming:          Streaming{HighWaterMark: 16384},
		UsageMetrics:       UsageMetrics{SnapshotIntervalMs: 60_000},
		Updates:            Updates{CheckEnabled: true},
		AutoRouting: AutoRouting{
			Endpoints:         Endpoints{Responses: true, ChatCompletions: true, Messages: true},
			FallbackMode:      "family_fallback",
			CatalogTTLMs:      60_000,
			AllowStaleCatalog: true,
			LogDecisions:      true,
		},
	}
}

func Path() string { return filepath.Join(Dir(), fileName) }

// Load returns the saved settings, changed by the MODMUX_ variables. Without a
// file it returns the defaults.
func Load() (*Config, error) {
	config := Default()
	contents, err := os.ReadFile(Path())
	if errors.Is(err, fs.ErrNotExist) {
		err = os.MkdirAll(Dir(), 0o777)
	} else if err == nil {
		err = config.parse(contents)
	}
	if err != nil {
		return nil, err
	}
	if err := applyVariables(config); err != nil {
		return nil, err
	}
	if err := config.validate(); err != nil {
		return nil, err
	}
	return config, nil
}

func (c *Config) parse(contents []byte) error {
	saved, err := decode(contents, c)
	if err != nil {
		return fmt.Errorf("Failed to parse %s: %w", Path(), err)
	}
	c.saved = saved
	// Versions in TypeScript cannot read a null here, which Go writes for nil.
	if c.Agents == nil {
		c.Agents = []Agent{}
	}
	if c.ModelMap == nil {
		c.ModelMap = map[string]string{}
	}
	return nil
}

// decode fills settings from a config file, and also returns the whole file.
// Settings that the file leaves out keep their value.
func decode(contents []byte, settings any) (map[string]any, error) {
	var saved map[string]any
	if err := json.Unmarshal(contents, &saved); err != nil {
		return nil, err
	}
	// Versions in TypeScript also accept a port in quotes.
	if text, isText := saved["port"].(string); isText {
		if port, err := LeadingInt(text); err == nil {
			saved["port"] = port
		}
	}
	// Go does not read 6e4 or 60000.0 into an int, but encoding writes 60000.
	normalized, err := json.Marshal(saved)
	if err != nil {
		return nil, err
	}
	return saved, json.Unmarshal(normalized, settings)
}

func (c *Config) Save() error {
	if err := c.validate(); err != nil {
		return err
	}
	known, err := json.Marshal(c)
	if err != nil {
		return err
	}
	var settings map[string]any
	if err := json.Unmarshal(known, &settings); err != nil {
		return err
	}
	addUnknown(settings, c.saved)
	contents, err := json.MarshalIndent(settings, "", "  ")
	if err != nil {
		return err
	}
	return files.Write(Path(), append(contents, '\n'), 0)
}

// addUnknown copies what only saved has. A model map has no unknown entries: one
// that is missing was removed.
func addUnknown(settings, saved map[string]any) {
	for name, value := range saved {
		current, isKnown := settings[name]
		if !isKnown {
			settings[name] = value
			continue
		}
		currentGroup, isGroup := current.(map[string]any)
		savedGroup, wasGroup := value.(map[string]any)
		if isGroup && wasGroup && name != "modelMap" {
			addUnknown(currentGroup, savedGroup)
		}
	}
}

func (c *Config) validate() error {
	if c.Port < 1024 || c.Port > 65535 {
		return fmt.Errorf("Invalid port: %d. Must be 1024–65535.", c.Port)
	}
	if !isOneOf(c.LogLevel, "debug", "info", "warn", "error") {
		return fmt.Errorf("Invalid logLevel: %s", c.LogLevel)
	}
	for alias, model := range c.ModelMap {
		if isBlank(alias) || isBlank(model) {
			return fmt.Errorf("modelMap entry has empty key or value: %q → %q", alias, model)
		}
	}
	if !isOneOf(c.ModelMappingPolicy, "compatible", "strict") {
		return fmt.Errorf("Invalid modelMappingPolicy: %s", c.ModelMappingPolicy)
	}
	for _, agent := range c.Agents {
		if isBlank(agent.Name) || isBlank(agent.ConfigPath) || isBlank(agent.Endpoint) {
			return fmt.Errorf("ConfigEntry missing required fields for agent %q", agent.Name)
		}
	}
	if size := c.Streaming.HighWaterMark; size < 1024 || size > 1<<20 {
		return fmt.Errorf("Invalid streaming.highWaterMark: %d. Must be 1024 bytes - 1MB.", size)
	}
	if ms := c.UsageMetrics.SnapshotIntervalMs; ms < 1000 || ms > 86_400_000 {
		return fmt.Errorf("Invalid usageMetrics.snapshotIntervalMs: %d. Must be 1000ms - 86400000ms.", ms)
	}
	if path := c.UsageMetrics.FilePath; path != nil && isBlank(*path) {
		return errors.New("Invalid usageMetrics.filePath: cannot be empty string")
	}
	if !isOneOf(c.AutoRouting.FallbackMode, fallbackModes...) {
		return fmt.Errorf("Invalid autoRouting.fallbackMode: %s", c.AutoRouting.FallbackMode)
	}
	if ms := c.AutoRouting.CatalogTTLMs; ms < 1_000 || ms > 600_000 {
		return fmt.Errorf("Invalid autoRouting.catalogTtlMs: %d. Must be 1000-600000ms.", ms)
	}
	return nil
}

func isBlank(text string) bool { return strings.TrimSpace(text) == "" }

// ServicePort is the port of the login service, which does not get the shell's
// variables.
func ServicePort() int {
	config := struct {
		Port int `json:"port"`
	}{DefaultPort}
	contents, err := os.ReadFile(filepath.Join(ServiceDir(), fileName))
	if err != nil {
		return DefaultPort
	}
	if _, err := decode(contents, &config); err != nil {
		return DefaultPort
	}
	return config.Port
}
