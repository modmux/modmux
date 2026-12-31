// Package copilot talks to GitHub Copilot: it keeps a Copilot token, chooses a
// model, and sends requests in Anthropic's or OpenAI's Responses format.
package copilot

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"slices"
	"strings"
	"sync"
	"time"
)

const (
	chatURL      = "https://api.githubcopilot.com/chat/completions"
	responsesURL = "https://api.githubcopilot.com/v1/responses"
	modelsURL    = "https://api.githubcopilot.com/models"

	vscodeVersion = "1.104.3"
	pluginVersion = "0.26.7"
	apiVersion    = "2025-04-01"
)

// Client sends requests to Copilot. It is safe for concurrent use.
type Client struct {
	http       *http.Client
	loadSignIn func(context.Context) (string, error)
	exchanges  sharedCalls[exchangeKey, *copilotToken]
	// listRequests is by generation.
	listRequests sharedCalls[int, []Model]

	mu    sync.Mutex
	token *copilotToken
	list  modelList
	// generation changes whenever the caches are cleared.
	generation int
}

// NewClient returns a client that uses the GitHub token in MODMUX_GITHUB_TOKEN,
// or else the one from loadSignIn, which returns "" if nobody is signed in.
// transport is usually the result of [NewTransport].
func NewClient(transport http.RoundTripper, loadSignIn func(context.Context) (string, error)) *Client {
	return &Client{http: &http.Client{Transport: transport}, loadSignIn: loadSignIn}
}

// Forget clears the Copilot token and the list of models, for when the user signs
// out. Answers that are on their way are not kept either.
func (c *Client) Forget() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.token = nil
	c.list = modelList{}
	c.generation++
}

func (c *Client) currentGeneration() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.generation
}

// keepIfCurrent runs update unless the caches were cleared since generation.
func (c *Client) keepIfCurrent(generation int, update func()) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if generation == c.generation {
		update()
	}
}

func setEditorHeaders(header http.Header) {
	header.Set("Content-Type", "application/json")
	header.Set("Accept", "*/*")
	header.Set("Editor-Version", "vscode/"+vscodeVersion)
	header.Set("Editor-Plugin-Version", "copilot-chat/"+pluginVersion)
	header.Set("User-Agent", "GitHubCopilotChat/"+pluginVersion)
	header.Set("X-Github-Api-Version", apiVersion)
}

func setAnswerHeaders(header http.Header, copilotToken string, isAgentCall bool) {
	setEditorHeaders(header)
	header.Set("Authorization", "Bearer "+copilotToken)
	header.Set("Copilot-Integration-Id", "vscode-chat")
	header.Set("Openai-Intent", "conversation-panel")
	header.Set("X-Request-Id", newUUID())
	header.Set("X-Vscode-User-Agent-Library-Version", "electron-fetch")
	initiator := "user"
	if isAgentCall {
		initiator = "agent"
	}
	header.Set("X-Initiator", initiator)
}

func newUUID() string {
	var b [16]byte
	rand.Read(b[:])
	b[6] = b[6]&0x0f | 0x40
	b[8] = b[8]&0x3f | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[:4], b[4:6], b[6:8], b[8:10], b[10:])
}

// refusal is an answer from Copilot with an HTTP error status.
type refusal struct {
	status int
	header http.Header
	body   string
}

func (r *refusal) Error() string {
	text := fmt.Sprintf("Error: %s (HTTP %d)", anthropicErrorType(r.status), r.status)
	if r.body != "" {
		text += " — " + r.body
	}
	return text
}

// allowsAnotherModel reports whether Copilot refused only the model.
func (r *refusal) allowsAnotherModel() bool {
	body := strings.ToLower(r.body)
	contains := func(text string) bool { return strings.Contains(body, text) }
	switch r.status {
	case http.StatusServiceUnavailable:
		return true
	case http.StatusBadRequest:
		return contains("model_not_supported") ||
			contains("requested model is not supported") ||
			slices.ContainsFunc(noAccessTexts, contains)
	case http.StatusForbidden:
		return slices.ContainsFunc(noAccessTexts, contains)
	}
	return false
}

var noAccessTexts = []string{
	"may not have access",
	"do not have access",
	"does not have access",
	"not allowed to use this model",
	"model is not available to you",
	"no access to model",
}

// candidate is a model to try, and where Copilot offers it.
type candidate struct {
	model    string
	endpoint string // chatEndpoint or responsesEndpoint
	// isReplacement is true for another model than the requested one.
	isReplacement bool
}

const (
	chatEndpoint      = "/chat/completions"
	responsesEndpoint = "/responses"
)

// post is a request for an answer.
type post struct {
	body        any
	isAgentCall bool
	hasImage    bool
}

// postToFirstModel sends the same request for one candidate after another, until
// Copilot accepts one or gives an error that another model would not solve. If no
// model works, the error is a *refusal. It also returns the endpoint of the answer.
func (c *Client) postToFirstModel(
	ctx context.Context,
	candidates []candidate,
	postFor func(candidate) post,
) (response *http.Response, endpoint string, err error) {
	var refused *refusal
	for _, candidate := range candidates {
		post := postFor(candidate)
		body, err := marshal(post.body)
		if err != nil {
			return nil, "", err
		}
		response, err := c.sendWithToken(ctx, func(token string) (*http.Response, error) {
			return c.postWithRetry(ctx, candidate.endpoint, token, post, body)
		})
		if err != nil {
			return nil, "", err
		}
		if isOK(response) {
			return response, candidate.endpoint, nil
		}
		refused = readRefusal(response)
		if err := ctx.Err(); err != nil {
			return nil, "", err
		}
		if !refused.allowsAnotherModel() {
			break
		}
	}
	return nil, "", refused
}

// retryDelays are the pauses after an answer of "too many requests".
var retryDelays = []time.Duration{100 * time.Millisecond, 200 * time.Millisecond}

func (c *Client) postWithRetry(
	ctx context.Context, endpoint, copilotToken string, post post, body []byte,
) (*http.Response, error) {
	url := chatURL
	if endpoint == responsesEndpoint {
		url = responsesURL
	}
	for attempt := 0; ; attempt++ {
		request, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(body))
		if err != nil {
			return nil, err
		}
		setAnswerHeaders(request.Header, copilotToken, post.isAgentCall)
		if post.hasImage {
			request.Header.Set("Copilot-Vision-Request", "true")
		}
		response, err := c.do(request)
		if err != nil || response.StatusCode != http.StatusTooManyRequests {
			return response, err
		}
		response.Body.Close()
		if attempt == len(retryDelays) {
			response.Body = http.NoBody
			response.Header.Del("Content-Length")
			return response, nil
		}
		select {
		case <-time.After(retryDelays[attempt]):
		case <-ctx.Done():
			return nil, ctx.Err()
		}
	}
}

func readRefusal(response *http.Response) *refusal {
	defer response.Body.Close()
	body, err := io.ReadAll(response.Body)
	if err != nil {
		body = nil
	}
	return &refusal{status: response.StatusCode, header: response.Header, body: string(body)}
}

func isOK(response *http.Response) bool {
	return response.StatusCode >= 200 && response.StatusCode < 300
}

// marshal is json.Marshal without its escaping of <, > and &, which makes code in
// requests larger.
func marshal(value any) ([]byte, error) {
	var buffer bytes.Buffer
	encoder := json.NewEncoder(&buffer)
	encoder.SetEscapeHTML(false)
	err := encoder.Encode(value)
	return bytes.TrimSuffix(buffer.Bytes(), []byte("\n")), err
}
