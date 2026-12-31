package copilot

import (
	"slices"
	"testing"
)

// listed returns models that answer at both addresses.
func listed(category string, ids ...string) []Model {
	var models []Model
	for _, id := range ids {
		models = append(models, Model{ID: id, PickerCategory: category, SupportedEndpoints: []string{"/chat/completions", "/responses"}})
	}
	return models
}

// likeGitHubsDocs is a list like the one in GitHub's docs.
var likeGitHubsDocs = slices.Concat(
	listed("powerful", "gpt-5.3-codex", "gpt-5.6-sol", "gpt-6.2-sol", "gpt-6.1-sol", "gpt-6.3-astra",
		"claude-opus-5.5", "claude-opus-5.6", "claude-fable-5.2"),
	listed("versatile", "gpt-6.1-terra", "claude-haiku-4.5", "claude-sonnet-4.6", "claude-sonnet-5.6", "claude-sonnet-5"),
	listed("lightweight", "gpt-5.4-nano", "gpt-6-luna", "claude-haiku-5.5"),
)

func modelsToTry(requested string, offered []Model, options ChatOptions) []string {
	return chooseModels(requested, ListedID(requested, offered), offered, options)
}

func TestAMissingModelGetsASimilarOne(t *testing.T) {
	for requested, want := range map[string]string{
		"claude-sonnet-4-5":          "claude-sonnet-5.6",
		"claude-3-5-sonnet-20241022": "claude-sonnet-5.6",
		"claude-3-5-haiku-20241022":  "claude-haiku-5.5",
		"claude-haiku-4-1":           "claude-haiku-5.5",
		"claude-3-opus-20240229":     "claude-opus-5.6",
		"claude-fable-5":             "claude-fable-5.2",
		"sonnet":                     "claude-sonnet-5.6",
		"haiku":                      "claude-haiku-5.5",
		"claude-2.1":                 "claude-sonnet-5.6",
		"anthropic/claude-haiku-4.1": "claude-haiku-5.5",
		"us.anthropic.claude-opus-4-1-20250805-v1:0": "claude-opus-5.6",
		"gpt-6.4-sol":       "gpt-6.2-sol",
		"gpt-6.2-astra":     "gpt-6.3-astra",
		"gpt-4o-mini":       "gpt-6-luna",
		"gpt-7-luna":        "gpt-6-luna",
		"codex-mini-latest": "gpt-6-luna",
		"gpt-4o":            "gpt-6.1-terra",
		"gpt-5.1":           "gpt-6.1-terra",
		"gpt-5.1-codex":     "gpt-6.1-terra",
		"gpt-5.1-codex-max": "gpt-6.1-terra",
		"o3":                "gpt-6.1-terra",
	} {
		if got := modelsToTry(requested, likeGitHubsDocs, ChatOptions{}); got[0] != want {
			t.Errorf("%s: got %v, want %s", requested, got, want)
		}
	}
}

func TestAModelThatIsThereIsNeverReplaced(t *testing.T) {
	for _, model := range likeGitHubsDocs {
		if got := modelsToTry(model.ID, likeGitHubsDocs, ChatOptions{}); got[0] != model.ID {
			t.Errorf("%s: got %v", model.ID, got)
		}
	}
}

