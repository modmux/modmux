// Package gateway answers the requests that coding agents send to modmux, in the
// formats of Anthropic's and OpenAI's APIs, with the help of GitHub Copilot.
package gateway

import (
	"context"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/modmux/modmux/go/internal/config"
	"github.com/modmux/modmux/go/internal/copilot"
	"github.com/modmux/modmux/go/internal/credentials"
	"github.com/modmux/modmux/go/internal/service"
)

const healthPath = "/health"

// Gateway is the HTTP handler of the daemon.
type Gateway struct {
	version string
	copilot *copilot.Client
	// As in 0.9.0, the names of models and the choice of a model have their own lists,
	// so that a failure in one does not affect the other.
	resolving *catalog
	routing   *catalog
	quota     *quotaCache
	usage     *usage
	// endpoints has the handlers by method and path. /health is not there, because
	// it accepts every method.
	endpoints map[string]func(*call) answer
}

// New returns a gateway that sends requests with client. It reads signIns only to
// tell how much of Copilot is used. version is what /health answers.
func New(client *copilot.Client, signIns credentials.Store, version string) *Gateway {
	g := &Gateway{
		version:   version,
		copilot:   client,
		resolving: &catalog{client: client},
		routing:   &catalog{client: client},
		quota:     &quotaCache{client: client, signIns: signIns},
		usage:     newUsage(),
	}
	g.endpoints = map[string]func(*call) answer{
		"POST /v1/messages":              g.messages,
		"POST /v1/messages/count_tokens": g.countTokens,
		"POST /v1/chat/completions":      g.chatCompletions,
		"POST /v1/responses":             g.responses,
		"GET /v1/models":                 g.models,
		"GET /v1/usage":                  g.usageSoFar,
		"POST " + service.ForgetPath:     g.forgetSignIn,
	}
	return g
}

// KeepUsage reads the saved numbers of /v1/usage and saves them regularly, if the
// settings ask for that. Call finish at the end, to save them once more.
func (g *Gateway) KeepUsage(settings config.UsageMetrics) (finish func()) {
	return g.usage.keep(settings)
}

// call is one request to the gateway.
type call struct {
	ctx    context.Context // is cancelled when the client disconnects
	header http.Header
	agent  agent
	body   body
}

func (g *Gateway) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	started := time.Now()
	path := r.URL.Path
	handle := g.endpoints[r.Method+" "+path]
	if path == healthPath {
		handle = g.health
	}
	if handle == nil {
		unknownPath().send(w)
		return
	}
	c := &call{ctx: r.Context(), header: r.Header, agent: agentOf(r.UserAgent())}
	if r.Method == http.MethodPost {
		c.body = readBody(r)
	}
	answer := handle(c)
	if path != service.ForgetPath {
		isJSON := strings.Contains(strings.ToLower(r.Header.Get("Content-Type")), "application/json")
		model := ""
		if isJSON {
			model = c.body.text("model")
		}
		status := answer.status
		if c.ctx.Err() != nil {
			status = clientLeft
		}
		g.usage.record(path, status, time.Since(started), model, c.agent)
	}
	answer.send(w)
}

func (g *Gateway) health(*call) answer {
	return jsonAnswer(http.StatusOK, service.Health{Status: "ok", PID: os.Getpid(), Version: g.version})
}

// forgetSignIn drops everything that is kept in memory for the account. The next
// request reads the saved sign-in again.
func (g *Gateway) forgetSignIn(c *call) answer {
	// Browsers add this header, and no web page may cause new token requests.
	if len(c.header.Values("Origin")) > 0 {
		return anthropicError(http.StatusForbidden, "permission_error", "Not allowed", "")
	}
	g.copilot.Forget()
	g.resolving.forget()
	g.routing.forget()
	g.quota.forget()
	return jsonAnswer(http.StatusOK, service.ForgetAnswer{
		Status:            "forgotten",
		UsesTokenVariable: credentials.TokenFromVariable() != "",
	})
}

// currentSettings reads the settings again, so that most changes work without a
// restart. It returns the defaults if they cannot be read.
func currentSettings() *config.Config {
	settings, err := config.Load()
	if err != nil {
		return config.Default()
	}
	return settings
}

// agent is a coding agent that modmux knows, or "".
type agent string

const (
	claudeCode agent = "claude-code"
	codex      agent = "codex"
)

func agentOf(userAgent string) agent {
	lower := strings.ToLower(userAgent)
	switch {
	case containsAny(lower, "claude-cli", "claude-code", "anthropic"):
		return claudeCode
	case strings.Contains(lower, "codex"):
		return codex
	}
	return ""
}

func containsAny(text string, parts ...string) bool {
	for _, part := range parts {
		if strings.Contains(text, part) {
			return true
		}
	}
	return false
}
