package copilot

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"sync"
	"testing"
	"time"
)

const fakeGitHubToken = "ghp_made_up"

// fakeCopilot answers as GitHub and Copilot do, and remembers what it was asked.
type fakeCopilot struct {
	models []string
	// token and list replace the usual answers for the token and the models.
	token, list http.HandlerFunc
	// answer handles requests for an answer.
	answer http.HandlerFunc

	mu       sync.Mutex
	requests []fakeRequest
}

type fakeRequest struct {
	url    string
	header http.Header
	body   map[string]any
}

func (f *fakeCopilot) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	url := "https://" + r.Host + r.URL.Path
	request := fakeRequest{url: url, header: r.Header}
	data, _ := io.ReadAll(r.Body)
	_ = json.Unmarshal(data, &request.body)
	f.mu.Lock()
	f.requests = append(f.requests, request)
	f.mu.Unlock()

	switch {
	case url == tokenURL || url == olderTokenURL:
		if f.token != nil {
			f.token(w, r)
			return
		}
		sendToken(w, time.Now().Add(30*time.Minute).Format(time.RFC3339Nano))
	case url == modelsURL && f.list != nil:
		f.list(w, r)
	case url == modelsURL:
		var list []map[string]string
		for _, id := range f.models {
			list = append(list, map[string]string{"id": id})
		}
		sendJSON(w, map[string]any{"data": list})
	default:
		f.answer(w, r)
	}
}

func (f *fakeCopilot) sentTo(url string) []fakeRequest {
	f.mu.Lock()
	defer f.mu.Unlock()
	var sent []fakeRequest
	for _, request := range f.requests {
		if request.url == url {
			sent = append(sent, request)
		}
	}
	return sent
}

func (f *fakeCopilot) modelsAsked() []string {
	var models []string
	for _, request := range f.sentTo(chatURL) {
		models = append(models, request.body["model"].(string))
	}
	return models
}

func sendToken(w http.ResponseWriter, expiresAt any) {
	sendJSON(w, map[string]any{"token": "tid=made-up", "expires_at": expiresAt, "refresh_in": 1500})
}

func sendJSON(w http.ResponseWriter, value any) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(value)
}

func sendText(w http.ResponseWriter, text string) {
	sendJSON(w, map[string]any{
		"choices": []any{map[string]any{
			"message":       map[string]any{"role": "assistant", "content": text},
			"finish_reason": "stop",
		}},
		"usage": map[string]any{"prompt_tokens": 10, "completion_tokens": 5},
	})
}

func refuseWith(status int, body string) http.HandlerFunc {
	return func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(status)
		_, _ = io.WriteString(w, body)
	}
}

// inMemory answers without a network, so that tests can use synctest's clock.
type inMemory struct{ handler http.Handler }

func (t inMemory) RoundTrip(request *http.Request) (*http.Response, error) {
	if err := request.Context().Err(); err != nil {
		return nil, err
	}
	served := request.Clone(request.Context())
	served.Host = request.URL.Host
	if served.Body == nil {
		served.Body = http.NoBody
	}
	recorder := httptest.NewRecorder()
	t.handler.ServeHTTP(recorder, served)
	if err := request.Context().Err(); err != nil {
		return nil, err
	}
	return recorder.Result(), nil
}

// overHTTP sends every request to a server on this computer.
type overHTTP struct{ server *url.URL }

func (t overHTTP) RoundTrip(request *http.Request) (*http.Response, error) {
	local := request.Clone(request.Context())
	local.Host = request.URL.Host
	local.URL.Scheme, local.URL.Host = t.server.Scheme, t.server.Host
	return http.DefaultTransport.RoundTrip(local)
}

func serve(t *testing.T, fake *fakeCopilot) http.RoundTripper {
	server := httptest.NewServer(fake)
	t.Cleanup(server.Close)
	address, err := url.Parse(server.URL)
	if err != nil {
		t.Fatal(err)
	}
	return overHTTP{address}
}

func signedIn(context.Context) (string, error) { return fakeGitHubToken, nil }

// newTestClient is signed in, whatever the environment of the tests.
func newTestClient(t *testing.T, fake *fakeCopilot) *Client {
	t.Setenv("MODMUX_GITHUB_TOKEN", "")
	return NewClient(inMemory{fake}, signedIn)
}

func userSays(text string) []Message {
	return []Message{{Role: "user", Content: Blocks{{Type: "text", Text: text}}}}
}
