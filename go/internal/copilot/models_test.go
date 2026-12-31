package copilot

import (
	"net/http"
	"slices"
	"testing"
)

func TestModelCandidates(t *testing.T) {
	for _, test := range []struct {
		name, requested string
		available, want []string
	}{
		{"dashed name, dotted list", "claude-sonnet-4-6",
			[]string{"claude-sonnet-4.6", "claude-sonnet-4.5"},
			[]string{"claude-sonnet-4.6", "claude-sonnet-4.5"}},
		{"Anthropic's older name", "claude-3-5-haiku",
			[]string{"claude-haiku-4.5", "claude-sonnet-4.5"},
			[]string{"claude-haiku-4.5", "claude-sonnet-4.5"}},
		{"newest opus, then sonnet", "opus",
			[]string{"claude-opus-4.7", "claude-opus-4.8", "claude-sonnet-4.6"},
			[]string{"claude-opus-4.8", "claude-opus-4.7", "claude-sonnet-4.6"}},
		{"opus without any", "opus",
			[]string{"claude-sonnet-4.5", "claude-sonnet-4.6", "claude-haiku-4.5"},
			[]string{"claude-sonnet-4.6", "claude-sonnet-4.5"}},
		{"numbers in order", "sonnet",
			[]string{"claude-sonnet-4.9", "claude-sonnet-4.10"},
			[]string{"claude-sonnet-4.10", "claude-sonnet-4.9"}},
		{"name with a date", "claude-sonnet-4-5-20250929",
			[]string{"claude-opus-4-6", "claude-sonnet-4-5"},
			[]string{"claude-sonnet-4-5", "claude-opus-4-6"}},
		{"never another maker", "gpt-4.1",
			[]string{"claude-sonnet-4-6", "gpt-4.1"},
			[]string{"gpt-4.1"}},
		{"unknown name", "llama", []string{"gpt-4o", "gemini"}, []string{"gemini"}},
		{"no list", "claude-3-opus", nil, []string{"claude-sonnet-4-6"}},
	} {
		t.Run(test.name, func(t *testing.T) {
			if got := modelCandidates(test.requested, test.available); !slices.Equal(got, test.want) {
				t.Errorf("got %v, want %v", got, test.want)
			}
		})
	}
}

func TestModels(t *testing.T) {
	fake := &fakeCopilot{list: func(w http.ResponseWriter, _ *http.Request) {
		sendJSON(w, map[string]any{"data": []any{
			map[string]any{"id": "b", "vendor": "Azure", "supported_endpoints": []string{"/responses"}},
			map[string]any{"id": "a"},
		}})
	}}
	models, err := newTestClient(t, fake).Models(t.Context())
	if err != nil || !slices.Equal(idsOf(models), []string{"b", "a"}) {
		t.Fatalf("got %v, %v", models, err)
	}
	if !slices.Equal(models[0].SupportedEndpoints, []string{"/responses"}) || models[1].SupportedEndpoints != nil {
		t.Errorf("got %v", models)
	}
	if got := fake.sentTo(modelsURL)[0].header.Get("Authorization"); got != "Bearer tid=made-up" {
		t.Errorf("got %q", got)
	}
}

// As in 0.9.0, one failed request for the list lasts until Forget or restart.
func TestFailedModelListIsKept(t *testing.T) {
	fake := &fakeCopilot{
		list:   refuseWith(http.StatusInternalServerError, ""),
		answer: func(w http.ResponseWriter, _ *http.Request) { sendText(w, "ok") },
	}
	client := newTestClient(t, fake)
	ask := func() {
		if _, err := client.Chat(t.Context(), Request{Model: "gpt-4o"}); err != nil {
			t.Fatal(err)
		}
	}
	ask()
	fake.list = nil
	fake.models = []string{"gpt-4o"}
	ask()
	client.Forget()
	ask()
	if got := fake.modelsAsked(); !slices.Equal(got, []string{defaultModel, defaultModel, "gpt-4o"}) {
		t.Errorf("got %v", got)
	}
}
