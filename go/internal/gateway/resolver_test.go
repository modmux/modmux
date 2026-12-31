package gateway

import (
	"slices"
	"testing"

	"github.com/modmux/modmux/go/internal/copilot"
)

func TestResolve(t *testing.T) {
	onlyResponses := copilot.Model{ID: "gpt-5.4", SupportedEndpoints: []string{"/responses"}}
	powerful := copilot.Model{ID: "gpt-4.1", PickerCategory: "powerful"}
	for name, test := range map[string]struct {
		models    []copilot.Model
		endpoint  endpoint
		aliases   map[string]string
		requested string
		want      []string
	}{
		"a model that Copilot has comes before others of its family": {
			models: offers("gpt-4o", "claude-opus-4-6", "gpt-4o-mini"), endpoint: chatEndpoint,
			requested: "gpt-4o-mini", want: []string{"gpt-4o-mini", "gpt-4o"},
		},
		"an alias of the user wins and has no alternatives": {
			models: offers("gpt-4o"), endpoint: chatEndpoint, aliases: map[string]string{"gpt-4o": "mine"},
			requested: "gpt-4o", want: []string{"mine"},
		},
		"dots can be dashes": {
			models: offers("claude-sonnet-4-5"), endpoint: chatEndpoint,
			requested: "claude-sonnet-4.5", want: []string{"claude-sonnet-4-5"},
		},
		"a built-in alias": {
			models: offers("gpt-4o", "gpt-41-copilot"), endpoint: chatEndpoint,
			requested: "gpt-5.1", want: []string{"gpt-41-copilot", "gpt-4o"},
		},
		"the more capable model is the better alternative": {
			models: append(offers("gpt-5.2"), powerful), endpoint: chatEndpoint,
			requested: "gpt-9", want: []string{"gpt-4.1", "gpt-5.2"},
		},
		"Codex models come first for Codex names": {
			models: offers("gpt-5.4", "gpt-5.2-codex", "gpt-5.3-codex"), endpoint: responsesEndpoint,
			requested: "gpt-9-codex", want: []string{"gpt-5.3-codex", "gpt-5.2-codex", "gpt-5.4"},
		},
		"Codex models come last for other names": {
			models: offers("gpt-5.2", "gpt-5.3-codex"), endpoint: responsesEndpoint,
			requested: "gpt-5.9", want: []string{"gpt-5.2", "gpt-5.3-codex"},
		},
		"a model for another address does not count": {
			models: []copilot.Model{onlyResponses, {ID: "gpt-4o"}}, endpoint: chatEndpoint,
			requested: "gpt-5.4", want: []string{"gpt-4o"},
		},
		"without a list, well-known models of the family are tried": {
			endpoint: responsesEndpoint, requested: "gpt-9", want: []string{"gpt-5.4", "gpt-5.2", "gpt-4.1", "gpt-4o"},
		},
		"an unknown name goes to Copilot unchanged": {
			models: offers("gpt-4o"), endpoint: chatEndpoint, requested: "mistral", want: []string{"mistral"},
		},
	} {
		t.Run(name, func(t *testing.T) {
			r := resolver{models: test.models, endpoint: test.endpoint, aliases: test.aliases}
			got, _, err := r.resolve(test.requested)
			if err != nil || !slices.Equal(got, test.want) {
				t.Errorf("resolve(%q) = %v, %v; want %v", test.requested, got, err, test.want)
			}
		})
	}
}

func TestStrictPolicyRefusesOtherNames(t *testing.T) {
	r := resolver{models: offers("gpt-4o"), endpoint: chatEndpoint, isStrict: true, aliases: map[string]string{"mine": "gpt-4o"}}
	if models, _, err := r.resolve("gpt-4o"); err != nil || !slices.Equal(models, []string{"gpt-4o"}) {
		t.Errorf("resolve = %v, %v", models, err)
	}
	for _, name := range []string{"gpt-4o-2024", "mine"} {
		if _, _, err := r.resolve(name); err == nil {
			t.Errorf("%s was not refused", name)
		}
	}
}
