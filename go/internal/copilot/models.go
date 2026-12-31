package copilot

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"slices"
	"time"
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
	// PickerEnabled is false for models that Copilot doesn't show in its own menus.
	PickerEnabled *bool `json:"model_picker_enabled"`
	Preview       bool  `json:"preview"`
}

// Answers reports whether the model answers at an endpoint, such as "/responses".
func (m Model) Answers(endpoint string) bool {
	if m.SupportedEndpoints == nil {
		return endpoint == chatEndpoint
	}
	return slices.Contains(m.SupportedEndpoints, endpoint)
}

const (
	// listTimeout keeps an outage of the list from slowing down every message.
	listTimeout = 5 * time.Second
	// retryListAfter is how long a failure lasts before Copilot is asked again.
	retryListAfter = 10 * time.Second
)

// modelList is what the client knows about Copilot's models. A failure does not remove
// the last good list.
type modelList struct {
	models    []Model // nil until they are known
	fetchedAt time.Time

	failure  error // of the last request, or nil
	failedAt time.Time
}

// Models returns Copilot's models, in Copilot's order. It asks Copilot unless there is
// a list that is not older than maxAge, and fails at once for a short time after a
// failure. It never returns an empty list without an error. Like for a token, it
// ignores that ctx is cancelled.
func (c *Client) Models(ctx context.Context, maxAge time.Duration) ([]Model, error) {
	ctx = context.WithoutCancel(ctx)
	generation := c.currentGeneration()
	if models, err := c.keptModels(maxAge); models != nil || err != nil {
		return models, err
	}
	models, err := c.shareListRequest(ctx, generation, maxAge)
	if errors.Is(err, errTokenRefused) {
		models, err = c.shareListRequest(ctx, generation, maxAge)
	}
	if errors.Is(err, errTokenRefused) {
		c.keepModels(generation, nil, err)
	}
	return models, err
}

// shareListRequest fails with errTokenRefused if Copilot must be asked again with a
// new token.
func (c *Client) shareListRequest(ctx context.Context, generation int, maxAge time.Duration) ([]Model, error) {
	// Not shared: it can wait for the user to unlock the credential store.
	token, err := c.copilotToken(ctx)
	if err != nil {
		c.keepModels(generation, nil, err)
		return nil, err
	}
	return c.listRequests.do(generation, func() ([]Model, error) {
		// Another request can have finished while this one waited for the token.
		if models, err := c.keptModels(maxAge); models != nil || err != nil {
			return models, err
		}
		models, err := c.requestModels(ctx, token)
		if errors.Is(err, errTokenRefused) {
			c.discard(token)
		} else {
			c.keepModels(generation, models, err)
		}
		return models, err
	})
}

// keptModels returns nothing if Copilot must be asked.
func (c *Client) keptModels(maxAge time.Duration) ([]Model, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	switch kept := c.list; {
	case kept.models != nil && time.Since(kept.fetchedAt) < maxAge:
		return kept.models, nil
	case kept.failure != nil && time.Since(kept.failedAt) < retryListAfter:
		return nil, kept.failure
	}
	return nil, nil
}

func (c *Client) keepModels(generation int, models []Model, err error) {
	c.keepIfCurrent(generation, func() {
		switch {
		case err == nil:
			c.list = modelList{models: models, fetchedAt: time.Now()}
		case !waitsForUser(err):
			c.list.failure, c.list.failedAt = err, time.Now()
		}
	})
}

// waitsForUser reports whether signing in, or unlocking the credential store, solves
// the problem. That must work at once.
func waitsForUser(err error) bool {
	problem := new(AuthError)
	return errors.As(err, &problem) && (problem.Code == TokenInvalid || problem.Code == SignInUnreadable)
}

// LastModels returns the latest list that any request got, or nil if there is none yet.
func (c *Client) LastModels() []Model {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.list.models
}

var errTokenRefused = errors.New("GitHub Copilot did not accept its token for the model list.")

func (c *Client) requestModels(ctx context.Context, copilotToken string) ([]Model, error) {
	ctx, cancel := context.WithTimeout(ctx, listTimeout)
	defer cancel()
	models, err := c.downloadModels(ctx, copilotToken)
	if err != nil && ctx.Err() != nil {
		return nil, errors.New("GitHub Copilot did not send its model list in time.")
	}
	return models, err
}

