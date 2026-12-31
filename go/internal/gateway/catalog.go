package gateway

import (
	"context"
	"net/http"
	"slices"
	"time"

	"github.com/modmux/modmux/go/internal/config"
	"github.com/modmux/modmux/go/internal/copilot"
)

// endpoint is an address of the gateway that needs a model.
type endpoint string

const (
	messagesEndpoint  endpoint = "messages"
	chatEndpoint      endpoint = "chat_completions"
	responsesEndpoint endpoint = "responses"
)

// isAnsweredBy reports whether Copilot has the model at the address that the gateway
// uses for this endpoint.
func (e endpoint) isAnsweredBy(model copilot.Model) bool {
	if e == responsesEndpoint {
		return model.Answers("/responses")
	}
	return model.Answers("/chat/completions")
}

// resolvingTTL is how long a list of models is used to resolve the names of models.
const resolvingTTL = time.Minute

// modelsForResolving returns the latest list that is known if Copilot does not give a
// new one, or nil if there is none.
func (g *Gateway) modelsForResolving(ctx context.Context) []copilot.Model {
	models, err := g.copilot.Models(ctx, resolvingTTL)
	if err != nil {
		return g.copilot.LastModels()
	}
	return models
}

// modelsForRouting returns an older list only if the settings allow that.
func (g *Gateway) modelsForRouting(ctx context.Context, settings config.AutoRouting) []copilot.Model {
	models, err := g.copilot.Models(ctx, time.Duration(settings.CatalogTTLMs)*time.Millisecond)
	if err != nil && settings.AllowStaleCatalog {
		return g.copilot.LastModels()
	}
	return models
}

type listedModel struct {
	ID      string `json:"id"`
	Object  string `json:"object"` // "model"
	Created int64  `json:"created"`
	OwnedBy string `json:"owned_by"`
}

func (g *Gateway) models(c *call) answer {
	routing := currentSettings().AutoRouting
	var ids []string
	for _, model := range g.modelsForRouting(c.ctx, routing) {
		if !slices.Contains(ids, model.ID) {
			ids = append(ids, model.ID)
		}
	}
	if routing.Enabled && !slices.Contains(ids, autoModel) {
		ids = append(ids, autoModel)
	}
	list := struct {
		Object string        `json:"object"`
		Data   []listedModel `json:"data"`
	}{"list", []listedModel{}}
	for _, id := range ids {
		list.Data = append(list.Data, listedModel{id, "model", time.Now().Unix(), "github-copilot"})
	}
	return jsonAnswer(http.StatusOK, list)
}
