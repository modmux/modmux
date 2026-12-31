package gateway

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/synctest"
	"time"

	"github.com/modmux/modmux/go/internal/config"
	"github.com/modmux/modmux/go/internal/service"
)

const autoOn = `{"autoRouting":{"enabled":true}}`

func TestAutoChoosesByEffort(t *testing.T) {
	fake := &fakeCopilot{answer: replyHello, models: offers(
		"claude-haiku-4-5", "claude-opus-4-6", "claude-sonnet-4-5", "claude-sonnet-4-6", "gpt-5.4", "gpt-5-mini")}
	g := newTestGateway(t, fake, validSignIn, autoOn)
	for _, test := range []struct{ path, body, want string }{
		{"/v1/messages", `{"model":"auto","max_tokens":5,"messages":[{"role":"user","content":"Hi"}]}`, "claude-haiku-4-5"},
		{"/v1/messages", `{"model":"auto","max_tokens":5,"messages":[{"role":"user","content":"Refactor this"}]}`, "claude-sonnet-4-6"},
		{"/v1/chat/completions", `{"model":"auto","messages":[{"role":"user","content":"` + strings.Repeat("Plan. ", 900) + `"}]}`, "claude-opus-4-6"},
		{"/v1/responses", `{"model":"auto","input":"Hi"}`, "gpt-5-mini"},
		{"/v1/responses", `{"model":"auto","input":"Hi","tools":[{"type":"image_generation"}]}`, "gpt-5-mini"},
	} {
		expect(t, ask(g, "POST", test.path, test.body), http.StatusOK)
		if got := fake.asked[len(fake.asked)-1]["model"]; got != test.want {
			t.Errorf("%s chose %v, want %s", test.path, got, test.want)
		}
	}
}

func TestAutoIsRefused(t *testing.T) {
	const chat = `{"model":"auto","messages":[{"role":"user","content":"Hi"}]}`
	for name, test := range map[string]struct{ settings, want string }{
		"unless it is turned on":  {"", "is not enabled"},
		"where it is turned off":  {`{"autoRouting":{"enabled":true,"endpoints":{"chatCompletions":false}}}`, "disabled for endpoint chat_completions"},
		"without a fitting model": {autoOn, "No compatible live claude models"},
	} {
		t.Run(name, func(t *testing.T) {
			g := newTestGateway(t, &fakeCopilot{models: offers("gpt-4o")}, validSignIn, test.settings)
			expect(t, ask(g, "POST", "/v1/chat/completions", chat), http.StatusBadRequest, test.want)
		})
	}
}

func TestSettingsApplyWithoutRestart(t *testing.T) {
	fake := &fakeCopilot{models: offers("gpt-4o"), answer: replyHello}
	g := newTestGateway(t, fake, validSignIn, "")
	settings := config.Default()
	settings.ModelMap["mine"] = "gpt-4o"
	if err := settings.Save(); err != nil {
		t.Fatal(err)
	}
	expect(t, ask(g, "POST", "/v1/chat/completions", `{"model":"mine","messages":[{"role":"user","content":"Hi"}]}`),
		http.StatusOK, `"model":"gpt-4o"`)
}

func TestChatCompletionKeepsToolCalls(t *testing.T) {
	fake := &fakeCopilot{models: offers("gpt-4o"), answer: func(w http.ResponseWriter, _ *http.Request) {
		_, _ = io.WriteString(w, `{"choices":[{"message":{"tool_calls":[{"id":"t1","function":{"name":"f","arguments":"{ \"a\": \"<\" }"}},
			{"id":"t2","function":{"name":"g","arguments":"null"}}]},
			"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":1,"completion_tokens":2}}`)
	}}
	g := newTestGateway(t, fake, validSignIn, "")
	expect(t, ask(g, "POST", "/v1/chat/completions", `{"model":"gpt-4o","tool_choice":"required",
		"tools":[{"type":"function","function":{"name":"f","parameters":{"a":{"type":"string"}}}}],
		"messages":[{"role":"system","content":"One"},{"role":"developer","content":[{"type":"text","text":"Two"}]},
			{"role":"user","content":"Hi"}]}`),
		http.StatusOK, `"content":null`, `"arguments":"{\"a\":\"<\"}"`, `"arguments":"{}"`, `"finish_reason":"tool_calls"`, `"total_tokens":3`)

	sent, _ := json.Marshal(fake.asked[0])
	for _, want := range []string{
		`{"content":"One\nTwo","role":"system"}`, `"tool_choice":"required"`,
		`"parameters":{"properties":{"a":{"type":"string"}},"type":"object"}`, `"max_tokens":4096`,
	} {
		if !strings.Contains(string(sent), want) {
			t.Errorf("Copilot did not get %s: %s", want, sent)
		}
	}
}

