package gateway

import (
	"fmt"

	"github.com/modmux/modmux/go/internal/copilot"
)

// familyFallback is the strategy that replaces a missing model with a similar one.
const familyFallback = "family-fallback"

// resolver finds Copilot's models for a name that a client asks for.
type resolver struct {
	models   []copilot.Model // is nil if Copilot's list is not known
	endpoint endpoint
	aliases  map[string]string // from the user
	isStrict bool              // refuses names that need another model
}

// resolve returns the models to try, best first, and for the log how it found them.
// There is always at least one.
func (r resolver) resolve(requested string) (models []string, strategy string, err error) {
	if model, isAlias := r.aliases[requested]; isAlias && !r.isStrict {
		return []string{model}, "alias-or-normalized", nil
	}
	// Without a list, only Copilot can tell whether it has the model.
	if r.models == nil {
		return []string{copilot.InCopilotSpelling(requested)}, "passthrough", nil
	}

	var offered []copilot.Model
	for _, model := range r.models {
		if r.endpoint.isAnsweredBy(model) {
			offered = append(offered, model)
		}
	}
	listed := copilot.ListedID(requested, offered)
	switch {
	case r.isStrict && listed != requested:
		return nil, "strict-reject", fmt.Errorf(`Model "%s" is not endpoint-compatible without remapping`, requested)
	case r.isStrict:
		return []string{requested}, "exact", nil
	case listed != "":
		strategy = "alias-or-normalized"
		if listed == requested {
			strategy = "exact"
		}
		return append([]string{listed}, copilot.SimilarModels(requested, offered, listed)...), strategy, nil
	case requested == "default":
		models = copilot.DefaultModels(offered, copilot.OpenAIFamily, copilot.ClaudeFamily)
	default:
		models = copilot.SimilarModels(requested, offered, "")
	}
	if len(models) > 0 {
		return models, familyFallback, nil
	}
	return []string{requested}, "passthrough", nil
}
