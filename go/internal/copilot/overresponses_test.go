package copilot

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"testing"
)

// onlyOnResponses is a list with two models that have no /chat/completions.
var onlyOnResponses = refuseWith(http.StatusOK, `{"data":[
	{"id":"gpt-6.2-sol","supported_endpoints":["/responses"],"model_picker_category":"powerful"},
	{"id":"gpt-6.1-sol","supported_endpoints":["/responses"],"model_picker_category":"powerful"},
	{"id":"gpt-4.1"}]}`)

const helloFromResponses = `{"status":"completed","output":[{"type":"message","content":[{"type":"output_text","text":"Hello!"}]}]}`

func TestWhatResponsesReceives(t *testing.T) {
	for name, test := range map[string]struct{ request, want string }{
		"system blocks, a low limit and an effort": {
			`{"system":[{"type":"text","text":"A"},{"type":"text","text":"B"}],"max_tokens":1,"reasoning_effort":"low","temperature":1,"messages":[{"role":"user","content":"Hi"}]}`,
			`{"instructions":"A\nB","input":[{"type":"message","role":"user","content":"Hi"}],"max_output_tokens":16,"reasoning":{"effort":"low"}}`},
		"only system text": {
			`{"system":"S","max_tokens":300,"max_completion_tokens":200,"messages":[]}`,
			`{"input":[{"type":"message","role":"developer","content":"S"}],"max_output_tokens":200}`},
		"tools, in the order of the blocks": {
			`{"tools":[{"name":"look"}],"tool_choice":{"type":"any"},"messages":[
				{"role":"assistant","content":[{"type":"thinking","thinking":"Hm"},{"type":"text","text":"A"},{"type":"tool_use","id":"1","name":"look","input":{"z":1,"a":"<"}},{"type":"text","text":"B"}]},
				{"role":"user","content":[{"type":"tool_result","tool_use_id":"1","content":[{"type":"text","text":"R"}]}]}]}`,
			`{"tools":[{"type":"function","name":"look","parameters":{"type":"object","properties":{}},"strict":false}],"tool_choice":"required","input":[
				{"type":"message","role":"assistant","content":"A"},
				{"type":"function_call","call_id":"1","name":"look","arguments":"{\"z\":1,\"a\":\"<\"}"},
				{"type":"message","role":"assistant","content":"B"},
				{"type":"function_call_output","call_id":"1","output":"R"}]}`},
		"images": {
			`{"messages":[{"role":"user","content":[{"type":"text","text":"What?"},
				{"type":"image","source":{"type":"base64","media_type":"image/png","data":"AAAA"}},
				{"type":"image","source":{"type":"url","url":"https://example.com/a.png"}},
				{"type":"image","source":{"type":"file","file_id":"f"}}]}]}`,
			`{"input":[{"type":"message","role":"user","content":[{"type":"input_text","text":"What?"},
				{"type":"input_image","image_url":"data:image/png;base64,AAAA","detail":"auto"},
				{"type":"input_image","image_url":"https://example.com/a.png","detail":"auto"}]}]}`},
	} {
		t.Run(name, func(t *testing.T) {
			var request Request
			if err := json.Unmarshal([]byte(test.request), &request); err != nil {
				t.Fatal(err)
			}
			request.Model = "gpt-6.2-sol"
			fake := &fakeCopilot{list: onlyOnResponses, answer: refuseWith(http.StatusOK, helloFromResponses)}
			answer, err := newTestClient(t, fake).Chat(t.Context(), request, ChatOptions{})
			if err != nil {
				t.Fatal(err)
			}
			if answer.Content[0].Text != "Hello!" || answer.Model != "gpt-6.2-sol" {
				t.Errorf("got %+v", answer)
			}
			sent := fake.sentTo(responsesURL)[0]
			if got := sent.header.Get("Copilot-Vision-Request"); (got == "true") != (name == "images") {
				t.Errorf("got Copilot-Vision-Request %q", got)
			}
			for field, want := range map[string]any{"model": "gpt-6.2-sol", "stream": false, "store": false} {
				if sent.body[field] != want {
					t.Errorf("%s: got %v", field, sent.body[field])
				}
				delete(sent.body, field)
			}
			expectJSON(t, sent.body, test.want)
		})
	}
}

func TestModelsAfterARefusedOneOnResponses(t *testing.T) {
	for name, test := range map[string]struct {
		requested string
		options   ChatOptions
		want      string
	}{
		"no effort for a replacement": {"gpt-6.2-sol", ChatOptions{}, "gpt-6.2-sol low, gpt-6.1-sol"},
		"no effort for a missing one": {"gpt-6-sol", ChatOptions{}, "gpt-6.2-sol, gpt-6.1-sol"},
		"no other model":              {"gpt-6.2-sol", ChatOptions{KeepResponsesModel: true}, "gpt-6.2-sol low"},
	} {
		t.Run(name, func(t *testing.T) {
			fake := &fakeCopilot{list: onlyOnResponses, answer: refuseWith(http.StatusBadRequest, "model_not_supported")}
			request := Request{Model: test.requested, ReasoningEffort: "low", Messages: userSays("Hi")}
			_, err := newTestClient(t, fake).Chat(t.Context(), request, test.options)
			if failure := new(Failure); !errors.As(err, &failure) || failure.Status != http.StatusBadRequest {
				t.Errorf("got %v", err)
			}
			var asked []string
			for _, sent := range fake.sentTo(responsesURL) {
				model := sent.body["model"].(string)
				if effort, hasEffort := sent.body["reasoning"].(map[string]any); hasEffort {
					model += " " + effort["effort"].(string)
				}
				asked = append(asked, model)
			}
			if got := strings.Join(asked, ", "); got != test.want {
				t.Errorf("got %s, want %s", got, test.want)
			}
		})
	}
}

