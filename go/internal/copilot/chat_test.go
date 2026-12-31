package copilot

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"reflect"
	"slices"
	"strings"
	"testing"
	"testing/synctest"
	"time"
)

var claudeAndGPT = []string{
	"claude-sonnet-4-6", "claude-sonnet-4-5", "claude-opus-4-6", "claude-opus-4-5", "claude-haiku-4-5", "gpt-4.1",
}

func textAnswer(w http.ResponseWriter, _ *http.Request) { sendText(w, "Hello!") }

func TestChat(t *testing.T) {
	fake := &fakeCopilot{models: claudeAndGPT, answer: textAnswer}
	answer, err := newTestClient(t, fake).Chat(t.Context(), Request{Model: "gpt-4.1", Messages: userSays("Hi")}, ChatOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(answer.ID, "msg_") {
		t.Errorf("got id %q", answer.ID)
	}
	answer.ID = ""
	expectJSON(t, answer, `{"id":"","type":"message","role":"assistant",
		"content":[{"type":"text","text":"Hello!"}],"model":"gpt-4.1",
		"stop_reason":"end_turn","stop_sequence":null,
		"usage":{"input_tokens":10,"output_tokens":5,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}`)

	header := fake.sentTo(chatURL)[0].header
	for name, value := range map[string]string{
		"Authorization":                       "Bearer tid=made-up",
		"Content-Type":                        "application/json",
		"Editor-Version":                      "vscode/1.104.3",
		"Editor-Plugin-Version":               "copilot-chat/0.26.7",
		"User-Agent":                          "GitHubCopilotChat/0.26.7",
		"Copilot-Integration-Id":              "vscode-chat",
		"Openai-Intent":                       "conversation-panel",
		"X-Github-Api-Version":                "2025-04-01",
		"X-Vscode-User-Agent-Library-Version": "electron-fetch",
		"X-Initiator":                         "user",
	} {
		if header.Get(name) != value {
			t.Errorf("%s: got %q, want %q", name, header.Get(name), value)
		}
	}
	if len(header.Get("X-Request-Id")) != 36 {
		t.Errorf("got X-Request-Id %q", header.Get("X-Request-Id"))
	}
}

// expectJSON ignores the order of keys.
func expectJSON(t *testing.T, got any, want string) {
	t.Helper()
	data, err := json.Marshal(got)
	if err != nil {
		t.Fatal(err)
	}
	var gotValue, wantValue any
	if err := errors.Join(json.Unmarshal(data, &gotValue), json.Unmarshal([]byte(want), &wantValue)); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(gotValue, wantValue) {
		t.Errorf("got  %s\nwant %s", data, want)
	}
}

func TestWhatCopilotReceives(t *testing.T) {
	for name, test := range map[string]struct{ request, want string }{
		"defaults": {
			`{"messages":[{"role":"user","content":"a <b> é"}]}`,
			`{"messages":[{"role":"user","content":"a <b> é"}],"max_tokens":4096}`},
		"settings and text": {
			`{"system":"S","max_tokens":5,"temperature":0,"top_p":0.5,"messages":[{"role":"user","content":[{"type":"text","text":"A"},{"type":"image"},{"type":"text","text":"B"}]}]}`,
			`{"messages":[{"role":"system","content":"S"},{"role":"user","content":"A\nB"}],"max_tokens":5,"temperature":0,"top_p":0.5}`},
		"system blocks, unchanged": {
			`{"system":[{"type":"text","text":"S","cache_control":{"type":"ephemeral"}}],"messages":[{"role":"user","content":""}]}`,
			`{"messages":[{"role":"system","content":[{"type":"text","text":"S","cache_control":{"type":"ephemeral"}}]},{"role":"user","content":""}],"max_tokens":4096}`},
		"tools": {
			`{"tools":[{"name":"look","description":"D","input_schema":{"type":"object"}},{"type":"other"}],"tool_choice":{"type":"tool","name":"look"},
			  "messages":[
				{"role":"assistant","content":[{"type":"tool_use","id":"1","name":"look","input":{ "z": 1, "a": "<" }}]},
				{"role":"user","content":[{"type":"text","text":"T"},{"type":"tool_result","tool_use_id":"1","content":[{"type":"text","text":"R1"},{"type":"text","text":"R2"}]},{"type":"tool_result","tool_use_id":"2","content":"R3"}]}]}`,
			`{"tools":[{"type":"function","function":{"name":"look","description":"D","parameters":{"type":"object"}}}],"tool_choice":{"type":"function","function":{"name":"look"}},
			  "messages":[
				{"role":"assistant","content":null,"tool_calls":[{"id":"1","type":"function","function":{"name":"look","arguments":"{\"z\":1,\"a\":\"<\"}"}}]},
				{"role":"tool","tool_call_id":"1","content":"R1\nR2"},{"role":"tool","tool_call_id":"2","content":"R3"},{"role":"user","content":"T"}],"max_tokens":4096}`},
		"blocks of unknown types, and a number with a point": {
			`{"max_tokens":4096.0,"messages":[{"role":"user","content":[{"type":"web_fetch_tool_result","text":1,"content":{"type":"x"}},{"type":"text","text":"A"}]}]}`,
			`{"messages":[{"role":"user","content":"A"}],"max_tokens":4096}`},
		"no content": {`{"messages":[{"role":"user"},null]}`, `{"messages":[],"max_tokens":4096}`},
		"other roles": {
			`{"messages":[{"role":"system","content":"S"},{"role":"system","content":[{"type":"text","text":"L"}]}]}`,
			`{"messages":[{"role":"system","content":"S"},{"role":"user","content":"L"}],"max_tokens":4096}`},
		"no tools": {
			`{"tools":null,"tool_choice":{"type":"none"},"messages":[]}`,
			`{"messages":[],"max_tokens":4096}`},
		"any tool": {
			`{"tools":[{"name":"look","input_schema":{}}],"tool_choice":{"type":"any"},"messages":[]}`,
			`{"tools":[{"type":"function","function":{"name":"look","parameters":{}}}],"tool_choice":"required","messages":[],"max_tokens":4096}`},
	} {
		t.Run(name, func(t *testing.T) {
			var request Request
			if err := json.Unmarshal([]byte(test.request), &request); err != nil {
				t.Fatal(err)
			}
			request.Model = "gpt-4.1"
			fake := &fakeCopilot{models: claudeAndGPT, answer: textAnswer}
			if _, err := newTestClient(t, fake).Chat(t.Context(), request, ChatOptions{}); err != nil {
				t.Fatal(err)
			}
			sent := fake.sentTo(chatURL)[0].body
			if sent["model"] != "gpt-4.1" || sent["stream"] != false {
				t.Errorf("got %v", sent)
			}
			delete(sent, "model")
			delete(sent, "stream")
			expectJSON(t, sent, test.want)
		})
	}
}

func TestChatWithToolCalls(t *testing.T) {
	fake := &fakeCopilot{models: claudeAndGPT, answer: func(w http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(w, `{"choices":[{"message":{"content":null,"tool_calls":[
			{"id":"1","function":{"name":"a","arguments":"{\"x\":1}"}},
			{"id":"2","function":{"name":"b","arguments":"{\"x"}}]},"finish_reason":"tool_calls"}],
			"usage":{"prompt_tokens":1,"completion_tokens":1}}`)
	}}
	answer, err := newTestClient(t, fake).Chat(t.Context(), Request{Model: "gpt-4.1"}, ChatOptions{})
	if err != nil {
		t.Fatal(err)
	}
	expectJSON(t, answer.Content, `[{"type":"tool_use","id":"1","name":"a","input":{"x":1}},
		{"type":"tool_use","id":"2","name":"b","input":{"_raw":"{\"x"}}]`)
	if *answer.StopReason != "tool_use" {
		t.Errorf("got %q", *answer.StopReason)
	}
}

func TestModelFallback(t *testing.T) {
	notSupported := `{"error":{"code":"model_not_supported"}}`
	for _, test := range []struct {
		name, model string
		status      int
		body        string
		want        []string
	}{
		{"no access", "claude-sonnet-4-6", 403, "You may not have access to it", []string{"claude-sonnet-4-6", "claude-sonnet-4-5"}},
		{"not supported", "claude-sonnet-4-6", 400, notSupported, []string{"claude-sonnet-4-6", "claude-sonnet-4-5"}},
		{"too busy", "claude-sonnet-4-6", 503, "busy", []string{"claude-sonnet-4-6", "claude-sonnet-4-5"}},
		{"not another maker", "gpt-4.1", 503, "busy", []string{"gpt-4.1"}},
		{"other reason", "claude-sonnet-4-6", 403, "no", []string{"claude-sonnet-4-6"}},
		{"other status", "claude-sonnet-4-6", 402, notSupported, []string{"claude-sonnet-4-6"}},
	} {
		t.Run(test.name, func(t *testing.T) {
			fake := &fakeCopilot{models: claudeAndGPT}
			fake.answer = func(w http.ResponseWriter, r *http.Request) {
				if len(fake.modelsAsked()) == 1 {
					refuseWith(test.status, test.body)(w, r)
					return
				}
				textAnswer(w, r)
			}
			if _, err := newTestClient(t, fake).Chat(t.Context(), Request{Model: test.model}, ChatOptions{}); err != nil {
				t.Fatal(err)
			}
			if got := fake.modelsAsked(); !slices.Equal(got, test.want) {
				t.Errorf("got %v, want %v", got, test.want)
			}
		})
	}
}

func TestRefusalIsAnAnswer(t *testing.T) {
	for status, want := range map[int]string{
		400: "Error: invalid_request_error (HTTP 400) — why",
		401: "Error: authentication_error (HTTP 401) — why",
		403: "Error: permission_error (HTTP 403) — why",
		500: "Error: api_error (HTTP 500) — why",
		503: "Error: overloaded_error (HTTP 503) — why",
	} {
		client := newTestClient(t, &fakeCopilot{models: claudeAndGPT, answer: refuseWith(status, "why")})
		request := Request{Model: "gpt-4.1"}
		answer, err := client.Chat(t.Context(), request, ChatOptions{})
		if err != nil || answer.Content[0].Text != want || answer.StopReason != nil {
			t.Errorf("Chat: got %v, %v", answer, err)
		}
		var types []string
		for event, err := range client.Stream(t.Context(), request, ChatOptions{}) {
			if err != nil {
				t.Fatal(err)
			}
			types = append(types, event.Type)
			if event.Type == "content_block_delta" && event.Delta.Text != want {
				t.Errorf("Stream: got %q", event.Delta.Text)
			}
		}
		if got := strings.Join(types, " "); got != "message_start content_block_start content_block_delta content_block_stop message_delta message_stop" {
			t.Errorf("got %s", got)
		}
	}
}

func TestRetriesAfterTooManyRequests(t *testing.T) {
	t.Setenv("MODMUX_GITHUB_TOKEN", "")
	synctest.Test(t, func(t *testing.T) {
		start := time.Now()
		var asked []time.Duration
		fake := &fakeCopilot{models: claudeAndGPT, answer: func(w http.ResponseWriter, r *http.Request) {
			asked = append(asked, time.Since(start))
			refuseWith(429, "slow down")(w, r)
		}}
		answer, err := NewClient(inMemory{fake}, signedIn).Chat(t.Context(), Request{Model: "gpt-4.1"}, ChatOptions{})
		if err != nil || answer.Content[0].Text != "Error: rate_limit_error (HTTP 429)" {
			t.Errorf("got %v, %v", answer, err)
		}
		if want := []time.Duration{0, 100 * time.Millisecond, 300 * time.Millisecond}; !slices.Equal(asked, want) {
			t.Errorf("asked after %v, want %v", asked, want)
		}
	})
}

func TestIncompleteAnswer(t *testing.T) {
	for _, body := range []string{"", "not JSON", `{"choices":[]}`, `{"choices":[{"message":{"content":"x"}}]}`} {
		fake := &fakeCopilot{models: claudeAndGPT, answer: refuseWith(200, body)}
		if answer, err := newTestClient(t, fake).Chat(t.Context(), Request{Model: "gpt-4.1"}, ChatOptions{}); err == nil {
			t.Errorf("%s: got %v", body, answer)
		}
	}
}

func TestStream(t *testing.T) {
	const (
		hi     = `data: {"choices":[{"delta":{"content":"Hi"},"finish_reason":null}]}` + "\n\n"
		length = `data: {"choices":[{"delta":{},"finish_reason":"length"}]}` + "\n\n"
		usage  = `data: {"choices":[],"usage":{"prompt_tokens":7,"completion_tokens":3}}` + "\n\n"
		done   = "data: [DONE]\n\n"
	)
	for name, test := range map[string]struct{ stream, want string }{
		"text":                {hi + hi + length + usage + done, "start(1) 0:text 0+Hi 0+Hi 0. max_tokens(7,3) stop"},
		"Windows line ends":   {strings.ReplaceAll(hi+length+done, "\n", "\r\n"), "start(1) 0:text 0+Hi 0. max_tokens(1,0) stop"},
		"usage first":         {usage + hi + done, "start(1) 0:text 0+Hi 0. end_turn(7,3) stop"},
		"no last newline":     {strings.TrimSpace(hi), "start(1) 0:text 0+Hi 0. end_turn(1,0) stop"},
		"no [DONE]":           {hi + length, "start(1) 0:text 0+Hi 0. end_turn(1,0) stop"},
		"nothing":             {"", "start(1) end_turn(1,0) stop"},
		"lines to ignore":     {": comment\nevent: x\ndata: {broken\n" + hi + done, "start(1) 0:text 0+Hi 0. end_turn(1,0) stop"},
		"error in the middle": {hi + `data: {"error":{"message":"no"}}` + "\n" + done, "start(1) 0:text 0+Hi error"},
		"tools": {
			hi + `data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"a","function":{"name":"f","arguments":""}},{"index":1,"function":{"name":"g","arguments":"{"}}]}}]}` + "\n" +
				`data: {"choices":[{"delta":{"tool_calls":[{"index":1,"function":{"arguments":"}"}}]},"finish_reason":"tool_calls"}]}` + "\n" + done,
			"start(1) 0:text 0+Hi 1:a/f 2:tool_2/g 2+{ 2+} 0. 1. 2. tool_use(1,0) stop"},
	} {
		t.Run(name, func(t *testing.T) {
			fake := &fakeCopilot{models: claudeAndGPT, answer: refuseWith(200, test.stream)}
			events := newTestClient(t, fake).Stream(t.Context(), Request{Model: "gpt-4.1", Messages: userSays("Hey")}, ChatOptions{})
			var got []string
			for event, err := range events {
				got = append(got, describe(event, err))
			}
			if got := strings.Join(got, " "); got != test.want {
				t.Errorf("got  %s\nwant %s", got, test.want)
			}
			sent := fake.sentTo(chatURL)[0].body
			expectJSON(t, []any{sent["stream"], sent["stream_options"]}, `[true,{"include_usage":true}]`)
		})
	}
}

func describe(event Event, err error) string {
	if err != nil {
		return "error"
	}
	switch event.Type {
	case "message_start":
		return fmt.Sprintf("start(%d)", event.Message.Usage.InputTokens)
	case "content_block_start":
		if event.ContentBlock.Type == "text" {
			return fmt.Sprintf("%d:text", *event.Index)
		}
		return fmt.Sprintf("%d:%s/%s", *event.Index, event.ContentBlock.ID, event.ContentBlock.Name)
	case "content_block_delta":
		return fmt.Sprintf("%d+%s", *event.Index, event.Delta.Text+event.Delta.PartialJSON)
	case "content_block_stop":
		return fmt.Sprintf("%d.", *event.Index)
	case "message_delta":
		return fmt.Sprintf("%s(%d,%d)", event.Delta.StopReason, event.Usage.InputTokens, event.Usage.OutputTokens)
	}
	return "stop"
}

func TestEventJSON(t *testing.T) {
	block := new(0)
	expectJSON(t, []Event{
		{Type: "content_block_start", Index: block, ContentBlock: &Block{Type: "text"}},
		{Type: "content_block_start", Index: block, ContentBlock: &Block{Type: "tool_use", ID: "a", Name: "f", Input: json.RawMessage("{}")}},
		{Type: "content_block_stop", Index: block},
	}, `[{"type":"content_block_start","index":0,"content_block":{"type":"text"}},
		{"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"a","name":"f","input":{}}},
		{"type":"content_block_stop","index":0}]`)
}

// openStream sends one part and then waits. It reports when the client is gone.
func openStream(stopped chan<- bool) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, `data: {"choices":[{"delta":{"content":"Hi"}}]}`+"\n\n")
		w.(http.Flusher).Flush()
		<-r.Context().Done()
		stopped <- true
	}
}