func (c *Client) downloadModels(ctx context.Context, copilotToken string) ([]Model, error) {
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, modelsURL, nil)
	if err != nil {
		return nil, err
	}
	setEditorHeaders(request.Header)
	request.Header.Set("Authorization", "Bearer "+copilotToken)
	response, err := c.do(request)
	if err != nil {
		return nil, err
	}
	defer response.Body.Close()
	if response.StatusCode == http.StatusUnauthorized {
		return nil, errTokenRefused
	}
	if !isOK(response) {
		return nil, fmt.Errorf("Could not fetch model list from GitHub Copilot (HTTP %d).", response.StatusCode)
	}

	var list struct {
		Data []Model `json:"data"`
	}
	if err := json.NewDecoder(response.Body).Decode(&list); err != nil {
		return nil, fmt.Errorf("Copilot's model list cannot be read: %w", err)
	}
	if len(list.Data) == 0 {
		return nil, errors.New("GitHub Copilot sent an empty model list.")
	}
	return list.Data, nil
}

func idsOf(models []Model) []string {
	ids := make([]string, len(models))
	for i, model := range models {
		ids[i] = model.ID
	}
	return ids
}

// ChatOptions changes which models a chat can use. The zero value is for
// /v1/messages.
type ChatOptions struct {
	// PassUnknownNames sends a name that modmux cannot replace with a similar model to
	// Copilot, instead of choosing a Claude model. "default" then means an OpenAI
	// model.
	PassUnknownNames bool
	// KeepResponsesModel tries no other model if Copilot has the requested one only on
	// /responses.
	KeepResponsesModel bool
}

// chatCandidates returns the models to try for a chat, best first: the requested model
// if Copilot has it, and then similar ones. Without a list, it is only the requested
// model, in Copilot's spelling. There is always at least one.
func (c *Client) chatCandidates(ctx context.Context, requested string, options ChatOptions) []candidate {
	const anyAge = math.MaxInt64
	models, err := c.Models(ctx, anyAge)
	if err != nil {
		return []candidate{{model: InCopilotSpelling(requested), endpoint: chatEndpoint}}
	}
	listed := ListedID(requested, models)
	var candidates []candidate
	for _, id := range chooseModels(requested, listed, models, options) {
		endpoint := chatEndpoint
		if isOnlyOnResponses(id, models) {
			endpoint = responsesEndpoint
		}
		candidates = append(candidates, candidate{
			model:         id,
			endpoint:      endpoint,
			isReplacement: id != cmp.Or(listed, requested),
		})
	}
	if options.KeepResponsesModel && candidates[0].endpoint == responsesEndpoint {
		return candidates[:1]
	}
	return candidates
}

func isOnlyOnResponses(id string, models []Model) bool {
	return slices.ContainsFunc(models, func(m Model) bool { return m.ID == id && m.Answers(responsesEndpoint) }) &&
		!slices.ContainsFunc(models, func(m Model) bool { return m.ID == id && m.Answers(chatEndpoint) })
}

// AnswersChats reports whether modmux can use the model for a chat. It translates to the
// Responses API if it has to.
func (m Model) AnswersChats() bool { return m.Answers(chatEndpoint) || m.Answers(responsesEndpoint) }

// chooseModels needs the requested model's ID in models, or "" if it is not there.
func chooseModels(requested, listed string, models []Model, options ChatOptions) []string {
	offered := filter(models, Model.AnswersChats)
	if len(offered) == 0 {
		offered = models
	}
	similar := SimilarModels(requested, offered, listed)
	switch {
	case listed != "":
		return append([]string{listed}, similar...)
	case len(similar) > 0:
		return similar
	case options.PassUnknownNames && requested != "default":
		return []string{requested}
	}
	families := []Family{ClaudeFamily, OpenAIFamily}
	if options.PassUnknownNames {
		slices.Reverse(families)
	}
	if defaults := DefaultModels(offered, families...); len(defaults) > 0 {
		return defaults
	}
	return []string{offered[0].ID}
}
