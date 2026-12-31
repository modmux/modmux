package copilot

import (
	"bytes"
	"encoding/json"
	"strings"
)

type chatRequest struct {
	Model         string         `json:"model"`
	Messages      []chatMessage  `json:"messages"`
	MaxTokens     float64        `json:"max_tokens"`
	Stream        bool           `json:"stream"`
	StreamOptions *streamOptions `json:"stream_options,omitempty"`
	Temperature   *float64       `json:"temperature,omitempty"`
	TopP          *float64       `json:"top_p,omitempty"`
	Tools         []chatTool     `json:"tools,omitzero"`
	ToolChoice    any            `json:"tool_choice,omitempty"`
}

type streamOptions struct {
	IncludeUsage bool `json:"include_usage"`
}

type chatMessage struct {
	Role       string     `json:"role"`
	Content    any        `json:"content"` // text, blocks from the client, or nil
	ToolCalls  []toolCall `json:"tool_calls,omitempty"`
	ToolCallID string     `json:"tool_call_id,omitempty"`
}

type toolCall struct {
	ID       string           `json:"id"`
	Type     string           `json:"type"`
	Function toolCallFunction `json:"function"`
}

type toolCallFunction struct {
	Name      string `json:"name"`
	Arguments string `json:"arguments"`
}

type chatTool struct {
	Type     string           `json:"type"`
	Function chatToolFunction `json:"function"`
}

type chatToolFunction struct {
	Name        string          `json:"name"`
	Description string          `json:"description,omitempty"`
	Parameters  json.RawMessage `json:"parameters,omitempty"`
}

type chatResponse struct {
	Choices []struct {
		Message struct {
			Content   string     `json:"content"`
			ToolCalls []toolCall `json:"tool_calls"`
		} `json:"message"`
		FinishReason string `json:"finish_reason"`
	} `json:"choices"`
	Usage *chatUsage `json:"usage"`
}

type chatUsage struct {
	PromptTokens     int `json:"prompt_tokens"`
	CompletionTokens int `json:"completion_tokens"`
}

type chatChunk struct {
	// Choices is nil only if Copilot sent something else than a part of the answer.
	Choices []struct {
		Delta struct {
			Content   string          `json:"content"`
			ToolCalls []toolCallDelta `json:"tool_calls"`
		} `json:"delta"`
		FinishReason string `json:"finish_reason"`
	} `json:"choices"`
	Usage *chatUsage `json:"usage"`
}

type toolCallDelta struct {
	Index    int    `json:"index"`
	ID       string `json:"id"`
	Function struct {
		Name      string `json:"name"`
		Arguments string `json:"arguments"`
	} `json:"function"`
}

const defaultMaxTokens = 4096

func toChatRequest(request Request, stream bool) chatRequest {
	chat := chatRequest{
		Messages:    toChatMessages(request),
		MaxTokens:   defaultMaxTokens,
		Stream:      stream,
		Temperature: request.Temperature,
		TopP:        request.TopP,
	}
	if request.MaxTokens != nil {
		chat.MaxTokens = *request.MaxTokens
	}
	if stream {
		chat.StreamOptions = &streamOptions{IncludeUsage: true}
	}
	if len(request.Tools) > 0 {
		chat.Tools = toChatTools(request.Tools)
	}
	if choice := request.ToolChoice; choice != nil {
		// OpenAI's API refuses a tool_choice in a request without tools.
		isRedundantNone := choice.Type == "none" && len(request.Tools) == 0
		if !isRedundantNone {
			chat.ToolChoice = toChatToolChoice(*choice)
		}
	}
	return chat
}

func toChatMessages(request Request) []chatMessage {
	messages := []chatMessage{}
	if hasSystem(request.System) {
		messages = append(messages, chatMessage{Role: "system", Content: request.System})
	}
	for _, message := range request.Messages {
		if message.Role == "assistant" {
			messages = append(messages, toAssistantMessage(message.Content))
		} else {
			messages = append(messages, toOtherMessages(message)...)
		}
	}
	return messages
}

func hasSystem(system json.RawMessage) bool {
	text := string(bytes.TrimSpace(system))
	return text != "" && text != "null" && text != `""`
}

func toAssistantMessage(blocks Blocks) chatMessage {
	message := chatMessage{Role: "assistant"}
	if texts := blocks.texts(); len(texts) > 0 {
		message.Content = strings.Join(texts, "\n")
	}
	for _, block := range blocks {
		if block.Type == "tool_use" {
			message.ToolCalls = append(message.ToolCalls, toolCall{
				ID:       block.ID,
				Type:     "function",
				Function: toolCallFunction{Name: block.Name, Arguments: compactJSON(block.Input)},
			})
		}
	}
	return message
}

// toOtherMessages puts the results of tools before the text, as OpenAI's API needs. It
// keeps roles such as "system" only for content that is just text.
func toOtherMessages(message Message) []chatMessage {
	var messages []chatMessage
	for _, block := range message.Content {
		if block.Type == "tool_result" {
			messages = append(messages, chatMessage{
				Role:       "tool",
				ToolCallID: block.ToolUseID,
				Content:    strings.Join(block.Content.texts(), "\n"),
			})
		}
	}
	if texts := message.Content.texts(); len(texts) > 0 {
		role := message.Role
		if message.isStructured {
			role = "user"
		}
		messages = append(messages, chatMessage{Role: role, Content: strings.Join(texts, "\n")})
	}
	return messages
}

func compactJSON(value json.RawMessage) string {
	var buffer bytes.Buffer
	if json.Compact(&buffer, value) != nil {
		return ""
	}
	return buffer.String()
}

func toChatTools(tools []Tool) []chatTool {
	chatTools := []chatTool{}
	for _, tool := range tools {
		if tool.Name == "" {
			continue
		}
		chatTools = append(chatTools, chatTool{Type: "function", Function: chatToolFunction{
			Name:        tool.Name,
			Description: tool.Description,
			Parameters:  tool.InputSchema,
		}})
	}
	return chatTools
}

func toChatToolChoice(choice ToolChoice) any {
	switch choice.Type {
	case "auto", "none":
		return choice.Type
	case "any":
		return "required"
	}
	return map[string]any{"type": "function", "function": map[string]string{"name": choice.Name}}
}

// toStopReason returns "" for a reason that Anthropic's API does not have.
func toStopReason(finishReason string) string {
	switch finishReason {
	case "stop":
		return "end_turn"
	case "length":
		return "max_tokens"
	case "tool_calls":
		return "tool_use"
	}
	return ""
}
