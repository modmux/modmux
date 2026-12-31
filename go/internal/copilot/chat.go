package copilot

import (
	"bufio"
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"iter"
	"net/http"
	"slices"
	"strings"
)

// Chat returns Copilot's whole answer. If Copilot refuses the request, that is an
// answer too, with the reason as its text.
func (c *Client) Chat(ctx context.Context, request Request, options ChatOptions) (*Response, error) {
	answer := &Response{
		ID:      NewMessageID(),
		Type:    "message",
		Role:    "assistant",
		Content: []Block{},
		Model:   request.Model,
	}
	response, err := c.postChat(ctx, request, options, false)
	if refused := new(refusal); errors.As(err, &refused) {
		answer.Content = append(answer.Content, Block{Type: "text", Text: refused.Error()})
		return answer, nil
	}
	if err != nil {
		return nil, err
	}
	defer response.Body.Close()

	var chat chatResponse
	if err := json.NewDecoder(response.Body).Decode(&chat); err != nil {
		return nil, fmt.Errorf("Copilot's answer cannot be read: %w", err)
	}
	if len(chat.Choices) == 0 || chat.Usage == nil {
		return nil, errors.New("Copilot's answer is incomplete")
	}
	choice := chat.Choices[0]
	if choice.Message.Content != "" {
		answer.Content = append(answer.Content, Block{Type: "text", Text: choice.Message.Content})
	}
	for _, call := range choice.Message.ToolCalls {
		answer.Content = append(answer.Content, Block{
			Type:  "tool_use",
			ID:    call.ID,
			Name:  call.Function.Name,
			Input: ToolInput(call.Function.Arguments),
		})
	}
	if reason := toStopReason(choice.FinishReason); reason != "" {
		answer.StopReason = &reason
	}
	answer.Usage.InputTokens = chat.Usage.PromptTokens
	answer.Usage.OutputTokens = chat.Usage.CompletionTokens
	return answer, nil
}

// ToolInput returns the arguments of a tool call as JSON, also if the model wrote
// something else.
func ToolInput(arguments string) json.RawMessage {
	if json.Valid([]byte(arguments)) {
		return json.RawMessage(arguments)
	}
	raw, _ := marshal(map[string]string{"_raw": arguments})
	return raw
}

// Stream returns the parts of Copilot's answer as they arrive. It reads from
// Copilot only when the caller asks for the next part. Cancelling ctx or leaving
// the loop stops the request to Copilot. An error is the last thing it yields.
func (c *Client) Stream(ctx context.Context, request Request, options ChatOptions) iter.Seq2[Event, error] {
	return func(yield func(Event, error) bool) {
		response, err := c.postChat(ctx, request, options, true)
		if refused := new(refusal); errors.As(err, &refused) {
			for _, event := range refusalEvents(request.Model, refused) {
				if !yield(event, nil) {
					return
				}
			}
			return
		}
		if err != nil {
			yield(Event{}, err)
			return
		}
		defer response.Body.Close()

		stream := newEventStream(request)
		lines := bufio.NewReader(response.Body)
		for {
			// The last line may not end with a newline, also if the connection broke.
			line, readErr := lines.ReadString('\n')
			events, err := stream.translate(line)
			if readErr == io.EOF && err == nil {
				events = append(events, stream.finish("end_turn")...)
			}
			for _, event := range events {
				if !yield(event, nil) {
					return
				}
			}
			if readErr == io.EOF && err == nil {
				return
			}
			if err := cmp.Or(err, readErr); err != nil {
				yield(Event{}, err)
				return
			}
		}
	}
}

func (c *Client) postChat(ctx context.Context, request Request, options ChatOptions, stream bool) (*http.Response, error) {
	// A problem with the sign-in must not look like one with the list of models.
	if _, err := c.copilotToken(ctx); err != nil {
		return nil, err
	}
	isAgentCall := slices.ContainsFunc(request.Messages, func(m Message) bool { return m.Role == "assistant" })
	body := toChatRequest(request, stream)
	return c.postToFirstModel(ctx, chatURL, isAgentCall,
		c.chatCandidates(ctx, request.Model, options),
		func(model string) any {
			body.Model = model
			return body
		})
}

func refusalEvents(model string, refused *refusal) []Event {
	return []Event{
		messageStart(model, 0),
		{Type: "content_block_start", Index: new(0), ContentBlock: &Block{Type: "text"}},
		{Type: "content_block_delta", Index: new(0), Delta: &Delta{Type: "text_delta", Text: refused.Error()}},
		{Type: "content_block_stop", Index: new(0)},
		{Type: "message_delta", Usage: &Usage{}, Delta: &Delta{Type: "stop_reason", StopReason: "end_turn"}},
		{Type: "message_stop"},
	}
}

