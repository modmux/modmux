package gateway

import (
	"context"
	"errors"
	"net/http"
	"slices"
	"sync"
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

// resolvingTTL is how long a list of models, or the failure to get one, is used to
// resolve the names of models.
const resolvingTTL = time.Minute

// catalog keeps Copilot's list of models for a while.
type catalog struct {
	client *copilot.Client

	mu         sync.Mutex
	models     []copilot.Model
	fetchedAt  time.Time
	failedAt   time.Time // of the last failure while resolving a name
	generation int       // changes with every forget
}

func (c *catalog) forget() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.models, c.fetchedAt, c.failedAt = nil, time.Time{}, time.Time{}
	c.generation++
}

// load returns the list that is kept, if it is not older than maxAge, or a new one.
func (c *catalog) load(ctx context.Context, maxAge time.Duration) ([]copilot.Model, error) {
	c.mu.Lock()
	models, fetchedAt, generation := c.models, c.fetchedAt, c.generation
	c.mu.Unlock()
	if time.Since(fetchedAt) <= maxAge {
		return models, nil
	}

	models, err := c.client.Models(ctx)
	if err != nil {
		return nil, err
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if generation == c.generation {
		c.models, c.fetchedAt = models, time.Now()
	}
	return models, nil
}

// forResolving returns no models if Copilot's list is not known. It does not ask
// again for a while then, except if signing in would solve it.
func (c *catalog) forResolving(ctx context.Context) []copilot.Model {
	c.mu.Lock()
	generation := c.generation
	failedRecently := c.failedAt.After(c.fetchedAt) && time.Since(c.failedAt) < resolvingTTL
	c.mu.Unlock()
	if failedRecently {
		return nil
	}
	models, err := c.load(ctx, resolvingTTL)
	if err != nil && !isWithoutSignIn(err) {
		c.mu.Lock()
		defer c.mu.Unlock()
		if generation == c.generation {
			c.failedAt = time.Now()
		}
	}
	return models
}

func isWithoutSignIn(err error) bool {
	problem := new(copilot.AuthError)
	return errors.As(err, &problem) &&
		(problem.Code == copilot.TokenInvalid || problem.Code == copilot.SignInUnreadable)
}

// forRouting returns an older list if Copilot does not answer and the settings
// allow that.
func (c *catalog) forRouting(ctx context.Context, settings config.AutoRouting) []copilot.Model {
	models, err := c.load(ctx, time.Duration(settings.CatalogTTLMs)*time.Millisecond)
	if err != nil && settings.AllowStaleCatalog {
		c.mu.Lock()
		defer c.mu.Unlock()
		return c.models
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
	for _, model := range g.catalog.forRouting(c.ctx, routing) {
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
