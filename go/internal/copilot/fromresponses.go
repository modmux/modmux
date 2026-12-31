package copilot

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
)

// responsesAnswer is an answer in the format of OpenAI's Responses API.
type responsesAnswer struct {
	Status string       `json:"status"`
	Output []outputItem `json:"output"`
	Usage  struct {
		InputTokens  int `json:"input_tokens"`
		OutputTokens int `json:"output_tokens"`
	} `json:"usage"`
	Error             responsesError `json:"error"`
	IncompleteDetails struct {
		Reason string `json:"reason"`
	} `json:"incomplete_details"`
}

type outputItem struct {
	Type    string `json:"type"` // "message", "function_call", "reasoning"…
	Status  string `json:"status"`
	Content []struct {
		Text    *string `json:"text"`
		Refusal string  `json:"refusal"`
	} `json:"content"`
	CallID    string `json:"call_id"`
	Name      string `json:"name"`
	Arguments string `json:"arguments"`
}

func (a responsesAnswer) usage() Usage {
	return Usage{InputTokens: a.Usage.InputTokens, OutputTokens: a.Usage.OutputTokens}
}

func (a responsesAnswer) stopReason(hasToolCall bool) string {
	switch {
	case a.Status == "incomplete" && a.IncompleteDetails.Reason == "content_filter":
		return "refusal"
	// Every other reason also means that the answer was cut off.
	case a.Status == "incomplete":
		return "max_tokens"
	case hasToolCall:
		return "tool_use"
	}
	return "end_turn"
}

// addTo fails with a *Failure if the answer failed.
func (a responsesAnswer) addTo(response *Response) error {
	if a.Status != "completed" && a.Status != "incomplete" {
		return a.Error.failure()
	}
	hasToolCall := false
	for _, item := range a.Output {
		switch {
		case item.Type == "message":
			for _, part := range item.Content {
				text := part.Refusal
				if part.Text != nil {
					text = *part.Text
				}
				if text != "" {
					response.Content = append(response.Content, Block{Type: "text", Text: text})
				}
			}
		// The arguments of a call that was cut off cannot be used.
		case item.Type == "function_call" && item.Status != "incomplete":
			hasToolCall = true
			response.Content = append(response.Content, Block{
				Type:  "tool_use",
				ID:    item.CallID,
				Name:  item.Name,
				Input: item.input(),
			})
		}
	}
	response.StopReason = new(a.stopReason(hasToolCall))
	response.Usage = a.usage()
	return nil
}

func (i outputItem) input() json.RawMessage {
	if strings.TrimSpace(i.Arguments) == "" {
		return json.RawMessage("{}")
	}
	return ToolInput(i.Arguments)
}

// responsesEvent is a part of a streamed answer. Its type says which fields it has.
type responsesEvent struct {
	Type         string          `json:"type"`
	OutputIndex  int             `json:"output_index"`
	ContentIndex int             `json:"content_index"`
	Delta        string          `json:"delta"`
	Text         string          `json:"text"`
	Refusal      string          `json:"refusal"`
	Item         outputItem      `json:"item"`
	Response     responsesAnswer `json:"response"`
	// An error event has its code and message here, or nested in error.
	responsesError
	Error *responsesError `json:"error"`
}

// blockPosition says where a block is in Copilot's answer. Copilot can change an item's
// ID on every event.
type blockPosition struct{ output, content int }

// toolCallContent is the content of a blockPosition for a tool call.
const toolCallContent = -1

type openBlock struct {
	index      int
	hasContent bool
	isClosed   bool
}

// responsesStream turns the lines of one streamed answer into Anthropic's events.
type responsesStream struct {
	model       string
	estimate    int // of the tokens in the request
	blocks      map[blockPosition]*openBlock
	inOrder     []*openBlock
	hasToolCall bool
}

func newResponsesStream(request Request) *responsesStream {
	return &responsesStream{
		model:    request.Model,
		estimate: estimateInputTokens(request),
		blocks:   map[blockPosition]*openBlock{},
	}
}

func (s *responsesStream) start() []Event { return []Event{messageStart(s.model, s.estimate)} }