func TestStreamStops(t *testing.T) {
	t.Setenv("MODMUX_GITHUB_TOKEN", "")
	for name, leave := range map[string]func(cancel func()) (stayInLoop bool){
		"when the caller leaves the loop": func(func()) bool { return false },
		"when the context is cancelled":   func(cancel func()) bool { cancel(); return true },
	} {
		t.Run(name, func(t *testing.T) {
			stopped := make(chan bool, 1)
			fake := &fakeCopilot{models: claudeAndGPT, answer: openStream(stopped)}
			client := NewClient(serve(t, fake), signedIn)
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			var lastErr error
			for event, err := range client.Stream(ctx, Request{Model: "gpt-4.1"}, ChatOptions{}) {
				lastErr = err
				// Arrives although the answer has not ended.
				if event.Type == "content_block_delta" && !leave(cancel) {
					break
				}
			}
			if ctx.Err() != nil && !errors.Is(lastErr, context.Canceled) {
				t.Errorf("got %v", lastErr)
			}
			select {
			case <-stopped:
			case <-time.After(5 * time.Second):
				t.Error("the request to Copilot is still open")
			}
		})
	}
}

func TestStreamWhoseConnectionBreaks(t *testing.T) {
	t.Setenv("MODMUX_GITHUB_TOKEN", "")
	fake := &fakeCopilot{models: claudeAndGPT, answer: func(w http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(w, `data: {"choices":[{"delta":{"content":"Hi"}}]}`)
		w.(http.Flusher).Flush()
		panic(http.ErrAbortHandler)
	}}
	var got []string
	for event, err := range NewClient(serve(t, fake), signedIn).Stream(t.Context(), Request{Model: "gpt-4.1"}, ChatOptions{}) {
		got = append(got, describe(event, err))
	}
	if got := strings.Join(got, " "); got != "start(0) 0:text 0+Hi error" {
		t.Errorf("got %s", got)
	}
}