func TestResponsesAnswer(t *testing.T) {
	for name, test := range map[string]struct{ answer, content, stopReason string }{
		"a refusal is text": {
			`{"status":"completed","output":[{"type":"reasoning"},{"type":"message","content":[{"type":"refusal","refusal":"No"}]}]}`,
			`[{"type":"text","text":"No"}]`, "end_turn"},
		"a tool call": {
			`{"status":"completed","output":[{"type":"function_call","status":"completed","call_id":"1","name":"look","arguments":""}]}`,
			`[{"type":"tool_use","id":"1","name":"look","input":{}}]`, "tool_use"},
		"a tool call that was cut off": {
			`{"status":"incomplete","incomplete_details":{"reason":"max_output_tokens"},"output":[{"type":"function_call","status":"incomplete","call_id":"1","name":"look","arguments":"{\"a"}]}`,
			`[]`, "max_tokens"},
		"a filter": {`{"status":"incomplete","incomplete_details":{"reason":"content_filter"}}`, `[]`, "refusal"},
	} {
		t.Run(name, func(t *testing.T) {
			fake := &fakeCopilot{list: onlyOnResponses, answer: refuseWith(http.StatusOK, test.answer)}
			answer, err := newTestClient(t, fake).Chat(t.Context(), Request{Model: "gpt-6.2-sol"}, ChatOptions{})
			if err != nil {
				t.Fatal(err)
			}
			expectJSON(t, answer.Content, test.content)
			if *answer.StopReason != test.stopReason {
				t.Errorf("got %s", *answer.StopReason)
			}
		})
	}
}

func TestFailedResponsesAnswer(t *testing.T) {
	for code, status := range map[string]int{
		"rate_limit_exceeded": 429, "image_too_large": 400, "context_length_exceeded": 400, "vector_store_timeout": 502, "": 502,
	} {
		fake := &fakeCopilot{list: onlyOnResponses, answer: refuseWith(http.StatusOK, `{"status":"failed","error":{"code":"`+code+`","message":"Broken"}}`)}
		_, err := newTestClient(t, fake).Chat(t.Context(), Request{Model: "gpt-6.2-sol"}, ChatOptions{})
		failure := new(Failure)
		if !errors.As(err, &failure) || *failure != (Failure{Status: status, Message: "Broken", Code: code}) {
			t.Errorf("%q: got %+v", code, err)
		}
	}
}

func TestResponsesStream(t *testing.T) {
	const (
		call     = `{"type":"response.output_item.done","output_index":1,"item":{"type":"function_call","call_id":"1","name":"look","arguments":"{}"}}`
		complete = `{"type":"response.completed","response":{"usage":{"input_tokens":3,"output_tokens":4}}}`
	)
	for name, test := range map[string]struct {
		events  []string
		want    string
		problem string
	}{
		"text, and arguments that come only at the end": {
			[]string{`{"type":"response.output_text.delta","output_index":0,"content_index":0,"delta":"Hi"}`, call, complete},
			"message_start, content_block_start 0, content_block_delta 0, content_block_start 1, content_block_delta 1, content_block_stop 1, content_block_stop 0, message_delta tool_use, message_stop", ""},
		"an unknown event with other types": {
			[]string{`{"type":"new","delta":{"a":1},"item":[]}`, complete},
			"message_start, message_delta end_turn, message_stop", ""},
		"a nested error":  {[]string{`{"type":"error","error":{"message":"Broken"}}`}, "message_start", "Broken"},
		"an error":        {[]string{`{"type":"error","message":"Broken","code":null}`}, "message_start", "Broken"},
		"an early ending": {nil, "message_start", "GitHub Copilot's answer ended before it was complete."},
	} {
		t.Run(name, func(t *testing.T) {
			fake := &fakeCopilot{list: onlyOnResponses, answer: func(w http.ResponseWriter, _ *http.Request) {
				for _, event := range test.events {
					_, _ = io.WriteString(w, "event: ignored\ndata: "+event+"\n\n")
				}
			}}
			var got []string
			problem := ""
			for event, err := range newTestClient(t, fake).Stream(t.Context(), Request{Model: "gpt-6.2-sol"}, ChatOptions{}) {
				if err != nil {
					problem = err.Error()
					break
				}
				part := event.Type
				if event.Index != nil {
					part += " " + string(rune('0'+*event.Index))
				}
				if event.Type == "message_delta" {
					part += " " + event.Delta.StopReason
				}
				got = append(got, part)
			}
			if strings.Join(got, ", ") != test.want || problem != test.problem {
				t.Errorf("got %s, %q", strings.Join(got, ", "), problem)
			}
		})
	}
}
