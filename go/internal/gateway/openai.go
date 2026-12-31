package gateway

import (
	"encoding/json"
	"errors"
	"fmt"
	"math/rand/v2"
	"regexp"
	"strings"
	"time"

	"github.com/modmux/modmux/go/internal/copilot"
)

// chatRequest is a request in the format of OpenAI's Chat Completions API.
type chatRequest struct {
	Messages  []chatMessage `json:"messages"`
	MaxTokens *float64      `json:"max_tokens"`
	// MaxCompletionTokens and Effort are only for models that Copilot has on /responses
	// alone.
	MaxCompletionTokens *float64        `json:"max_completion_tokens"`
	Effort              string          `json:"reasoning_effort"`
	Temperature         *float64        `json:"temperature"`
	TopP                *float64        `json:"top_p"`
	Stream              bool            `json:"stream"`
	Tools               []chatTool      `json:"tools"`
	ToolChoice          json.RawMessage `json:"tool_choice"`
	StreamOptions       json.RawMessage `json:"stream_options"`
}

// includesUsage ignores options that have another type.
func (r chatRequest) includesUsage() bool {
	options, _ := asObject(r.StreamOptions)
	return string(options["include_usage"]) == "true"
}

type chatMessage struct {
	Role       string      `json:"role"`
	Content    chatContent `json:"content"`
	ToolCallID string      `json:"tool_call_id"`
	ToolCalls  []toolCall  `json:"tool_calls"`
}

type toolCall struct {
	ID       string            `json:"id"`
	Type     string            `json:"type"`
	Function *toolCallFunction `json:"function"`
}

type toolCallFunction struct {
	Name      string `json:"name"`
	Arguments string `json:"arguments"`
}

type chatTool struct {
	Function *struct {
		Name        string          `json:"name"`
		Description string          `json:"description"`
		Parameters  json.RawMessage `json:"parameters"`
	} `json:"function"`
}

// chatContent is text or a list of parts. Only text and images are kept.
type chatContent struct {
	parts  copilot.Blocks
	isList bool
}

func (c *chatContent) UnmarshalJSON(data []byte) error {
	if text, isText := asText(data); isText {
		c.parts = textBlocks(text)
		return nil
	}
	var parts []struct {
		Type    string          `json:"type"`
		Text    *string         `json:"text"`
		Refusal *string         `json:"refusal"`
		Image   json.RawMessage `json:"image_url"`
	}
	if err := json.Unmarshal(data, &parts); err != nil {
		return err
	}
	c.isList = parts != nil
	for _, part := range parts {
		switch {
		case part.Type == "text" && part.Text != nil:
			c.parts = append(c.parts, textBlocks(*part.Text)...)
		case part.Type == "refusal" && part.Refusal != nil:
			c.parts = append(c.parts, textBlocks(*part.Refusal)...)
		case part.Type == "image_url":
			image, _ := asObject(part.Image)
			if url := textOf(image["url"]); url != "" {
				c.parts = append(c.parts, copilot.Block{Type: "image", Source: toImageSource(url)})
			}
		}
	}
	return nil
}

func (c chatContent) blocks() copilot.Blocks {
	if !c.isList && len(c.parts) == 0 {
		return textBlocks("")
	}
	return c.parts
}

var inlineImage = regexp.MustCompile(`^data:([^;,]+);base64,`)

func toImageSource(url string) *copilot.ImageSource {
	inline := inlineImage.FindStringSubmatch(url)
	if inline == nil {
		return &copilot.ImageSource{Type: "url", URL: url}
	}
	return &copilot.ImageSource{Type: "base64", MediaType: inline[1], Data: url[len(inline[0]):]}
}

func (c chatContent) nonEmptyTexts() []string {
	var texts []string
	for _, part := range c.parts {
		if part.Type == "text" && part.Text != "" {
			texts = append(texts, part.Text)
		}
	}
	return texts
}

func textBlocks(texts ...string) copilot.Blocks {
	blocks := make(copilot.Blocks, len(texts))
	for i, text := range texts {
		blocks[i] = copilot.Block{Type: "text", Text: text}
	}
	return blocks
}

// toAnthropic leaves the model for the caller to choose.
func (r chatRequest) toAnthropic() (copilot.Request, error) {
	request := copilot.Request{
		MaxTokens:           r.MaxTokens,
		MaxCompletionTokens: r.MaxCompletionTokens,
		ReasoningEffort:     r.Effort,
		Temperature:         r.Temperature,
		TopP:                r.TopP,
		Stream:              r.Stream,
	}
	var system []string
	for _, message := range r.Messages {
		if message.Role == "system" || message.Role == "developer" {
			system = append(system, message.Content.nonEmptyTexts()...)
			continue
		}
		translated, isKnown, err := message.toAnthropic()
		if err != nil {
			return request, err
		}
		if isKnown {
			request.Messages = append(request.Messages, translated)
		}
	}
	if len(system) > 0 {
		request.System = encode(strings.Join(system, "\n"))
	}
	for _, tool := range r.Tools {
		if tool.Function == nil {
			return request, errors.New("each entry of tools must have a function")
		}
		request.Tools = append(request.Tools, copilot.Tool{
			Name:        tool.Function.Name,
			Description: tool.Function.Description,
			InputSchema: toInputSchema(tool.Function.Parameters),
		})
	}
	var err error
	request.ToolChoice, err = toToolChoice(r.ToolChoice)
	return request, err
}

