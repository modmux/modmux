package gateway

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"

	"github.com/modmux/modmux/go/internal/config"
	"github.com/modmux/modmux/go/internal/copilot"
	"github.com/modmux/modmux/go/internal/logfile"
)

func (g *Gateway) chatCompletions(c *call) answer {
	switch body := c.body; {
	case body.problem != "":
		return invalidForOpenAI(body.problem)
	case body.text("model") == "":
		return invalidForOpenAI("model is required")
	case !body.hasItems("messages"):
		return invalidForOpenAI("messages is required and must be non-empty")
	}
	models, strategy, err := g.modelsFor(c, chatEndpoint)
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
	if strategy == familyFallback {
		request.ReasoningEffort = "" // Each model has its own values for the effort.
	}
	options := copilot.ChatOptions{
		PassUnknownNames:   true,
		KeepResponsesModel: currentSettings().ModelMappingPolicy == "strict",
	}

	if request.Stream {
		return eventStream(func(client io.Writer) error {
			return g.streamChunks(c, client, request, options, chat.includesUsage())
		})
	}
	response, err := g.copilot.Chat(c.ctx, request, options)
	if err != nil {
		return failureForOpenAI(err)
	}
	return jsonAnswer(http.StatusOK, toChatCompletion(response))
}

func (g *Gateway) streamChunks(c *call, client io.Writer, request copilot.Request, options copilot.ChatOptions, includeUsage bool) error {
	chunks := newChunkStream(request.Model, includeUsage)
	for event, err := range g.copilot.Stream(c.ctx, request, options) {
		var data []byte
		if err != nil {
			data = toData(json.RawMessage(failureForOpenAI(err).body))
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
// first, and how it found them. There is always at least one. An error is meant for the
// user.
func (g *Gateway) modelsFor(c *call, at endpoint) (models []string, strategy string, err error) {
	requested := c.body.text("model")
	settings := currentSettings()
	if requested == autoModel {
		model, err := g.chooseModel(c, at, settings.AutoRouting)
		return []string{model}, "auto", err
	}
	models, strategy, err = g.resolveModel(c, requested, at, settings)
	if err == nil && models[0] != requested {
		logfile.WriteDetails(logfile.Debug, "Model resolved", map[string]any{
			"endpoint": at, "requestedModel": requested, "resolvedModel": models[0], "strategy": strategy,
		})
	}
	return models, strategy, err
}

func (g *Gateway) resolveModel(c *call, requested string, at endpoint, settings *config.Config) (models []string, strategy string, err error) {
	return resolver{
		models:   g.modelsForResolving(c.ctx),
		endpoint: at,
		aliases:  settings.ModelMap,
		isStrict: settings.ModelMappingPolicy == "strict",
	}.resolve(requested)
}