func TestImageThatCannotBeReadIsLeftOut(t *testing.T) {
	g := newTestGateway(t, &fakeCopilot{models: offers("gpt-4o"), answer: replyHello}, validSignIn, "")
	expect(t, ask(g, "POST", "/v1/chat/completions",
		`{"model":"gpt-4o","messages":[{"role":"user","content":[{"type":"image_url","image_url":"https://example.com/a.png"},{"type":"text","text":"Hi"}]}]}`),
		http.StatusOK, "Hello")
}

func TestWrongTypesAreTheClientsMistake(t *testing.T) {
	g := newTestGateway(t, &fakeCopilot{models: offers("gpt-4o")}, validSignIn, "")
	for _, test := range []struct{ path, body string }{
		{"/v1/messages", `{"model":"gpt-4o","max_tokens":5,"messages":["Hi"]}`},
		{"/v1/messages", `{"model":"gpt-4o","max_tokens":5,"messages":[{}],"tools":{}}`},
		{"/v1/messages/count_tokens", `{"model":"gpt-4o","messages":[{"content":5}]}`},
		{"/v1/chat/completions", `{"model":"gpt-4o","messages":[{"role":"user","content":5}]}`},
		{"/v1/chat/completions", `{"model":"gpt-4o","messages":[{}],"tools":[{"type":"custom"}]}`},
		{"/v1/chat/completions", `{"model":"gpt-4o","messages":[{}],"tool_choice":"maybe"}`},
	} {
		answer := ask(g, "POST", test.path, test.body)
		expect(t, answer, http.StatusBadRequest)
		if strings.Contains(answer.Body.String(), "struct") {
			t.Errorf("the message is not for users: %s", answer.Body)
		}
	}
}

func TestDeclaredLengthReservesNoMemory(t *testing.T) {
	g := newTestGateway(t, &fakeCopilot{}, validSignIn, "")
	request := httptest.NewRequest("POST", "/v1/messages", strings.NewReader(""))
	request.ContentLength = 1<<63 - 1
	recorder := httptest.NewRecorder()
	g.ServeHTTP(recorder, request)
	expect(t, recorder, http.StatusBadRequest, "Invalid JSON body")
}

func TestFieldNamesHaveCapitals(t *testing.T) {
	fake := &fakeCopilot{models: offers("gpt-4o"), answer: replyHello}
	g := newTestGateway(t, fake, validSignIn, "")
	expect(t, ask(g, "POST", "/v1/messages",
		`{"model":"gpt-4o","max_tokens":5,"messages":[{"role":"user","content":"Hi","CONTENT":"No"}],"MESSAGES":[]}`), http.StatusOK)
	if sent := string(encode(fake.asked[0]["messages"])); sent != `[{"content":"Hi","role":"user"}]` {
		t.Errorf("Copilot got %s", sent)
	}
}

// brokenStream sends text and then fails.
type brokenStream struct{ text *strings.Reader }

func (b brokenStream) Read(p []byte) (int, error) {
	if b.text.Len() == 0 {
		return 0, errors.New("the connection broke")
	}
	return b.text.Read(p)
}

func TestBrokenResponsesStreamBreaksTheClientsConnection(t *testing.T) {
	g := newTestGateway(t, &fakeCopilot{}, validSignIn, "")
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		eventStream(func(client io.Writer) error {
			return copyWithStableIDs(client, brokenStream{strings.NewReader("data: 1\n\n")})
		}).send(w)
	}))
	defer server.Close()
	response, err := http.Get(server.URL)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	body, err := io.ReadAll(response.Body)
	if string(body) != "data: 1\n\n" || err == nil {
		t.Errorf("got %q, %v", body, err)
	}
	expect(t, ask(g, "GET", "/health", ""), http.StatusOK, `"version":"1.2.3"`)
}

func TestForgetSignIn(t *testing.T) {
	fake := &fakeCopilot{models: offers("gpt-4o"), quota: quotaOf(300, 200)}
	g := newTestGateway(t, fake, validSignIn, "")
	useBoth := func() {
		ask(g, "GET", "/v1/models", "")
		ask(g, "GET", "/v1/usage", "")
	}
	useBoth()
	useBoth()
	if fake.listRequests != 1 || fake.quotaRequests != 1 {
		t.Errorf("asked %d and %d times before", fake.listRequests, fake.quotaRequests)
	}

	fromBrowser := httptest.NewRequest("POST", service.ForgetPath, nil)
	fromBrowser.Header.Set("Origin", "https://example.com")
	refused := httptest.NewRecorder()
	g.ServeHTTP(refused, fromBrowser)
	expect(t, refused, http.StatusForbidden, "Not allowed")

	expect(t, ask(g, "POST", service.ForgetPath, ""), http.StatusOK, `"status":"forgotten"`, `"usesTokenVariable":false`)
	useBoth()
	if fake.listRequests != 2 || fake.quotaRequests != 2 {
		t.Errorf("asked %d and %d times after", fake.listRequests, fake.quotaRequests)
	}
}

