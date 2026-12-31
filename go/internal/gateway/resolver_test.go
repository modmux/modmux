package gateway

import (
	"slices"
	"testing"

	"github.com/modmux/modmux/go/internal/copilot"
)

func TestResolve(t *testing.T) {
	onlyResponses := copilot.Model{ID: "gpt-5.4", SupportedEndpoints: []string{"/responses"}}
	for name, test := range map[string]struct {
		models    []copilot.Model
		endpoint  endpoint
		aliases   map[string]string
		requested string
		want      []string
	}{
		"a model that Copilot has comes before similar ones": {
			models: offers("gpt-4o", "claude-opus-4-6", "gpt-4o-mini"), endpoint: chatEndpoint,
			requested: "gpt-4o-mini", want: []string{"gpt-4o-mini", "gpt-4o"},
		},
		"an alias of the user wins and has no alternatives": {
			models: offers("gpt-4o"), endpoint: chatEndpoint, aliases: map[string]string{"gpt-4o": "mine"},
			requested: "gpt-4o", want: []string{"mine"},
		},
		"another spelling of the name": {
			models: offers("claude-sonnet-4.6", "claude-sonnet-4.5"), endpoint: responsesEndpoint,
			requested: "claude-sonnet-4-5-20250929", want: []string{"claude-sonnet-4.5", "claude-sonnet-4.6"},
		},
		"a similar model": {
			models: offers("gpt-5.4", "gpt-5.2"), endpoint: responsesEndpoint,
			requested: "gpt-9", want: []string{"gpt-5.4", "gpt-5.2"},
		},
		"the default is an OpenAI model": {
			models: offers("claude-sonnet-4.5", "gpt-5.2"), endpoint: responsesEndpoint,
			requested: "default", want: []string{"gpt-5.2"},
		},
		"a model for another address does not count": {
			models: []copilot.Model{onlyResponses, {ID: "gpt-4o"}}, endpoint: responsesEndpoint,
			requested: "gpt-4o", want: []string{"gpt-5.4"},
		},
		"without a list, the name stays the same": {
			endpoint: responsesEndpoint, requested: "gpt-9", want: []string{"gpt-9"},
		},
		"without a list, a Claude name gets Copilot's spelling": {
			endpoint: chatEndpoint, requested: "claude-sonnet-4-5-20250929", want: []string{"claude-sonnet-4.5"},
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
	for _, name := range []string{"gpt-4o-2024-11-20", "mine"} {
		if _, _, err := r.resolve(name); err == nil {
			t.Errorf("%s was not refused", name)
		}
	}
	// Without a list, only Copilot can tell.
	r.models = nil
	if models, _, err := r.resolve("gpt-4o"); err != nil || !slices.Equal(models, []string{"gpt-4o"}) {
		t.Errorf("without a list, resolve = %v, %v", models, err)
	}
}
