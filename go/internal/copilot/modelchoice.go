package copilot

import (
	"regexp"
	"slices"
	"strconv"
	"strings"
)

// Family says which company's models a model belongs with. Modmux never replaces a
// model with one of another family.
type Family string

const (
	UnknownFamily Family = "unknown"
	ClaudeFamily  Family = "claude"
	OpenAIFamily  Family = "openai"
)

var (
	claudeName = regexp.MustCompile(`claude|^(fable|opus|sonnet|haiku)\b`)
	openAIName = regexp.MustCompile(`codex|^gpt|^o[134]\b`)
)

// FamilyOf tells the family from the name of a model.
func FamilyOf(model string) Family {
	lower := strings.ToLower(model)
	switch {
	case claudeName.MatchString(lower):
		return ClaudeFamily
	case openAIName.MatchString(lower):
		return OpenAIFamily
	}
	return UnknownFamily
}

// parsedName is what a model's name says about it.
type parsedName struct {
	// kind is the same for models that replace each other: "haiku", "sol", or "small"
	// for every small OpenAI model. Names such as "gpt-5.2" and "gpt-5.3-codex" have
	// none.
	kind         string
	major, minor int
	// isVariant is true for a special form of another model, such as "-fast".
	isVariant bool
}

const smallKind = "small" // of OpenAI models

var (
	release         = regexp.MustCompile(`(?i)(?:-\d{8}|-\d{4}-\d{2}-\d{2}|-latest|\[\d+m\])+$`)
	claudePrefix    = regexp.MustCompile(`^.*claude-?`)
	dashedVersion   = regexp.MustCompile(`(\d)-(\d)`)
	oldGPT41        = regexp.MustCompile(`^gpt-41\b`)
	openAIPrefix    = regexp.MustCompile(`^(?:gpt-?|o(\d))`)
	claudeVersion   = regexp.MustCompile(`(\d{1,2})(?:\.(\d{1,2}))?`)
	openAIVersion   = regexp.MustCompile(`^(\d{1,2})(?:\.(\d{1,2}))?o?`)
	word            = regexp.MustCompile(`[a-z]{3,}`)
	smallOpenAIName = regexp.MustCompile(`\b(mini|nano|luna)\b`)
	// notAKind has words that say how an OpenAI model is released or used.
	notAKind = regexp.MustCompile(`codex|\b(turbo|preview|chat|copilot|audio|fast)\b`)
)

// withoutRelease removes a date, "-latest" or "[1m]" from the end of a name.
func withoutRelease(model string) string { return release.ReplaceAllString(model, "") }

func parseName(model string) parsedName {
	name := withoutRelease(strings.ToLower(model))
	isClaude := FamilyOf(name) == ClaudeFamily
	var details string
	// Elsewhere in an OpenAI name, a number can be a size, as in "gpt-oss-120b".
	versionPattern := openAIVersion
	if isClaude {
		details = replaceFirst(dashedVersion, claudePrefix.ReplaceAllString(name, ""), "${1}.${2}")
		versionPattern = claudeVersion
	} else {
		details = openAIPrefix.ReplaceAllString(oldGPT41.ReplaceAllString(name, "gpt-4.1"), "${1}")
	}

	var parsed parsedName
	rest := details
	if version := versionPattern.FindStringSubmatch(details); version != nil {
		parsed.major, _ = strconv.Atoi(version[1])
		parsed.minor, _ = strconv.Atoi(version[2]) // 0 without one
		rest = strings.Replace(rest, version[0], "", 1)
	}
	firstWord := word.FindString(details)
	switch {
	case !isClaude && smallOpenAIName.MatchString(name):
		parsed.kind = smallKind
	case isClaude || !notAKind.MatchString(name):
		parsed.kind = firstWord
	}
	if parsed.kind != "" {
		rest = strings.Replace(rest, firstWord, "", 1)
	}
	parsed.isVariant = strings.Trim(rest, "-") != ""
	return parsed
}

// replaceFirst is regexp's ReplaceAllString for only the first match.
func replaceFirst(pattern *regexp.Regexp, text, template string) string {
	match := pattern.FindStringSubmatchIndex(text)
	if match == nil {
		return text
	}
	replacement := pattern.ExpandString(nil, template, text, match)
	return text[:match[0]] + string(replacement) + text[match[1]:]
}

func (m Model) kind() string {
	if FamilyOf(m.ID) == OpenAIFamily && m.PickerCategory == "lightweight" {
		return smallKind
	}
	return parseName(m.ID).kind
}

func (m Model) isExpensive() bool {
	if FamilyOf(m.ID) == ClaudeFamily {
		return !slices.Contains([]string{"sonnet", "haiku"}, m.kind())
	}
	return m.PickerCategory == "powerful"
}

// ranks are compared from first to last. Low numbers come first.
type ranks []int

// releaseRanks put finished models before previews, and then new versions before old
// ones.
func (m Model) releaseRanks() ranks {
	name := parseName(m.ID)
	isPreview := m.Preview || strings.Contains(m.ID, "preview")
	isHidden := m.PickerEnabled != nil && !*m.PickerEnabled
	return ranks{rankLast(isPreview), rankLast(isHidden), rankLast(name.isVariant), -name.major, -name.minor}
}

func rankLast(isLast bool) int {
	if isLast {
		return 1
	}
	return 0
}

