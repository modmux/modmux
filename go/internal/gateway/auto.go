package gateway

import (
	"cmp"
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"unicode/utf16"

	"github.com/modmux/modmux/go/internal/config"
	"github.com/modmux/modmux/go/internal/copilot"
	"github.com/modmux/modmux/go/internal/logfile"
)

// autoModel is the name that asks modmux to choose a model.
const autoModel = "auto"

// tier is a size of model.
type tier int

const (
	small tier = iota
	medium
	large
)

func (t tier) String() string { return [...]string{"haiku", "sonnet", "opus"}[t] }

// preferences are the tiers to look for, best first.
func (t tier) preferences(settings config.AutoRouting) []tier {
	if settings.FallbackMode == "strict_error" {
		return []tier{t}
	}
	return [...][]tier{
		small:  {small, medium, large},
		medium: {medium, large, small},
		large:  {large, medium, small},
	}[t]
}

// chooseModel chooses a model that fits how demanding the request looks. An error
// is meant for the user.
func (g *Gateway) chooseModel(c *call, at endpoint, settings config.AutoRouting) (string, error) {
	if !settings.Enabled {
		return "", fmt.Errorf(`"auto" model selection is not enabled. Choose another model ('modmux models' lists them), or set autoRouting.enabled to true in %s.`, config.Path())
	}
	isAllowed := map[endpoint]bool{
		messagesEndpoint:  settings.Endpoints.Messages,
		chatEndpoint:      settings.Endpoints.ChatCompletions,
		responsesEndpoint: settings.Endpoints.Responses,
	}
	if !isAllowed[at] {
		return "", fmt.Errorf(`"auto" model selection is disabled for endpoint %s.`, at)
	}

	family := copilot.ClaudeFamily
	if at == responsesEndpoint {
		family = copilot.OpenAIFamily
	}
	effort := effortOf(c.body, at)
	model := bestOfTier(g.modelsForRouting(c.ctx, settings), at, family, effort.tier().preferences(settings))
	if model == "" {
		return "", fmt.Errorf("No compatible live %s models available for endpoint %s.", family, at)
	}
	if settings.LogDecisions {
		logfile.WriteDetails(logfile.Debug, "Auto model resolved", map[string]any{
			"endpoint": at, "resolvedModel": model, "tier": effort.tier().String(), "signals": effort,
		})
	}
	return model, nil
}

// bestOfTier returns "" if there is no model of the family. A tier that is not in
// preferences comes last.
// isForAuto leaves out models that need a translation to the Responses API.
func isForAuto(model copilot.Model, at endpoint) bool {
	return at.isAnsweredBy(model) && (at == responsesEndpoint || model.Answers("/chat/completions"))
}

func bestOfTier(models []copilot.Model, at endpoint, family copilot.Family, preferences []tier) string {
	var fitting []string
	for _, model := range models {
		if isForAuto(model, at) && copilot.FamilyOf(model.ID) == family {
			fitting = append(fitting, model.ID)
		}
	}
	if len(fitting) == 0 {
		return ""
	}
	rank := func(model string) int {
		if index := slices.Index(preferences, tierOf(model)); index >= 0 {
			return index
		}
		return len(preferences)
	}
	return slices.MinFunc(fitting, func(a, b string) int {
		return cmp.Or(cmp.Compare(rank(a), rank(b)), compareNames(b, a))
	})
}

// compareNames has the same order as localeCompare in TypeScript for names of
// letters, digits, dots and dashes.
func compareNames(a, b string) int { return strings.Compare(strings.ToLower(a), strings.ToLower(b)) }

func tierOf(model string) tier {
	id := strings.ToLower(model)
	if copilot.FamilyOf(model) == copilot.ClaudeFamily {
		switch {
		case strings.Contains(id, "haiku"):
			return small
		case strings.Contains(id, "opus"):
			return large
		}
		return medium
	}
	switch {
	case strings.Contains(id, "mini"):
		return small
	case containsAny(id, "gpt-5", "gpt-4.1", "gpt-41"), strings.HasPrefix(id, "o1"), strings.HasPrefix(id, "o3"):
		return large
	}
	return medium
}

// effort is what a request shows about how demanding it is.
type effort struct {
	Characters int  `json:"characters"`
	Messages   int  `json:"messages"`
	Tools      int  `json:"tools"`
	IsDesign   bool `json:"isDesign"`
	IsFix      bool `json:"isFix"`
	endpoint   endpoint
}

func effortOf(b body, at endpoint) effort {
	messages := b.fields["messages"]
	if at == responsesEndpoint {
		messages = b.fields["input"]
	}
	var tools []json.RawMessage
	_ = json.Unmarshal(b.fields["tools"], &tools)

	lower := strings.ToLower(string(messages))
	e := effort{
		Tools:    len(tools),
		IsDesign: containsAny(lower, "refactor", "design", "migrate", "architecture", "plan"),
		IsFix:    containsAny(lower, "fix", "debug", "test"),
		endpoint: at,
	}
	if text, isText := asText(messages); isText {
		e.Characters = lengthInJavaScript(text)
		if strings.TrimSpace(text) != "" {
			e.Messages = 1
		}
		return e
	}
	for _, message := range itemsOf(messages) {
		fields, isObject := asObject(message)
		if !isObject {
			continue
		}
		e.Messages++
		if text, isText := asText(fields["content"]); isText {
			e.Characters += lengthInJavaScript(text)
		}
		for _, part := range itemsOf(fields["content"]) {
			partFields, _ := asObject(part)
			e.Characters += lengthInJavaScript(textOf(partFields["text"]))
		}
	}
	return e
}

func lengthInJavaScript(text string) int {
	length := 0
	for _, r := range text {
		length += max(utf16.RuneLen(r), 1)
	}
	return length
}

func (e effort) tier() tier {
	score := pointsAbove(e.Characters, 500, 1_500, 4_000) +
		pointsAbove(e.Messages, 3, 6) +
		pointsAbove(e.Tools, 0, 2)
	if e.IsDesign {
		score += 2
	}
	if e.IsFix {
		score++
	}
	if e.endpoint == responsesEndpoint {
		score++
	}
	switch {
	case score <= 1:
		return small
	case score <= 4:
		return medium
	}
	return large
}

// pointsAbove gives a point for each limit that the value is above.
func pointsAbove(value int, limits ...int) int {
	points := 0
	for _, limit := range limits {
		if value > limit {
			points++
		}
	}
	return points
}