func TestResponses(t *testing.T) {
	body := map[string]json.RawMessage{"model": json.RawMessage(`"a"`), "input": json.RawMessage(`"<hi>"`)}

	t.Run("passes the answer on", func(t *testing.T) {
		fake := &fakeCopilot{answer: func(w http.ResponseWriter, _ *http.Request) {
			w.Header().Set("Content-Type", "text/event-stream")
			_, _ = io.WriteString(w, "event: x\n\n")
		}}
		response := askResponses(t, fake, body, nil)
		if response.text != "event: x\n\n" || response.Header.Get("Content-Type") != "text/event-stream" {
			t.Errorf("got %q, %v", response.text, response.Header)
		}
		expectJSON(t, fake.sentTo(responsesURL)[0].body, `{"model":"a","input":"<hi>"}`)
	})
	t.Run("passes the last refusal on", func(t *testing.T) {
		fake := &fakeCopilot{answer: refuseWith(503, "busy")}
		response := askResponses(t, fake, body, []string{"b", "c"})
		if response.StatusCode != 503 || response.text != "busy" {
			t.Errorf("got %d %q", response.StatusCode, response.text)
		}
		if sent := fake.sentTo(responsesURL); len(sent) != 2 || sent[1].body["model"] != "c" {
			t.Errorf("got %v", sent)
		}
	})
	slowDown := func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Length", "9")
		refuseWith(429, "slow down")(w, r)
	}
	t.Run("gives the status after too many requests", func(t *testing.T) {
		response := askResponses(t, &fakeCopilot{answer: slowDown}, body, nil)
		if response.StatusCode != 429 || response.Header.Get("Content-Length") != "" {
			t.Errorf("got %d, %v", response.StatusCode, response.Header)
		}
	})
}

type readResponse struct {
	*http.Response
	text string
}

func askResponses(t *testing.T, fake *fakeCopilot, body map[string]json.RawMessage, models []string) readResponse {
	t.Helper()
	response, err := newTestClient(t, fake).Responses(t.Context(), body, models)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	text, err := io.ReadAll(response.Body)
	if err != nil {
		t.Fatal(err)
	}
	return readResponse{response, string(text)}
}

func TestCountTokens(t *testing.T) {
	for want, request := range map[int]Request{
		0: {},
		2: {Messages: userSays("a")},                                         // "User: a"
		3: {Messages: userSays("🙂a")},                                        // 9 UTF-16 units, as JavaScript counts
		7: {System: json.RawMessage(`"Be kind."`), Messages: userSays("Hi")}, // "System: Be kind.\n\nUser: Hi"
	} {
		if got := CountTokens(request); got != want {
			t.Errorf("got %d, want %d", got, want)
		}
	}
}