// defaultRank says how well a model serves someone who didn't name a kind.
func (m Model) defaultRank(listHasCategories bool) int {
	if FamilyOf(m.ID) == ClaudeFamily {
		order := []string{"sonnet", "haiku", "opus"}
		if index := slices.Index(order, m.kind()); index >= 0 {
			return index
		}
		return len(order)
	}
	switch {
	case m.PickerCategory == "versatile":
		return 0
	case m.kind() == smallKind:
		return 2
	case m.PickerCategory == "powerful":
		return 4
	case listHasCategories:
		return 3 // Often an old model, if Copilot gives the others a category.
	}
	return 1
}

func sortedBy(models []Model, ranksOf func(Model) ranks) []Model {
	type rankedModel struct {
		Model
		ranks ranks
	}
	ranked := make([]rankedModel, len(models))
	for i, model := range models {
		ranked[i] = rankedModel{model, ranksOf(model)}
	}
	slices.SortStableFunc(ranked, func(a, b rankedModel) int { return slices.Compare(a.ranks, b.ranks) })
	sorted := make([]Model, len(models))
	for i, model := range ranked {
		sorted[i] = model.Model
	}
	return sorted
}

func filter(models []Model, isWanted func(Model) bool) []Model {
	var wanted []Model
	for _, model := range models {
		if isWanted(model) {
			wanted = append(wanted, model)
		}
	}
	return wanted
}

// SimilarModels returns the IDs of the models to try when there is no requested model,
// or after Copilot refused it, best first. All are of the same family:
//  1. the same kind, such as Haiku for Haiku, newest first
//  2. the newest Sonnet, or the newest OpenAI model that Copilot calls versatile
//
// Without a kind to go by, every Sonnet or versatile model comes first, and then a
// cheaper one.
//
// An Opus, a Fable or an OpenAI model that Copilot calls powerful only replaces
// another kind if offered has nothing else of the family.
//
// listedID is the requested model's ID in offered, or "" if it is not there.
func SimilarModels(requested string, offered []Model, listedID string) []string {
	family := FamilyOf(requested)
	if family == UnknownFamily {
		return nil
	}
	others := filter(offered, func(m Model) bool { return FamilyOf(m.ID) == family && m.ID != listedID })
	kind := parseName(requested).kind
	listed := slices.IndexFunc(offered, func(m Model) bool { return m.ID == listedID })
	isListed := listed >= 0
	if isListed {
		kind = offered[listed].kind()
	}
	if len(others) == 0 {
		return nil
	}

	hasCategories := slices.ContainsFunc(others, func(m Model) bool { return m.PickerCategory != "" })
	defaults := sortedBy(others, func(m Model) ranks {
		isCodex := strings.Contains(m.ID, "codex")
		return append(ranks{m.defaultRank(hasCategories), rankLast(isCodex)}, m.releaseRanks()...)
	})
	var chosen []Model
	if kind != "" {
		sameKind := filter(others, func(m Model) bool { return m.kind() == kind })
		chosen = sortedBy(sameKind, Model.releaseRanks)
	}
	best := defaults[0]
	needsDefaults := len(chosen) == 0
	if isListed {
		needsDefaults = kind == "" && !best.isExpensive()
	}
	if needsDefaults {
		chosen = append(chosen, filter(defaults, func(m Model) bool {
			return m.defaultRank(hasCategories) == best.defaultRank(hasCategories)
		})...)
	}
	ids := idsOf(chosen)
	next := slices.IndexFunc(defaults, func(m Model) bool { return !slices.Contains(ids, m.ID) && !m.isExpensive() })
	if next >= 0 {
		ids = append(ids, defaults[next].ID)
	}
	return ids
}

// DefaultModels returns the IDs of the models to try for someone who didn't name one,
// best first. They come from the first of the families that has any.
func DefaultModels(offered []Model, families ...Family) []string {
	names := map[Family]string{ClaudeFamily: "claude", OpenAIFamily: "gpt"}
	for _, family := range families {
		if models := SimilarModels(names[family], offered, ""); len(models) > 0 {
			return models
		}
	}
	return nil
}

var (
	dateInside     = regexp.MustCompile(`-\d{8}(-)`)
	dashedInside   = regexp.MustCompile(`-(\d{1,2})-(\d{1,2})(-|$)`)
	anthropicStyle = regexp.MustCompile(`^(claude-[a-z]+-\d{1,2})(?:[-.](\d{1,2}))?(?:-\d{8})?(-.+)?$`)
)

// InCopilotSpelling returns Copilot's usual name for a model, for when its list is not
// available: "claude-sonnet-4-5-20250929" becomes "claude-sonnet-4.5". It never names
// another model, and returns names in any other form unchanged.
func InCopilotSpelling(model string) string {
	parts := anthropicStyle.FindStringSubmatch(model)
	if parts == nil {
		return model
	}
	version, minor, suffix := parts[1], parts[2], parts[3]
	if minor != "" && minor != "0" {
		version += "." + minor
	}
	return version + suffix
}

// spellings returns the ways to write the name of a model, starting with the name as
// given.
func spellings(model string) []string {
	dashed := func(name string) string { return strings.ReplaceAll(name, ".", "-") }
	undated := withoutRelease(replaceFirst(dateInside, model, "${1}"))
	if FamilyOf(model) != ClaudeFamily {
		return []string{model, undated, dashed(undated)}
	}
	dotted := replaceFirst(dashedInside, undated, "-${1}.${2}${3}")
	return []string{model, InCopilotSpelling(model), dotted, dashed(undated)}
}

// ListedID finds a model in a list, also if the list spells its name in another way. It
// never finds another model, and returns "" if the model is not there.
func ListedID(requested string, models []Model) string {
	for _, spelling := range spellings(requested) {
		if slices.ContainsFunc(models, func(m Model) bool { return m.ID == spelling }) {
			return spelling
		}
	}
	return ""
}
