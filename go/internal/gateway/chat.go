package gateway

import (
	"fmt"
	"io"
	"net/http"

	"github.com/modmux/modmux/go/internal/config"
	"github.com/modmux/modmux/go/internal/copilot"
	"github.com/modmux/modmux/go/internal/logfile"
)

var forOpenAI = copilot.ChatOptions{PassUnknownNames: true}

func (g *Gateway) chatCompletions(c *call) answer {
	switch body := c.body; {
	case body.problem != "":
		return invalidForOpenAI(body.problem)
	case body.text("model") == "":
		return invalidForOpenAI("model is required")
	case !body.hasItems("messages"):
		return invalidForOpenAI("messages is required and must be non-empty")
	}
	models, err := g.modelsFor(c, chatEndpoint)
	if err != nil {
		return invalidForOpenAI(err.Error())
	}
	var chat chatRequest
	if err := c.body.decode(&chat); err != nil {
		return invalidForOpenAI(err.Error())
	}
	request, err := chat.toAnthropic()
	if err != nil {
		return invalidForOpenAI(err.Error())
	}
	request.Model = models[0]

	if request.Stream {
		return eventStream(func(client io.Writer) error {
			return g.streamChunks(c, client, request, chat.includesUsage())
		})
	}
	response, err := g.copilot.Chat(c.ctx, request, forOpenAI)
	if err != nil {
		return unavailableForOpenAI(err)
	}
	return jsonAnswer(http.StatusOK, toChatCompletion(response))
}

func (g *Gateway) streamChunks(c *call, client io.Writer, request copilot.Request, includeUsage bool) error {
	chunks := newChunkStream(request.Model, includeUsage)
	for event, err := range g.copilot.Stream(c.ctx, request, forOpenAI) {
		var data []byte
		if err != nil {
			data = toData(openAIErrorBody{openAIErrorDetail{err.Error(), "api_error", "service_unavailable"}})
		} else {
			data = chunks.translate(event)
		}
		if len(data) == 0 {
			continue
		}
		if _, err := client.Write(data); err != nil {
			return err
		}
	}
	return nil
}

func toData(event any) []byte { return fmt.Appendf(nil, "data: %s\n\n", encode(event)) }

// modelsFor returns the models to try for a request in one of OpenAI's formats, best
// first. There is always at least one. An error is meant for the user.
func (g *Gateway) modelsFor(c *call, at endpoint) ([]string, error) {
	requested := c.body.text("model")
	settings := currentSettings()
	if requested == autoModel {
		model, err := g.chooseModel(c, at, settings.AutoRouting)
		return []string{model}, err
	}
	models, reason, err := g.resolveModel(c, requested, at, settings)
	if err == nil && models[0] != requested {
		logfile.WriteDetails(logfile.Debug, "Model resolved", map[string]any{
			"endpoint": at, "requestedModel": requested, "resolvedModel": models[0], "strategy": reason,
		})
	}
	return models, err
}

func (g *Gateway) resolveModel(c *call, requested string, at endpoint, settings *config.Config) (models []string, reason string, err error) {
	return resolver{
		models:   g.modelsForResolving(c.ctx),
		endpoint: at,
		aliases:  settings.ModelMap,
		isStrict: settings.ModelMappingPolicy == "strict",
	}.resolve(requested)
}