func TestModelListWhileCopilotIsDown(t *testing.T) {
	fake := &fakeCopilot{models: offers("gpt-4o"), answer: replyHello}
	g := newTestGateway(t, fake, validSignIn, `{"modelMappingPolicy":"strict"}`)
	synctest.Test(t, func(t *testing.T) {
		ask(g, "GET", "/v1/models", "")
		fake.isDown = true
		time.Sleep(resolvingTTL + time.Second)
		expect(t, ask(g, "GET", "/v1/models", ""), http.StatusOK, `"id":"gpt-4o"`)
		expect(t, ask(g, "POST", "/v1/responses", `{"model":"gpt-99","input":"Hi"}`), http.StatusBadRequest, "gpt-99")
		if fake.listRequests != 2 {
			t.Errorf("asked %d times, want 2", fake.listRequests)
		}
		if got := g.modelsForRouting(t.Context(), config.AutoRouting{CatalogTTLMs: 60_000}); got != nil {
			t.Errorf("uses an old list although the settings do not allow it: %v", got)
		}
	})
}

func quotaOf(entitlement, remaining float64) func() (int, string) {
	encoded := string(encode(map[string]any{"quota_snapshots": map[string]any{
		"small": quotaFields(1, 1), "large": quotaFields(entitlement, remaining), "incomplete": map[string]int{"entitlement": 9999},
	}}))
	return func() (int, string) { return http.StatusOK, encoded }
}

func quotaFields(entitlement, remaining float64) map[string]any {
	return map[string]any{"entitlement": entitlement, "remaining": remaining, "unlimited": false,
		"overage_count": 0, "overage_permitted": false, "percent_remaining": 66.7}
}

func TestQuotaInUsage(t *testing.T) {
	for name, test := range map[string]struct {
		signIn signIn
		quota  func() (int, string)
		want   []string
	}{
		"known":            {validSignIn, quotaOf(300, 200), []string{`"status":"authenticated"`, `"usedRequests":100`}},
		"refused":          {validSignIn, func() (int, string) { return 401, "" }, []string{`"status":"unauthenticated"`}},
		"GitHub is down":   {validSignIn, func() (int, string) { return 500, "Oops" }, []string{`"status":"error"`}},
		"nobody signed in": {signIn{}, nil, []string{`"status":"unauthenticated"`}},
		"unreadable":       {signIn{err: errors.New("locked")}, nil, []string{`"status":"error"`}},
	} {
		t.Run(name, func(t *testing.T) {
			g := newTestGateway(t, &fakeCopilot{quota: test.quota}, test.signIn, "")
			expect(t, ask(g, "GET", "/v1/usage", ""), http.StatusOK, test.want...)
		})
	}
}

func TestUsageIsKept(t *testing.T) {
	g := newTestGateway(t, &fakeCopilot{}, signIn{}, "")
	settings := config.UsageMetrics{Persist: true, SnapshotIntervalMs: 60_000}
	finish := g.KeepUsage(settings)
	ask(g, "GET", "/health", "")
	ask(g, "POST", "/v1/messages", `{"model":"gpt-4o"}`)
	finish()

	saved, err := os.ReadFile(filepath.Join(config.Dir(), "usage.json"))
	if err != nil || !strings.Contains(string(saved), `"gpt-4o": 1`) {
		t.Errorf("saved %s, %v", saved, err)
	}
	restarted := New(g.copilot, signIn{}, "")
	defer restarted.KeepUsage(settings)()
	ask(restarted, "GET", "/health", "")
	expect(t, ask(restarted, "GET", "/v1/usage", ""), http.StatusOK,
		`"requests":3`, `"success":2`, `"errors":1`, `"/health":{"calls":2`)
}

func TestClientThatLeftIsNoError(t *testing.T) {
	left, leave := context.WithCancel(t.Context())
	fake := &fakeCopilot{models: offers("gpt-4o"), answer: func(http.ResponseWriter, *http.Request) { leave() }}
	g := newTestGateway(t, fake, validSignIn, "")
	request := httptest.NewRequestWithContext(left, "POST", "/v1/messages",
		strings.NewReader(`{"model":"gpt-4o","max_tokens":5,"messages":[{"role":"user","content":"Hi"}]}`))
	g.ServeHTTP(httptest.NewRecorder(), request)
	totals := g.usage.soFar().Totals
	if totals.Requests != 1 || totals.Errors != 0 || totals.Success != 0 {
		t.Errorf("totals = %+v", totals)
	}
}
