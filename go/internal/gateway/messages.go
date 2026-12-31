package gateway

import (
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"

	"github.com/modmux/modmux/go/internal/copilot"
)

func (g *Gateway) messages(c *call) answer {
	switch body := c.body; {
	case body.problem != "":
		return invalidForAnthropic(body.problem, "")
	case body.text("model") == "":
		return invalidForAnthropic("model is required", "model")
	case !body.hasItems("messages"):
		return invalidForAnthropic("messages is required and must be non-empty", "messages")
	case !body.isPositive("max_tokens"):
		return invalidForAnthropic("max_tokens must be a positive integer", "max_tokens")
	}
	var request copilot.Request
	if err := c.body.decode(&request); err != nil {
		return invalidForAnthropic(err.Error(), "")
	}
	if request.Model == autoModel {
		model, err := g.chooseModel(c, messagesEndpoint, currentSettings().AutoRouting)
		if err != nil {
			return invalidForAnthropic(err.Error(), "model")
		}
		request.Model = model
	}
	if request.Stream {
		return eventStream(func(client io.Writer) error {
			for event, err := range g.copilot.Stream(c.ctx, request, copilot.ChatOptions{}) {
				if err != nil {
					return writeEvent(client, "error", newAnthropicError(anthropicTypeOf(err), err.Error(), ""))
				}
				if err := writeEvent(client, event.Type, event); err != nil {
					return err
				}
			}
			return nil
		})
	}

	response, err := g.copilot.Chat(c.ctx, request, copilot.ChatOptions{})
	if err != nil {
		if c.ctx.Err() == nil {
			fmt.Fprintln(os.Stderr, "A request to /v1/messages failed:", err)
		}
		status := http.StatusServiceUnavailable
		if failure := new(copilot.Failure); errors.As(err, &failure) {
			status = failure.Status
		}
		return anthropicError(status, anthropicTypeOf(err), err.Error(), "")
	}
	return jsonAnswer(http.StatusOK, response)
}

func anthropicTypeOf(err error) string {
	if failure := new(copilot.Failure); errors.As(err, &failure) {
		return failure.AnthropicType()
	}
	return "service_error"
}

func writeEvent(client io.Writer, kind string, event any) error {
	_, err := fmt.Fprintf(client, "event: %s\ndata: %s\n\n", kind, encode(event))
	return err
}

func (g *Gateway) countTokens(c *call) answer {
	switch body := c.body; {
	case body.problem != "":
		return invalidForAnthropic(body.problem, "")
	case body.text("model") == "":
		return invalidForAnthropic("model is required", "model")
	case !body.hasItems("messages"):
		return invalidForAnthropic("messages is required", "messages")
	}
	// Only these two fields count, as in 0.9.0.
	var request struct {
		Model    string            `json:"model"`
		Messages []copilot.Message `json:"messages"`
	}
	if err := c.body.decode(&request); err != nil {
		return invalidForAnthropic(err.Error(), "")
	}
	count := tokenCount{
		ID:      copilot.NewMessageID(),
		Type:    "message",
		Role:    "assistant",
		Content: []copilot.Block{},
		Model:   request.Model,
	}
	count.Usage.InputTokens = copilot.CountTokens(copilot.Request{Messages: request.Messages})
	return jsonAnswer(http.StatusOK, count)
}

// tokenCount has the form of an answer without text.
type tokenCount struct {
	ID           string          `json:"id"`
	Type         string          `json:"type"` // "message"
	Role         string          `json:"role"` // "assistant"
	Content      []copilot.Block `json:"content"`
	Model        string          `json:"model"`
	StopReason   *string         `json:"stop_reason"`
	StopSequence *string         `json:"stop_sequence"`
	Usage        struct {
		InputTokens  int `json:"input_tokens"`
		OutputTokens int `json:"output_tokens"`
	} `json:"usage"`
}
