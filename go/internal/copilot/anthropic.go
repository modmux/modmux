package copilot

import (
	"encoding/json"
	"encoding/json/jsontext"
	jsonv2 "encoding/json/v2"
	"math/rand/v2"
	"strconv"
	"strings"
	"time"
	"unicode/utf16"
)

// Request is a request in the format of Anthropic's Messages API.
type Request struct {
	Model    string    `json:"model"`
	Messages []Message `json:"messages"`
	// System is text or a list of blocks. Copilot gets it unchanged.
	System      json.RawMessage `json:"system,omitempty"`
	MaxTokens   *float64        `json:"max_tokens,omitempty"`
	Temperature *float64        `json:"temperature,omitempty"`
	TopP        *float64        `json:"top_p,omitempty"`
	Tools       []Tool          `json:"tools,omitempty"`
	ToolChoice  *ToolChoice     `json:"tool_choice,omitempty"`
	Stream      bool            `json:"stream,omitempty"`

	// These two are only for models that Copilot has on /responses alone.

	MaxCompletionTokens *float64 `json:"max_completion_tokens,omitempty"` // with reasoning
	ReasoningEffort     string   `json:"reasoning_effort,omitempty"`
}

type Message struct {
	Role    string `json:"role"`
	Content Blocks `json:"content"`
	// isStructured is false for content that was missing or just text.
	isStructured bool
}

// UnmarshalJSONFrom and the one of Blocks read from the decoder, because messages are
// most of a request, and UnmarshalJSON would scan them again at each level.
func (m *Message) UnmarshalJSONFrom(decoder *jsontext.Decoder) error {
	var raw struct {
		Role    string         `json:"role"`
		Content messageContent `json:"content"`
	}
	if err := jsonv2.UnmarshalDecode(decoder, &raw); err != nil {
		return err
	}
	*m = Message{Role: raw.Role, Content: raw.Content.blocks, isStructured: raw.Content.isStructured}
	return nil
}

type messageContent struct {
	blocks       Blocks
	isStructured bool
}

func (c *messageContent) UnmarshalJSONFrom(decoder *jsontext.Decoder) error {
	c.isStructured = decoder.PeekKind() != '"'
	return jsonv2.UnmarshalDecode(decoder, &c.blocks)
}

// Blocks is the content of a message. Content that is only text becomes one block.
type Blocks []Block

func (b *Blocks) UnmarshalJSONFrom(decoder *jsontext.Decoder) error {
	if decoder.PeekKind() != '"' {
		return jsonv2.UnmarshalDecode(decoder, (*[]Block)(b))
	}
	var text string
	if err := jsonv2.UnmarshalDecode(decoder, &text); err != nil {
		return err
	}
	*b = Blocks{{Type: "text", Text: text}}
	return nil
}

// Block is a part of a message. Its type says which other fields it has. Of a type
// that is not known, it has nothing else.
type Block struct {
	Type string `json:"type"`

	Text string `json:"text,omitempty"` // text

	ID    string          `json:"id,omitempty"` // tool_use
	Name  string          `json:"name,omitempty"`
	Input json.RawMessage `json:"input,omitempty"`

	Source *ImageSource `json:"source,omitempty"` // image

	ToolUseID string `json:"tool_use_id,omitempty"` // tool_result
	Content   Blocks `json:"content,omitempty"`
}

func (b *Block) UnmarshalJSON(data []byte) error {
	var kind struct {
		Type string `json:"type"`
	}
	if err := json.Unmarshal(data, &kind); err != nil {
		return err
	}
	switch kind.Type {
	case "text", "tool_use", "tool_result":
		type plainBlock Block // has no UnmarshalJSON
		return json.Unmarshal(data, (*plainBlock)(b))
	case "image":
		var image struct {
			Source *ImageSource `json:"source"`
		}
		_ = json.Unmarshal(data, &image) // Chat models never get the image.
		*b = Block{Type: kind.Type, Source: image.Source}
		return nil
	}
	*b = Block{Type: kind.Type}
	return nil
}

// ImageSource is where an image comes from: "url", or "base64" with a media type.
type ImageSource struct {
	Type      string `json:"type"`
	MediaType string `json:"media_type,omitempty"`
	Data      string `json:"data,omitempty"`
	URL       string `json:"url,omitempty"`
}

