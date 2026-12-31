package gateway

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/modmux/modmux/go/internal/copilot"
	"github.com/modmux/modmux/go/internal/credentials"
)

// fakeCopilot answers as GitHub and Copilot do, without a network.
type fakeCopilot struct {
	models []copilot.Model
	// isDown makes requests for the list of models fail.
	isDown bool
	quota  func() (status int, body string)
	answer http.HandlerFunc

	listRequests, quotaRequests int
	// asked has the requests for an answer.
	asked []map[string]any
}

func (f *fakeCopilot) RoundTrip(r *http.Request) (*http.Response, error) {
	recorder := httptest.NewRecorder()
	switch r.URL.Path {
	case "/copilot_internal/v2/token":
		reply(recorder, map[string]any{"token": "tid=made-up", "expires_at": time.Now().Add(time.Hour).Unix()})
	case "/copilot_internal/user":
		f.quotaRequests++
		status, body := f.quota()
		recorder.WriteHeader(status)
		_, _ = io.WriteString(recorder, body)
	case "/models":
		f.listRequests++
		if f.isDown {
			return nil, io.ErrUnexpectedEOF
		}
		reply(recorder, map[string]any{"data": f.models})
	default:
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		f.asked = append(f.asked, body)
		f.answer(recorder, r)
	}
	return recorder.Result(), r.Context().Err()
}

func reply(w http.ResponseWriter, value any) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(value)
}

func replyHello(w http.ResponseWriter, _ *http.Request) {
	_, _ = io.WriteString(w, `{"choices":[{"message":{"content":"Hello"},"finish_reason":"stop"}],
		"usage":{"prompt_tokens":10,"completion_tokens":5}}`)
}

// signIn is a store with one sign-in, or without one if it is nil.
type signIn struct {
	credentials.Store
	token *credentials.Token
	err   error
}

func (s signIn) Load(context.Context) (*credentials.Token, error) { return s.token, s.err }

var validSignIn = signIn{token: &credentials.Token{AccessToken: "ghp_made_up", ExpiresAt: 1 << 52}}

// newTestGateway uses settings instead of the user's.
func newTestGateway(t *testing.T, fake *fakeCopilot, signIn signIn, settings string) *Gateway {
	folder := t.TempDir()
	t.Setenv("HOME", folder)
	t.Setenv("USERPROFILE", folder)
	t.Setenv("MODMUX_CONFIG_DIR", folder)
	t.Setenv("MODMUX_GITHUB_TOKEN", "")
	if settings != "" {
		if err := os.WriteFile(filepath.Join(folder, "config.json"), []byte(settings), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	client := copilot.NewClient(fake, func(context.Context) (string, error) { return "ghp_made_up", nil })
	return New(client, signIn, "1.2.3")
}

func ask(g *Gateway, method, path, body string) *httptest.ResponseRecorder {
	request := httptest.NewRequest(method, path, strings.NewReader(body))
	request.Header.Set("Content-Type", "application/json")
	recorder := httptest.NewRecorder()
	g.ServeHTTP(recorder, request)
	return recorder
}

func expect(t *testing.T, answer *httptest.ResponseRecorder, status int, texts ...string) {
	t.Helper()
	if answer.Code != status {
		t.Errorf("status = %d, want %d: %s", answer.Code, status, answer.Body)
	}
	for _, text := range texts {
		if !strings.Contains(answer.Body.String(), text) {
			t.Errorf("the answer lacks %s: %s", text, answer.Body)
		}
	}
}

// offers returns models that answer at both addresses.
func offers(ids ...string) []copilot.Model {
	var models []copilot.Model
	for _, id := range ids {
		models = append(models, copilot.Model{ID: id, SupportedEndpoints: []string{"/chat/completions", "/responses"}})
	}
	return models
}