// toAnthropic returns false for a role that modmux does not know.
func (m chatMessage) toAnthropic() (message copilot.Message, isKnown bool, err error) {
	switch {
	case m.Role == "user":
		return copilot.Message{Role: "user", Content: m.Content.blocks()}, true, nil
	case m.Role == "tool" && m.ToolCallID != "":
		return copilot.Message{Role: "user", Content: copilot.Blocks{{
			Type:      "tool_result",
			ToolUseID: m.ToolCallID,
			Content:   m.Content.blocks(),
		}}}, true, nil
	case m.Role != "assistant":
		return message, false, nil
	}
	blocks := textBlocks(m.Content.nonEmptyTexts()...)
	for _, call := range m.ToolCalls {
		if call.Function == nil {
			return message, false, errors.New("each entry of tool_calls must have a function")
		}
		blocks = append(blocks, copilot.Block{
			Type:  "tool_use",
			ID:    call.ID,
			Name:  call.Function.Name,
			Input: copilot.ToolInput(call.Function.Arguments),
		})
	}
	if len(blocks) == 0 {
		blocks = textBlocks("")
	}
	return copilot.Message{Role: "assistant", Content: blocks}, true, nil
}

func toInputSchema(parameters json.RawMessage) json.RawMessage {
	var fields map[string]json.RawMessage
	if json.Unmarshal(parameters, &fields) != nil || fields == nil {
		return json.RawMessage(`{"type":"object","properties":{}}`)
	}
	if textOf(fields["type"]) == "object" {
		return parameters
	}
	return encode(map[string]any{"type": "object", "properties": parameters})
}

func toToolChoice(choice json.RawMessage) (*copilot.ToolChoice, error) {
	text, isText := asText(choice)
	switch {
	case len(choice) == 0 || string(choice) == "null" || isText && text == "":
		return nil, nil
	case text == "none" || text == "auto":
		return &copilot.ToolChoice{Type: text}, nil
	case text == "required":
		return &copilot.ToolChoice{Type: "any"}, nil
	}
	var named struct {
		Function *struct {
			Name string `json:"name"`
		} `json:"function"`
	}
	if json.Unmarshal(choice, &named) != nil || named.Function == nil {
		return nil, errors.New(`tool_choice must be "none", "auto", "required" or a function`)
	}
	return &copilot.ToolChoice{Type: "tool", Name: named.Function.Name}, nil
}

type chatCompletion struct {
	ID      string             `json:"id"`
	Object  string             `json:"object"` // "chat.completion"
	Created int64              `json:"created"`
	Model   string             `json:"model"`
	Choices []completionChoice `json:"choices"`
	Usage   chatUsage          `json:"usage"`
}

type completionChoice struct {
	Index        int           `json:"index"`
	Message      answerMessage `json:"message"`
	FinishReason *string       `json:"finish_reason"`
}

type answerMessage struct {
	Role      string     `json:"role"`
	Content   *string    `json:"content"` // nil if the answer has no text
	ToolCalls []toolCall `json:"tool_calls,omitempty"`
}

type chatUsage struct {
	PromptTokens     int `json:"prompt_tokens"`
	CompletionTokens int `json:"completion_tokens"`
	TotalTokens      int `json:"total_tokens"`
	PromptDetails    struct {
		CachedTokens int `json:"cached_tokens"`
	} `json:"prompt_tokens_details"`
	CompletionDetails struct {
		ReasoningTokens int `json:"reasoning_tokens"`
	} `json:"completion_tokens_details"`
}

func toChatUsage(usage copilot.Usage) chatUsage {
	return chatUsage{
		PromptTokens:     usage.InputTokens,
		CompletionTokens: usage.OutputTokens,
		TotalTokens:      usage.InputTokens + usage.OutputTokens,
	}
}