func messageStart(model string, inputTokens int) Event {
	return Event{Type: "message_start", Message: &EventMessage{
		ID:    NewMessageID(),
		Type:  "message",
		Role:  "assistant",
		Model: model,
		Usage: Usage{InputTokens: inputTokens},
	}}
}

// eventStream turns the lines of one streamed answer into Anthropic's events.
type eventStream struct {
	model      string
	estimate   int // of the tokens in the request, until Copilot sends the real number
	usage      Usage
	stopReason string
	started    bool
	finished   bool

	blockCount int
	textBlock  *int
	toolBlocks map[int]int // from Copilot's index of a tool call to its block
}

func newEventStream(request Request) *eventStream {
	estimate := estimateInputTokens(request)
	return &eventStream{
		model:      request.Model,
		estimate:   estimate,
		usage:      Usage{InputTokens: estimate},
		toolBlocks: map[int]int{},
	}
}

func (s *eventStream) translate(line string) ([]Event, error) {
	data, isData := strings.CutPrefix(strings.TrimSpace(line), "data:")
	if !isData {
		return nil, nil
	}
	data = strings.TrimSpace(data)
	if data == "[DONE]" {
		return s.finish(cmp.Or(s.stopReason, "end_turn")), nil
	}
	if !json.Valid([]byte(data)) {
		return nil, nil
	}
	var chunk chatChunk
	if err := json.Unmarshal([]byte(data), &chunk); err != nil {
		return nil, fmt.Errorf("Copilot's answer cannot be read: %w", err)
	}
	if chunk.Choices == nil {
		return nil, errors.New("Copilot stopped its answer with an error")
	}
	if len(chunk.Choices) == 0 {
		if chunk.Usage != nil {
			s.usage.InputTokens = chunk.Usage.PromptTokens
			s.usage.OutputTokens = chunk.Usage.CompletionTokens
		}
		return nil, nil
	}

	choice := chunk.Choices[0]
	var events []Event
	if choice.Delta.Content != "" {
		events = append(events, s.start()...)
		events = append(events, s.text(choice.Delta.Content)...)
	}
	for _, call := range choice.Delta.ToolCalls {
		events = append(events, s.start()...)
		events = append(events, s.toolCall(call)...)
	}
	if choice.FinishReason != "" {
		events = append(events, s.start()...)
		// The number of tokens comes after this, so the answer is not finished yet.
		s.stopReason = toStopReason(choice.FinishReason)
	}
	return events, nil
}

func (s *eventStream) start() []Event {
	if s.started {
		return nil
	}
	s.started = true
	return []Event{messageStart(s.model, s.estimate)}
}

func (s *eventStream) text(text string) []Event {
	var events []Event
	if s.textBlock == nil {
		s.textBlock = new(s.newBlock())
		events = append(events, Event{Type: "content_block_start", Index: s.textBlock, ContentBlock: &Block{Type: "text"}})
	}
	return append(events, Event{Type: "content_block_delta", Index: s.textBlock, Delta: &Delta{Type: "text_delta", Text: text}})
}

func (s *eventStream) toolCall(call toolCallDelta) []Event {
	var events []Event
	block, known := s.toolBlocks[call.Index]
	if !known {
		block = s.newBlock()
		s.toolBlocks[call.Index] = block
		events = append(events, Event{Type: "content_block_start", Index: &block, ContentBlock: &Block{
			Type:  "tool_use",
			ID:    cmp.Or(call.ID, fmt.Sprintf("tool_%d", block)),
			Name:  call.Function.Name,
			Input: json.RawMessage("{}"),
		}})
	}
	if call.Function.Arguments != "" {
		events = append(events, Event{Type: "content_block_delta", Index: &block, Delta: &Delta{
			Type:        "input_json_delta",
			PartialJSON: call.Function.Arguments,
		}})
	}
	return events
}

func (s *eventStream) newBlock() int {
	s.blockCount++
	return s.blockCount - 1
}

func (s *eventStream) finish(stopReason string) []Event {
	if s.finished {
		return nil
	}
	s.finished = true
	events := s.start()
	for block := range s.blockCount {
		events = append(events, Event{Type: "content_block_stop", Index: &block})
	}
	return append(events,
		Event{Type: "message_delta", Usage: &s.usage, Delta: &Delta{Type: "stop_reason", StopReason: stopReason}},
		Event{Type: "message_stop"})
}