// url returns "" for a source that Copilot cannot use, such as an uploaded file.
func (s ImageSource) url() string {
	switch s.Type {
	case "url":
		return s.URL
	case "base64":
		return "data:" + s.MediaType + ";base64," + s.Data
	}
	return ""
}

func (b Blocks) texts() []string {
	var texts []string
	for _, block := range b {
		if block.Type == "text" {
			texts = append(texts, block.Text)
		}
	}
	return texts
}

type Tool struct {
	Name        string          `json:"name"`
	Description string          `json:"description,omitempty"`
	InputSchema json.RawMessage `json:"input_schema,omitempty"`
}

type ToolChoice struct {
	Type string `json:"type"` // auto, any, none or tool
	Name string `json:"name,omitempty"`
}

// Response is an answer in the format of Anthropic's Messages API.
type Response struct {
	ID           string  `json:"id"`
	Type         string  `json:"type"`
	Role         string  `json:"role"`
	Content      []Block `json:"content"`
	Model        string  `json:"model"`
	StopReason   *string `json:"stop_reason"`
	StopSequence *string `json:"stop_sequence"`
	Usage        Usage   `json:"usage"`
}

type Usage struct {
	InputTokens              int `json:"input_tokens"`
	OutputTokens             int `json:"output_tokens"`
	CacheReadInputTokens     int `json:"cache_read_input_tokens"`
	CacheCreationInputTokens int `json:"cache_creation_input_tokens"`
}

// Event is a part of a streamed answer. Its type says which other fields it has.
type Event struct {
	Type         string        `json:"type"`
	Message      *EventMessage `json:"message,omitempty"`       // message_start
	Index        *int          `json:"index,omitempty"`         // content_block_…
	ContentBlock *Block        `json:"content_block,omitempty"` // content_block_start
	Usage        *Usage        `json:"usage,omitempty"`         // message_delta
	Delta        *Delta        `json:"delta,omitempty"`         // …_delta
}

type EventMessage struct {
	ID    string `json:"id"`
	Type  string `json:"type"`
	Role  string `json:"role"`
	Model string `json:"model"`
	Usage Usage  `json:"usage"`
}

type Delta struct {
	Type        string `json:"type"`
	Text        string `json:"text,omitempty"`         // text_delta
	PartialJSON string `json:"partial_json,omitempty"` // input_json_delta
	StopReason  string `json:"stop_reason,omitempty"`  // stop_reason
}

// NewMessageID returns a made-up ID in the form that Anthropic uses.
func NewMessageID() string {
	random := make([]byte, 9)
	for i := range random {
		random[i] = "0123456789abcdefghijklmnopqrstuvwxyz"[rand.IntN(36)]
	}
	return "msg_" + strconv.FormatInt(time.Now().UnixMilli(), 10) + "_" + string(random)
}

// CountTokens estimates how many tokens the request has, without asking Copilot.
func CountTokens(request Request) int {
	var parts []string
	if system := systemText(request.System); system != "" {
		parts = append(parts, "System: "+system)
	}
	for _, message := range request.Messages {
		label := "Assistant"
		if message.Role == "user" {
			label = "User"
		}
		if text := strings.Join(message.Content.texts(), " "); text != "" {
			parts = append(parts, label+": "+text)
		}
	}
	return estimateTokens(strings.Join(parts, "\n\n"))
}

// estimateInputTokens gives the number for the start of a stream, before Copilot
// sends the real one.
func estimateInputTokens(request Request) int {
	var parts []string
	if system := systemText(request.System); system != "" {
		parts = append(parts, system)
	}
	for _, message := range request.Messages {
		parts = append(parts, message.Content.texts()...)
	}
	return estimateTokens(strings.Join(parts, "\n\n"))
}

func systemText(system json.RawMessage) string {
	return strings.Join(systemBlocks(system).texts(), "\n")
}

func systemBlocks(system json.RawMessage) Blocks {
	var blocks Blocks
	if len(system) == 0 || json.Unmarshal(system, &blocks) != nil {
		return nil
	}
	return blocks
}

func estimateTokens(text string) int {
	const charactersPerToken = 4
	characters := 0
	for _, r := range text {
		characters += max(utf16.RuneLen(r), 1)
	}
	return (characters + charactersPerToken - 1) / charactersPerToken
}