func (s *responsesStream) translate(line string) ([]Event, error) {
	data, isData := strings.CutPrefix(line, "data:")
	if !isData {
		return nil, nil
	}
	var event responsesEvent
	err := json.Unmarshal([]byte(data), &event)
	// Events that nobody needs can have other types in the same fields.
	if wrongType := new(json.UnmarshalTypeError); err != nil && !errors.As(err, &wrongType) {
		return nil, nil
	}

	text := blockPosition{event.OutputIndex, event.ContentIndex}
	toolCall := blockPosition{event.OutputIndex, toolCallContent}
	switch event.Type {
	case "response.output_text.delta", "response.refusal.delta":
		return s.addText(text, event.Delta), nil
	case "response.output_text.done":
		return s.finishText(text, event.Text), nil
	case "response.refusal.done":
		return s.finishText(text, event.Refusal), nil
	case "response.output_item.added":
		if event.Item.Type == "function_call" {
			return s.openToolCall(toolCall, event.Item), nil
		}
	case "response.function_call_arguments.delta":
		return s.addArguments(toolCall, event.Delta), nil
	case "response.output_item.done":
		if event.Item.Type == "function_call" {
			return s.finishToolCall(toolCall, event.Item), nil
		}
	case "response.completed", "response.incomplete":
		event.Response.Status = strings.TrimPrefix(event.Type, "response.")
		return s.finish(event.Response), io.EOF
	case "response.failed", "response.cancelled":
		return nil, event.Response.Error.failure()
	case "error":
		if event.Error != nil {
			return nil, event.Error.failure()
		}
		return nil, event.responsesError.failure()
	}
	return nil, nil
}

func (s *responsesStream) end() ([]Event, error) {
	return nil, &Failure{Status: http.StatusBadGateway, Message: "GitHub Copilot's answer ended before it was complete."}
}

func (s *responsesStream) finish(answer responsesAnswer) []Event {
	var events []Event
	for _, block := range s.inOrder {
		events = append(events, block.close()...)
	}
	return append(events, finalEvents(answer.usage(), answer.stopReason(s.hasToolCall))...)
}

func (s *responsesStream) open(at blockPosition, content Block) []Event {
	if s.blocks[at] != nil {
		return nil
	}
	block := &openBlock{index: len(s.inOrder)}
	s.blocks[at] = block
	s.inOrder = append(s.inOrder, block)
	return []Event{{Type: "content_block_start", Index: &block.index, ContentBlock: &content}}
}

func (b *openBlock) add(delta Delta) Event {
	b.hasContent = true
	return Event{Type: "content_block_delta", Index: &b.index, Delta: &delta}
}

func (b *openBlock) close() []Event {
	if b.isClosed {
		return nil
	}
	b.isClosed = true
	return []Event{{Type: "content_block_stop", Index: &b.index}}
}

func (s *responsesStream) addText(at blockPosition, text string) []Event {
	if text == "" {
		return nil
	}
	events := s.open(at, Block{Type: "text"})
	return append(events, s.blocks[at].add(Delta{Type: "text_delta", Text: text}))
}

// finishText adds the whole text if no part of it came before.
func (s *responsesStream) finishText(at blockPosition, text string) []Event {
	var events []Event
	if s.blocks[at] == nil {
		events = s.addText(at, text)
	}
	if block := s.blocks[at]; block != nil {
		events = append(events, block.close()...)
	}
	return events
}

func (s *responsesStream) openToolCall(at blockPosition, item outputItem) []Event {
	s.hasToolCall = true
	return s.open(at, Block{Type: "tool_use", ID: item.CallID, Name: item.Name, Input: json.RawMessage("{}")})
}

func (s *responsesStream) addArguments(at blockPosition, arguments string) []Event {
	block := s.blocks[at]
	if block == nil || arguments == "" {
		return nil
	}
	return []Event{block.add(Delta{Type: "input_json_delta", PartialJSON: arguments})}
}

// finishToolCall adds the whole arguments if no part of them came before.
func (s *responsesStream) finishToolCall(at blockPosition, item outputItem) []Event {
	events := s.openToolCall(at, item)
	block := s.blocks[at]
	if !block.hasContent {
		events = append(events, s.addArguments(at, item.Arguments)...)
	}
	return append(events, block.close()...)
}