func toChatCompletion(response *copilot.Response) chatCompletion {
	message := answerMessage{Role: "assistant"}
	var text strings.Builder
	for _, block := range response.Content {
		switch block.Type {
		case "text":
			text.WriteString(block.Text)
		case "tool_use":
			arguments := string(encode(block.Input))
			if arguments == "null" {
				arguments = "{}"
			}
			message.ToolCalls = append(message.ToolCalls, toolCall{
				ID:       block.ID,
				Type:     "function",
				Function: &toolCallFunction{Name: block.Name, Arguments: arguments},
			})
		}
	}
	if text.Len() > 0 {
		message.Content = new(text.String())
	}
	var finishReason *string
	if response.StopReason != nil {
		finishReason = toFinishReason(*response.StopReason)
	}
	return chatCompletion{
		ID:      "chatcmpl-" + response.ID,
		Object:  "chat.completion",
		Created: time.Now().Unix(),
		Model:   response.Model,
		Choices: []completionChoice{{Message: message, FinishReason: finishReason}},
		Usage:   toChatUsage(response.Usage),
	}
}

// toFinishReason returns nil for a reason that OpenAI's API does not have.
func toFinishReason(stopReason string) *string {
	switch stopReason {
	case "end_turn":
		return new("stop")
	case "max_tokens":
		return new("length")
	case "tool_use":
		return new("tool_calls")
	case "refusal":
		return new("content_filter")
	}
	return nil
}

type chatChunk struct {
	ID      string        `json:"id"`
	Object  string        `json:"object"` // "chat.completion.chunk"
	Created int64         `json:"created"`
	Model   string        `json:"model"`
	Choices []chunkChoice `json:"choices"`
	Usage   *chatUsage    `json:"usage,omitempty"`
}

type chunkChoice struct {
	Index        int        `json:"index"`
	Delta        chunkDelta `json:"delta"`
	FinishReason *string    `json:"finish_reason"`
}

type chunkDelta struct {
	Role      string          `json:"role,omitempty"`
	Content   *string         `json:"content,omitempty"`
	ToolCalls []toolCallDelta `json:"tool_calls,omitempty"`
}

type toolCallDelta struct {
	Index    int                   `json:"index"`
	ID       string                `json:"id,omitempty"`
	Type     string                `json:"type,omitempty"`
	Function toolCallFunctionDelta `json:"function"`
}

type toolCallFunctionDelta struct {
	Name      string `json:"name,omitempty"`
	Arguments string `json:"arguments"`
}

// chunkStream turns the events of one answer into OpenAI's chunks.
type chunkStream struct {
	id           string
	model        string
	includeUsage bool
	// toolCalls has the number of a tool call by the index of its block.
	toolCalls map[int]int
}

func newChunkStream(model string, includeUsage bool) *chunkStream {
	return &chunkStream{
		id:           fmt.Sprintf("chatcmpl-msg_modmux_%012x", rand.Uint64N(1<<48)),
		model:        model,
		includeUsage: includeUsage,
		toolCalls:    map[int]int{},
	}
}

// translate returns nothing for an event that OpenAI's API does not have.
func (s *chunkStream) translate(event copilot.Event) []byte {
	switch event.Type {
	case "message_start":
		return s.chunk(chunkDelta{Role: "assistant", Content: new("")}, nil)
	case "content_block_start":
		if event.ContentBlock.Type != "tool_use" {
			return nil
		}
		number := len(s.toolCalls)
		s.toolCalls[*event.Index] = number
		return s.chunk(chunkDelta{ToolCalls: []toolCallDelta{{
			Index:    number,
			ID:       event.ContentBlock.ID,
			Type:     "function",
			Function: toolCallFunctionDelta{Name: event.ContentBlock.Name},
		}}}, nil)
	case "content_block_delta":
		if event.Delta.Type == "text_delta" {
			return s.chunk(chunkDelta{Content: &event.Delta.Text}, nil)
		}
		return s.chunk(chunkDelta{ToolCalls: []toolCallDelta{{
			Index:    s.toolCalls[*event.Index],
			Function: toolCallFunctionDelta{Arguments: event.Delta.PartialJSON},
		}}}, nil)
	case "message_delta":
		if event.Delta.StopReason == "" {
			return nil
		}
		data := s.chunk(chunkDelta{}, toFinishReason(event.Delta.StopReason))
		if s.includeUsage && event.Usage != nil {
			last := s.newChunk()
			last.Usage = new(toChatUsage(*event.Usage))
			data = append(data, toData(last)...)
		}
		return data
	case "message_stop":
		return []byte("data: [DONE]\n\n")
	}
	return nil
}

func (s *chunkStream) chunk(delta chunkDelta, finishReason *string) []byte {
	chunk := s.newChunk()
	chunk.Choices = append(chunk.Choices, chunkChoice{Delta: delta, FinishReason: finishReason})
	return toData(chunk)
}

func (s *chunkStream) newChunk() chatChunk {
	return chatChunk{
		ID:      s.id,
		Object:  "chat.completion.chunk",
		Created: time.Now().Unix(),
		Model:   s.model,
		Choices: []chunkChoice{},
	}
}
