package copilot

import (
	"cmp"
	"context"
	"encoding/json"
	"net/http"
	"regexp"
	"slices"
	"strings"
)

// Model is a model that Copilot offers.
type Model struct {
	ID     string `json:"id"`
	Name   string `json:"name"`
	Vendor string `json:"vendor"`
	// SupportedEndpoints is nil if Copilot does not say, which means only
	// /chat/completions.
	SupportedEndpoints []string `json:"supported_endpoints"`
	PickerCategory     string   `json:"model_picker_category"`
}

// Answers reports whether the model answers at an endpoint, such as "/responses".
func (m Model) Answers(endpoint string) bool {
	if m.SupportedEndpoints == nil {
		return endpoint == "/chat/completions"
	}
	return slices.Contains(m.SupportedEndpoints, endpoint)
}

// Models asks Copilot for its models, in Copilot's order. It returns none if
// Copilot answers with an HTTP error. Like for a token, it ignores that ctx is
// cancelled.
func (c *Client) Models(ctx context.Context) ([]Model, error) {
	ctx = context.WithoutCancel(ctx)
	c.mu.Lock()
	generation := c.generation
	c.mu.Unlock()

	response, err := c.sendWithToken(ctx, func(token string) (*http.Response, error) {
		request, err := http.NewRequestWithContext(ctx, http.MethodGet, modelsURL, nil)
		if err != nil {
			return nil, err
		}
		setEditorHeaders(request.Header)
		request.Header.Set("Authorization", "Bearer "+token)
		return c.do(request)
	})
	if err != nil {
		return nil, err
	}
	defer response.Body.Close()
	if !isOK(response) {
		return nil, nil
	}

	var list struct {
		Data []Model `json:"data"`
	}
	if err := json.NewDecoder(response.Body).Decode(&list); err != nil {
		return nil, err
	}
	c.keepIfCurrent(generation, func() { c.modelIDs = idsOf(list.Data) })
	return list.Data, nil
}

func idsOf(models []Model) []string {
	ids := make([]string, len(models))
	for i, model := range models {
		ids[i] = model.ID
	}
	return ids
}

// availableModelIDs keeps its first result until Forget, also if that is an empty
// list after an HTTP error.
func (c *Client) availableModelIDs(ctx context.Context) ([]string, error) {
	c.mu.Lock()
	ids, generation := c.modelIDs, c.generation
	c.mu.Unlock()
	if ids != nil {
		return ids, nil
	}
	models, err := c.Models(ctx)
	if err != nil {
		return nil, err
	}
	ids = idsOf(models)
	c.keepIfCurrent(generation, func() { c.modelIDs = ids })
	return ids, nil
}

// defaultModel is used when Copilot's list of models is not known.
const defaultModel = "claude-sonnet-4-6"

// Family says which company's models a model belongs with. Modmux never replaces a
// model with one of another family.
type Family string

const (
	UnknownFamily Family = "unknown"
	ClaudeFamily  Family = "claude"
	OpenAIFamily  Family = "openai"
)

var oSeries = regexp.MustCompile(`^o[134]\b`)

// FamilyOf tells the family from the name of a model.
func FamilyOf(model string) Family {
	lower := strings.ToLower(model)
	switch {
	case strings.Contains(lower, "claude"):
		return ClaudeFamily
	case strings.Contains(lower, "codex"), strings.HasPrefix(lower, "gpt"), oSeries.MatchString(lower):
		return OpenAIFamily
	}
	return UnknownFamily
}

// fallbacks are the models to try after the requested one, best first.
var fallbacks = map[Family][]string{
	ClaudeFamily: {
		"claude-sonnet-4-6",
		"claude-sonnet-4-5",
		"claude-sonnet-4",
		"claude-opus-4-6",
		"claude-opus-4-5",
		"claude-haiku-4-5",
	},
	OpenAIFamily: {"gpt-41-copilot", "gpt-4.1", "gpt-4o", "gpt-4o-mini"},
}