func TestChooseModels(t *testing.T) {
	forOpenAI := ChatOptions{PassUnknownNames: true}
	with := func(models ...Model) []Model { return append(slices.Clone(likeGitHubsDocs), models...) }
	for _, test := range []struct {
		name, requested string
		offered         []Model
		options         ChatOptions
		want            []string
	}{
		{"refused, then the same kind and a Sonnet", "claude-haiku-4.5", likeGitHubsDocs, ChatOptions{},
			[]string{"claude-haiku-4.5", "claude-haiku-5.5", "claude-sonnet-5.6"}},
		{"refused Opus", "claude-opus-5.6", likeGitHubsDocs, ChatOptions{},
			[]string{"claude-opus-5.6", "claude-opus-5.5", "claude-sonnet-5.6"}},
		{"refused OpenAI model with a kind", "gpt-6.2-sol", likeGitHubsDocs, ChatOptions{},
			[]string{"gpt-6.2-sol", "gpt-6.1-sol", "gpt-5.6-sol", "gpt-6.1-terra"}},
		{"refused small one", "gpt-6-luna", likeGitHubsDocs, ChatOptions{},
			[]string{"gpt-6-luna", "gpt-5.4-nano", "gpt-6.1-terra"}},
		{"refused one without a kind", "gpt-5.3-codex", likeGitHubsDocs, ChatOptions{},
			[]string{"gpt-5.3-codex", "gpt-6.1-terra", "gpt-6-luna"}},
		{"refused, then all versatile ones", "gpt-5.4",
			append(listed("versatile", "gpt-5.2", "gpt-5.4", "gpt-6.1-terra"), listed("lightweight", "gpt-6-luna")...), ChatOptions{},
			[]string{"gpt-5.4", "gpt-6.1-terra", "gpt-5.2", "gpt-6-luna"}},
		{"5.10 is newer than 5.6", "sonnet", listed("", "claude-sonnet-5.6", "claude-sonnet-5.10"), ChatOptions{},
			[]string{"claude-sonnet-5.10", "claude-sonnet-5.6"}},
		{"a preview comes last", "sonnet", append([]Model{{ID: "claude-sonnet-6", Preview: true}}, listed("", "claude-sonnet-5.6")...), ChatOptions{},
			[]string{"claude-sonnet-5.6", "claude-sonnet-6"}},
		{"a preview keeps its kind", "claude-haiku-4-5", listed("", "claude-haiku-6-preview", "claude-sonnet-5.6"), ChatOptions{},
			[]string{"claude-haiku-6-preview", "claude-sonnet-5.6"}},
		{"hidden models and variants come last", "claude-opus-4-1",
			append([]Model{{ID: "claude-opus-5.7", PickerEnabled: new(false)}}, listed("", "claude-opus-5.6-fast", "claude-opus-5.6", "claude-opus-5.5")...), ChatOptions{},
			[]string{"claude-opus-5.6", "claude-opus-5.5", "claude-opus-5.6-fast", "claude-opus-5.7"}},
		{"no more expensive kind", "claude-haiku-5.5", listed("", "claude-haiku-5.5", "claude-opus-5.6"), ChatOptions{},
			[]string{"claude-haiku-5.5"}},
		{"unless nothing else is there", "claude-haiku-5.5", listed("", "claude-opus-5.6"), ChatOptions{},
			[]string{"claude-opus-5.6"}},
		{"small rather than powerful", "gpt-4o", append(listed("powerful", "gpt-6.2-sol"), listed("lightweight", "gpt-6-luna")...), ChatOptions{},
			[]string{"gpt-6-luna"}},
		{"words about the release are not a kind", "gpt-4-turbo", with(Model{ID: "gpt-3.5-turbo"}, Model{ID: "gpt-4-o-preview"}), ChatOptions{},
			[]string{"gpt-6.1-terra", "gpt-6-luna"}},
		{"small before one without a category", "gpt-4o", append(listed("", "gpt-3.5-turbo"), listed("lightweight", "gpt-5-mini")...), ChatOptions{},
			[]string{"gpt-5-mini", "gpt-3.5-turbo"}},
		{"a fast form comes last", "gpt-4o", listed("", "gpt-5.5-fast", "gpt-5.5"), ChatOptions{},
			[]string{"gpt-5.5", "gpt-5.5-fast"}},
		{"sizes and dates are not versions", "gpt-6", listed("", "gpt-41-copilot", "gpt-oss-120b", "gpt-5-2025-08-07", "gpt-5.2"), ChatOptions{},
			[]string{"gpt-5.2", "gpt-5-2025-08-07", "gpt-41-copilot", "gpt-oss-120b"}},
		{"default", "default", likeGitHubsDocs, ChatOptions{}, []string{"claude-sonnet-5.6", "claude-sonnet-5", "claude-sonnet-4.6", "claude-haiku-5.5"}},
		{"default for OpenAI", "default", likeGitHubsDocs, forOpenAI, []string{"gpt-6.1-terra", "gpt-6-luna"}},
		{"default without the usual family", "default", listed("", "claude-sonnet-5.6"), forOpenAI, []string{"claude-sonnet-5.6"}},
		{"unknown name for OpenAI", "gemini-9", likeGitHubsDocs, forOpenAI, []string{"gemini-9"}},
		{"unknown name, unknown models", "llama", listed("", "gemini", "mistral"), ChatOptions{}, []string{"gemini"}},
	} {
		t.Run(test.name, func(t *testing.T) {
			if got := modelsToTry(test.requested, test.offered, test.options); !slices.Equal(got, test.want) {
				t.Errorf("got %v, want %v", got, test.want)
			}
		})
	}
}

func TestListedID(t *testing.T) {
	for _, test := range []struct{ requested, listed string }{
		{"claude-sonnet-4-6", "claude-sonnet-4.6"},
		{"claude-sonnet-4-5-20250929", "claude-sonnet-4.5"},
		{"claude-3-5-sonnet-20241022", "claude-3.5-sonnet"},
		{"claude-3.5-sonnet", "claude-3-5-sonnet"},
		{"claude-haiku-4.5", "claude-haiku-4-5"},
		{"claude-haiku-4-5-20251001", "claude-haiku-4-5"},
		{"claude-haiku-4-5-latest", "claude-haiku-4.5"},
		{"claude-opus-4-10", "claude-opus-4.10"},
		{"gpt-4o-2024-11-20", "gpt-4o"},
		{"gpt-5.1", "gpt-5-1"},
	} {
		if got := ListedID(test.requested, listed("", "other", test.listed)); got != test.listed {
			t.Errorf("%s: got %q, want %s", test.requested, got, test.listed)
		}
	}
	if got := ListedID("claude-sonnet-4-5", listed("", "claude-sonnet-4", "claude-sonnet-4.6")); got != "" {
		t.Errorf("found another model: %s", got)
	}
}

func TestInCopilotSpelling(t *testing.T) {
	for requested, want := range map[string]string{
		"claude-sonnet-4-5-20250929": "claude-sonnet-4.5",
		"claude-opus-4-6":            "claude-opus-4.6",
		"claude-sonnet-4.5":          "claude-sonnet-4.5",
		"claude-sonnet-4-20250514":   "claude-sonnet-4",
		"claude-sonnet-4-0":          "claude-sonnet-4",
		"claude-sonnet-4.5-20250929": "claude-sonnet-4.5",
		"claude-opus-4-6-fast":       "claude-opus-4.6-fast",
		"claude-3-5-haiku-20241022":  "claude-3-5-haiku-20241022",
		"sonnet":                     "sonnet",
		"gpt-4o-2024-11-20":          "gpt-4o-2024-11-20",
	} {
		if got := InCopilotSpelling(requested); got != want {
			t.Errorf("%s: got %s, want %s", requested, got, want)
		}
	}
}
