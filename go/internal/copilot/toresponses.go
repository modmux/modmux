package copilot

import (
	"cmp"
	"encoding/json"
	"strings"
)

// responsesRequest is a chat in the format of OpenAI's Responses API, for models that
// Copilot offers only there. It has no temperature and top_p, which OpenAI refuses while
// a model reasons.
type responsesRequest struct {
	Model           string          `json:"model"`
	Instructions    string          `json:"instructions,omitempty"`
	Input           []any           `json:"input"` // inputMessage, functionCall or functionOutput
	Stream          bool            `json:"stream"`
	Store           bool            `json:"store"` // false
	MaxOutputTokens *float64        `json:"max_output_tokens,omitempty"`
	Reasoning       *reasoning      `json:"reasoning,omitempty"`
	Tools           []responsesTool `json:"tools,omitempty"`
	ToolChoice      any             `json:"tool_choice,omitempty"`
}

type reasoning struct {
	Effort string `json:"effort"`
}

type inputMessage struct {
	Type    string `json:"type"` // "message"
	Role    string `json:"role"`
	Content any    `json:"content"` // text, or []inputPart with an image
}

type functionCall struct {
	Type      string `json:"type"` // "function_call"
	CallID    string `json:"call_id"`
	Name      string `json:"name"`
	Arguments string `json:"arguments"`
}

type functionOutput struct {
	Type   string `json:"type"` // "function_call_output"
	CallID string `json:"call_id"`
	Output any    `json:"output"` // text, or []inputPart with an image
}

type inputPart struct {
	Type     string `json:"type"` // "input_text" or "input_image"
	Text     string `json:"text,omitempty"`
	ImageURL string `json:"image_url,omitempty"`
	Detail   string `json:"detail,omitempty"`
}

type responsesTool struct {
	Type        string          `json:"type"` // "function"
	Name        string          `json:"name"`
	Description string          `json:"description,omitempty"`
	Parameters  json.RawMessage `json:"parameters"`
	// Strict is always false. Without it, the API can make optional parameters required.
	Strict bool `json:"strict"`
}

// minOutputTokens is the lowest limit that the Responses API accepts.
const minOutputTokens = 16

// toResponsesRequest leaves the model for the caller to choose.
func toResponsesRequest(request Request, stream bool) responsesRequest {
	translated := responsesRequest{
		Instructions: joinTexts(toInputParts(systemBlocks(request.System))),
		Input:        []any{},
		Stream:       stream,
	}
	for _, message := range request.Messages {
		translated.Input = append(translated.Input, toInputItems(message)...)
	}
	// The API needs an input, so a chat with only system text sends it as that.
	if len(translated.Input) == 0 && translated.Instructions != "" {
		translated.Input = []any{inputMessage{"message", "developer", translated.Instructions}}
		translated.Instructions = ""
	}
	if limit := cmp.Or(request.MaxCompletionTokens, request.MaxTokens); limit != nil {
		translated.MaxOutputTokens = new(max(*limit, minOutputTokens))
	}
	if request.ReasoningEffort != "" {
		translated.Reasoning = &reasoning{request.ReasoningEffort}
	}
	for _, tool := range request.Tools {
		if tool.Name != "" {
			translated.Tools = append(translated.Tools, toResponsesTool(tool))
		}
	}
	if choice := request.ToolChoice; choice != nil && (len(translated.Tools) > 0 || choice.Type != "none") {
		translated.ToolChoice = toResponsesToolChoice(*choice)
	}
	return translated
}

func toResponsesTool(tool Tool) responsesTool {
	parameters := tool.InputSchema
	if len(parameters) == 0 || string(parameters) == "null" {
		parameters = json.RawMessage(`{"type":"object","properties":{}}`)
	}
	return responsesTool{Type: "function", Name: tool.Name, Description: tool.Description, Parameters: parameters}
}

func toResponsesToolChoice(choice ToolChoice) any {
	switch choice.Type {
	case "any":
		return "required"
	case "tool":
		return map[string]string{"type": "function", "name": choice.Name}
	}
	return choice.Type
}

// toInputItems keeps the order of text, tool calls and tool results.
func toInputItems(message Message) []any {
	var items []any
	var unsent Blocks
	sendMessage := func() {
		if parts := toInputParts(unsent); len(parts) > 0 {
			content := any(joinTexts(parts))
			if message.Role == "user" && hasImage(parts) {
				content = parts
			}
			items = append(items, inputMessage{"message", message.Role, content})
		}
		unsent = nil
	}
	for _, block := range message.Content {
		switch block.Type {
		case "text", "image":
			unsent = append(unsent, block)
		case "tool_use":
			sendMessage()
			arguments := compactJSON(block.Input)
			if arguments == "" || arguments == "null" {
				arguments = "{}"
			}
			items = append(items, functionCall{"function_call", block.ID, block.Name, arguments})
		case "tool_result":
			sendMessage()
			parts := toInputParts(block.Content)
			output := any(joinTexts(parts))
			if hasImage(parts) {
				output = parts
			}
			items = append(items, functionOutput{"function_call_output", block.ToolUseID, output})
		}
	}
	sendMessage()
	return items
}

func toInputParts(blocks Blocks) []inputPart {
	var parts []inputPart
	for _, block := range blocks {
		if block.Type == "text" && block.Text != "" {
			parts = append(parts, inputPart{Type: "input_text", Text: block.Text})
		}
		if block.Type == "image" && block.Source != nil {
			if url := block.Source.url(); url != "" {
				parts = append(parts, inputPart{Type: "input_image", ImageURL: url, Detail: "auto"})
			}
		}
	}
	return parts
}

func joinTexts(parts []inputPart) string {
	var texts []string
	for _, part := range parts {
		if part.Type == "input_text" {
			texts = append(texts, part.Text)
		}
	}
	return strings.Join(texts, "\n")
}

func hasImage(parts []inputPart) bool {
	for _, part := range parts {
		if part.Type == "input_image" {
			return true
		}
	}
	return false
}

func (r responsesRequest) hasImage() bool {
	for _, item := range r.Input {
		var content any
		switch item := item.(type) {
		case inputMessage:
			content = item.Content
		case functionOutput:
			content = item.Output
		}
		// Content without an image is text.
		if _, isList := content.([]inputPart); isList {
			return true
		}
	}
	return false
}