// newerNames gives Copilot's name for models that Anthropic calls otherwise. What
// follows the pattern, such as a date, stays in the name.
var newerNames = []struct {
	pattern *regexp.Regexp
	name    string
}{
	{regexp.MustCompile(`^claude-(opus|sonnet|haiku)-4-6`), "claude-${1}-4-6"},
	{regexp.MustCompile(`^claude-(opus|sonnet|haiku)-4-5`), "claude-${1}-4-5"},
	{regexp.MustCompile(`^claude-(opus|sonnet)-4(-0)?$`), "claude-${1}-4"},
	{regexp.MustCompile(`^claude-3-7-sonnet`), "claude-sonnet-4-5"},
	{regexp.MustCompile(`^claude-3-5-haiku`), "claude-haiku-4-5"},
	{regexp.MustCompile(`^claude-3-5-sonnet`), "claude-sonnet-4-5"},
	{regexp.MustCompile(`^claude-3-opus`), "claude-opus-4-5"},
	{regexp.MustCompile(`^claude-3-(sonnet|haiku)`), "claude-sonnet-4-5"},
}

// modelCandidates returns the models to try for the requested one, best first.
// There is always at least one.
func modelCandidates(requested string, available []string) []string {
	var candidates []string
	add := func(ids ...string) {
		for _, id := range ids {
			if !slices.Contains(candidates, id) {
				candidates = append(candidates, id)
			}
		}
	}
	addIfAvailable := func(model string) {
		for _, spelling := range spellings(model) {
			if slices.Contains(available, spelling) {
				add(spelling)
				return
			}
		}
	}

	addIfAvailable(requested)
	for _, spelling := range spellings(requested) {
		for _, id := range available {
			if strings.HasPrefix(spelling, id) {
				add(id)
			}
		}
	}
	add(claudeTier(requested, available)...)
	for _, newer := range newerNames {
		if newer.pattern.MatchString(requested) {
			addIfAvailable(newer.pattern.ReplaceAllString(requested, newer.name))
		}
	}
	family := FamilyOf(requested)
	for _, fallback := range fallbacks[family] {
		addIfAvailable(fallback)
	}
	if len(candidates) > 0 {
		return candidates
	}

	addIfAvailable(defaultModel)
	if len(candidates) > 0 {
		return candidates
	}
	if len(available) == 0 {
		return []string{defaultModel}
	}
	sameFamily := slices.IndexFunc(available, func(id string) bool { return FamilyOf(id) == family })
	return []string{available[max(sameFamily, 0)]}
}

var (
	dashedVersion = regexp.MustCompile(`^(claude-(?:opus|sonnet|haiku)-\d)-(\d)(-|$)`)
	dottedVersion = regexp.MustCompile(`^(claude-(?:opus|sonnet|haiku)-\d)\.(\d)(-|$)`)
)

// spellings returns the name with its version written as given, 4.5 and 4-5.
func spellings(model string) []string {
	if FamilyOf(model) != ClaudeFamily {
		return []string{model}
	}
	return []string{
		model,
		dashedVersion.ReplaceAllString(model, "${1}.${2}${3}"),
		dottedVersion.ReplaceAllString(model, "${1}-${2}${3}"),
	}
}

// claudeTier returns the models for a name without a version, such as "opus",
// newest first.
func claudeTier(requested string, available []string) []string {
	tier := strings.TrimPrefix(strings.ToLower(requested), "claude-")
	if tier != "opus" && tier != "sonnet" && tier != "haiku" {
		return nil
	}
	newestOf := func(tier string) []string {
		var ids []string
		for _, id := range available {
			if strings.HasPrefix(id, "claude-") && strings.Contains(id, "-"+tier+"-") {
				ids = append(ids, id)
			}
		}
		slices.SortStableFunc(ids, func(a, b string) int { return compareVersions(b, a) })
		return ids
	}
	if tier == "opus" {
		return append(newestOf("opus"), newestOf("sonnet")...)
	}
	return newestOf(tier)
}

var digitsOrOther = regexp.MustCompile(`\d+|\D`)

// compareVersions compares names so that 4.10 comes after 4.9.
func compareVersions(a, b string) int {
	return slices.CompareFunc(
		digitsOrOther.FindAllString(strings.ToLower(a), -1),
		digitsOrOther.FindAllString(strings.ToLower(b), -1),
		func(a, b string) int {
			if isDigit(a[0]) && isDigit(b[0]) {
				a, b = strings.TrimLeft(a, "0"), strings.TrimLeft(b, "0")
				return cmp.Or(cmp.Compare(len(a), len(b)), cmp.Compare(a, b))
			}
			return cmp.Compare(a, b)
		},
	)
}

func isDigit(b byte) bool { return b >= '0' && b <= '9' }
