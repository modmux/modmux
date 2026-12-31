package gateway

import (
	"cmp"
	"fmt"
	"slices"
	"strings"

	"github.com/modmux/modmux/go/internal/copilot"
)

// builtInAliases are older and general names for models. An alias is used only if
// Copilot has its model.
var builtInAliases = map[string]string{
	"claude-haiku-4-5-20251001": "claude-haiku-4-5",
	"claude-3-5-sonnet":         "claude-3.5-sonnet",
	"gpt-5.1-codex":             "gpt-41-copilot",
	"gpt-5.1-codex-mini":        "gpt-4o-mini",
	"gpt-5.1-codex-max":         "gpt-41-copilot",
	"gpt-5.1":                   "gpt-41-copilot",
	"codex-mini-latest":         "gpt-4o-mini",
	"default":                   "gpt-41-copilot",
}

// emergencyModels are for when Copilot's list has no model that fits.
var emergencyModels = map[endpoint][]string{
	chatEndpoint:      {"gpt-41-copilot", "gpt-4.1", "gpt-4o", "gpt-4o-mini"},
	responsesEndpoint: {"gpt-5.4", "gpt-5.2", "gpt-4.1", "gpt-4o"},
}

// resolver finds Copilot's models for a name that a client asks for.
type resolver struct {
	models   []copilot.Model // is empty if Copilot's list is not known
	endpoint endpoint
	aliases  map[string]string // from the user
	isStrict bool              // refuses names that need another model
}

// resolve returns the models to try, best first, and for the log how it found them.
// There is always at least one.
func (r resolver) resolve(requested string) (models []string, strategy string, err error) {
	if r.isStrict {
		if !r.has(requested) {
			return nil, "strict-reject", fmt.Errorf(`Model "%s" is not endpoint-compatible without remapping`, requested)
		}
		return []string{requested}, "exact", nil
	}
	if model, isAlias := r.aliases[requested]; isAlias {
		return []string{model}, "alias-or-normalized", nil
	}
	similar := r.similarTo(requested)
	if r.has(requested) {
		return withoutRepeats(requested, similar), "exact", nil
	}
	for _, name := range []string{strings.ReplaceAll(requested, ".", "-"), builtInAliases[requested]} {
		if r.has(name) {
			return withoutRepeats(name, similar), "alias-or-normalized", nil
		}
	}
	if len(similar) == 0 {
		similar = r.emergencyModelsFor(requested)
	}
	if len(similar) > 0 {
		return similar, "family-fallback", nil
	}
	return []string{requested}, "passthrough", nil
}

func (r resolver) has(name string) bool {
	return slices.ContainsFunc(r.models, func(m copilot.Model) bool {
		return m.ID == name && r.endpoint.isAnsweredBy(m)
	})
}

// similarTo returns the models of the same family, best first.
func (r resolver) similarTo(requested string) []string {
	family := copilot.FamilyOf(requested)
	if family == copilot.UnknownFamily {
		return nil
	}
	var similar []copilot.Model
	for _, model := range r.models {
		if r.endpoint.isAnsweredBy(model) && copilot.FamilyOf(model.ID) == family {
			similar = append(similar, model)
		}
	}
	line := lineOf(requested)
	slices.SortStableFunc(similar, func(a, b copilot.Model) int {
		return cmp.Or(
			cmp.Compare(capability(b), capability(a)),
			compareBool(line.has(b.ID), line.has(a.ID)),
			// Codex models come first for Codex names, and last for others.
			compareBool(isCodex(b.ID) == isCodex(requested), isCodex(a.ID) == isCodex(requested)),
			compareNames(b.ID, a.ID),
		)
	})
	var ids []string
	for _, model := range similar {
		if !slices.Contains(ids, model.ID) {
			ids = append(ids, model.ID)
		}
	}
	return ids
}

func (r resolver) emergencyModelsFor(requested string) []string {
	family := copilot.FamilyOf(requested)
	var models []string
	for _, id := range emergencyModels[r.endpoint] {
		isOffered := len(r.models) == 0 || slices.ContainsFunc(r.models, func(m copilot.Model) bool {
			return m.ID == id && (chatEndpoint.isAnsweredBy(m) || responsesEndpoint.isAnsweredBy(m))
		})
		if copilot.FamilyOf(id) == family && isOffered {
			models = append(models, id)
		}
	}
	return models
}

func capability(model copilot.Model) int {
	return 1 + slices.Index([]string{"lightweight", "versatile", "powerful"}, model.PickerCategory)
}

func isCodex(model string) bool { return strings.Contains(strings.ToLower(model), "codex") }

// modelLine is the part of a family that a name belongs to, as the texts that such
// names contain.
type modelLine []string

// modelLines are in order: the first that matches counts.
var modelLines = []modelLine{
	{"sonnet"}, {"opus"}, {"haiku"}, {"codex"}, {"gpt-4o"}, {"gpt-4.1", "gpt-41"}, {"gpt-5"},
}

func (l modelLine) has(model string) bool { return containsAny(strings.ToLower(model), l...) }

func lineOf(model string) modelLine {
	for _, line := range modelLines {
		if line.has(model) {
			return line
		}
	}
	return nil
}

func compareBool(a, b bool) int {
	switch {
	case a == b:
		return 0
	case a:
		return 1
	}
	return -1
}

// compareNames has the same order as localeCompare in TypeScript for names of
// letters, digits, dots and dashes.
func compareNames(a, b string) int { return strings.Compare(strings.ToLower(a), strings.ToLower(b)) }

func withoutRepeats(first string, others []string) []string {
	models := []string{first}
	for _, other := range others {
		if other != first {
			models = append(models, other)
		}
	}
	return models
}
