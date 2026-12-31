package gateway

import (
	"cmp"
	"encoding/json"
	"io"
	"maps"
	"mime"
	"net/http"
	"slices"
	"strings"

	"github.com/modmux/modmux/go/internal/logfile"
)

// responses sends a request on in its own format, and only repairs what Copilot or
// Codex cannot handle.
func (g *Gateway) responses(c *call) answer {
	switch body := c.body; {
	case body.problem != "":
		return invalidForOpenAI(body.problem)
	case body.text("model") == "":
		return invalidForOpenAI("model is required")
	case !hasText(body.fields["input"]):
		return invalidForOpenAI("input is required and must contain text content")
	}
	request := maps.Clone(c.body.fields)
	request["input"] = withoutEmptyParts(request["input"])
	if isList(request["tools"]) {
		request["tools"] = withoutUnsupportedTools(request["tools"])
	}
	c.body.fields = request
	models, err := g.modelsFor(c, responsesEndpoint)
	if err != nil {
		return invalidForOpenAI(err.Error())
	}

	response, err := g.copilot.Responses(c.ctx, request, models)
	if err != nil {
		if c.ctx.Err() == nil {
			logfile.WriteDetails(logfile.Warn, "responses: proxy error", map[string]any{"message": err.Error()})
		}
		return unavailableForOpenAI(err)
	}
	header := response.Header
	header.Del("Content-Length") // The body can become longer or shorter.
	if response.StatusCode < 200 || response.StatusCode > 299 {
		defer response.Body.Close()
		text, _ := io.ReadAll(response.Body)
		return refusedForOpenAI(response.StatusCode, header, strings.TrimSpace(string(text)))
	}
	kind, _, _ := mime.ParseMediaType(header.Get("Content-Type"))
	return answer{
		status: response.StatusCode,
		header: header,
		stream: func(client io.Writer) error {
			defer response.Body.Close()
			if kind == "text/event-stream" {
				return copyWithStableIDs(client, response.Body)
			}
			_, err := io.Copy(client, response.Body)
			return err
		},
	}
}

// refusedForOpenAI passes on an error from Copilot, in OpenAI's format if it has
// another one.
func refusedForOpenAI(status int, header http.Header, text string) answer {
	logfile.WriteDetails(logfile.Warn, "responses: upstream error", map[string]any{
		"status": status, "body": shortened(text),
	})
	if json.Valid([]byte(text)) {
		header.Set("Content-Type", "application/json")
		return answer{status: status, header: header, body: []byte(text)}
	}
	kind, code := "api_error", "upstream_error"
	switch status {
	case http.StatusBadRequest:
		kind, code = "invalid_request_error", "invalid_value"
	case http.StatusUnauthorized:
		kind, code = "authentication_error", "invalid_api_key"
	case http.StatusForbidden:
		kind, code = "permission_error", "permission_denied"
	case http.StatusTooManyRequests:
		kind, code = "rate_limit_error", "rate_limit_exceeded"
	case http.StatusServiceUnavailable:
		code = "service_unavailable"
	}
	return openAIError(status, cmp.Or(text, "Service unavailable"), kind, code)
}

func shortened(text string) string {
	const maxCharacters = 500
	if characters := []rune(text); len(characters) > maxCharacters {
		return string(characters[:maxCharacters]) + "...[truncated]"
	}
	return text
}

func hasText(input json.RawMessage) bool {
	if strings.TrimSpace(textOf(input)) != "" {
		return true
	}
	return slices.ContainsFunc(itemsOf(input), func(item json.RawMessage) bool {
		fields, _ := asObject(item)
		content := fields["content"]
		return strings.TrimSpace(textOf(content)) != "" ||
			slices.ContainsFunc(itemsOf(content), func(part json.RawMessage) bool {
				partFields, _ := asObject(part)
				return isTextPart(partFields) && strings.TrimSpace(textOf(partFields["text"])) != ""
			})
	})
}

func isTextPart(part map[string]json.RawMessage) bool {
	kind := textOf(part["type"])
	return kind == "input_text" || kind == "text"
}

// withoutEmptyParts leaves out text parts that have no text. Copilot would refuse
// the whole request because of one.
func withoutEmptyParts(input json.RawMessage) json.RawMessage {
	items := itemsOf(input)
	isChanged := false
	for i, item := range items {
		fields, _ := asObject(item)
		parts := itemsOf(fields["content"])
		count := len(parts)
		parts = slices.DeleteFunc(parts, func(part json.RawMessage) bool {
			partFields, _ := asObject(part)
			_, hasText := asText(partFields["text"])
			return isTextPart(partFields) && !hasText
		})
		if len(parts) < count {
			fields["content"] = encode(parts)
			items[i] = encode(fields)
			isChanged = true
		}
	}
	if !isChanged {
		return input
	}
	return encode(items)
}

func withoutUnsupportedTools(tools json.RawMessage) json.RawMessage {
	return encode(slices.DeleteFunc(itemsOf(tools), func(tool json.RawMessage) bool {
		fields, _ := asObject(tool)
		return textOf(fields["type"]) == "image_generation"
	}))
}
