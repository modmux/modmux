package config

import (
	"fmt"
	"os"
	"slices"
	"strconv"
	"strings"
)

var fallbackModes = []string{"strict_error", "family_fallback"}

// applyVariables replaces settings with those in MODMUX_ variables.
func applyVariables(c *Config) error {
	routing := &c.AutoRouting
	for name, set := range map[string]func(string) error{
		"MODMUX_PORT":                                 intInto(&c.Port),
		"MODMUX_LOG_LEVEL":                            textInto(&c.LogLevel),
		"MODMUX_MODEL_MAPPING_POLICY":                 textInto(&c.ModelMappingPolicy),
		"MODMUX_UPDATE_CHECK_ENABLED":                 boolInto(&c.Updates.CheckEnabled),
		"MODMUX_AUTO_ROUTING_ENABLED":                 boolInto(&routing.Enabled),
		"MODMUX_AUTO_ROUTING_FALLBACK_MODE":           textInto(&routing.FallbackMode, fallbackModes...),
		"MODMUX_AUTO_ROUTING_CATALOG_TTL_MS":          intInto(&routing.CatalogTTLMs),
		"MODMUX_AUTO_ROUTING_ALLOW_STALE_CATALOG":     boolInto(&routing.AllowStaleCatalog),
		"MODMUX_AUTO_ROUTING_LOG_DECISIONS":           boolInto(&routing.LogDecisions),
		"MODMUX_AUTO_ROUTING_ENABLE_RESPONSES":        boolInto(&routing.Endpoints.Responses),
		"MODMUX_AUTO_ROUTING_ENABLE_CHAT_COMPLETIONS": boolInto(&routing.Endpoints.ChatCompletions),
		"MODMUX_AUTO_ROUTING_ENABLE_MESSAGES":         boolInto(&routing.Endpoints.Messages),
	} {
		value, isSet := os.LookupEnv(name)
		if !isSet {
			continue
		}
		if err := set(value); err != nil {
			return fmt.Errorf("Invalid %s value: %s", name, value)
		}
	}
	return nil
}

func intInto(setting *int) func(string) error {
	return func(value string) (err error) {
		*setting, err = LeadingInt(value)
		return err
	}
}

func textInto(setting *string, allowed ...string) func(string) error {
	return func(value string) error {
		if len(allowed) > 0 && !isOneOf(value, allowed...) {
			return strconv.ErrSyntax
		}
		*setting = value
		return nil
	}
}

func boolInto(setting *bool) func(string) error {
	return func(value string) error {
		if !isOneOf(value, "true", "false") {
			return strconv.ErrSyntax
		}
		*setting = value == "true"
		return nil
	}
}

func isOneOf(value string, allowed ...string) bool { return slices.Contains(allowed, value) }

// LeadingInt reads the number at the start of text and ignores what follows, as
// parseInt does in TypeScript. Earlier versions accept such values.
func LeadingInt(text string) (int, error) {
	text = strings.TrimSpace(text)
	end := 0
	for end < len(text) && (text[end] >= '0' && text[end] <= '9' || end == 0 && strings.ContainsRune("+-", rune(text[0]))) {
		end++
	}
	return strconv.Atoi(text[:end])
}
