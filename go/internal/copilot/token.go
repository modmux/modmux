package copilot

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"time"
)

const (
	tokenURL = "https://api.github.com/copilot_internal/v2/token"
	// olderTokenURL is for servers that do not have tokenURL.
	olderTokenURL = "https://api.github.com/copilot_internal/token"

	// exchangeTimeout is for the whole exchange, so that one that stalls does not
	// block others.
	exchangeTimeout = 15 * time.Second

	expiryMargin = time.Minute
	// minKeepTime limits how often an answer without a usable time causes a request.
	minKeepTime = time.Minute
	// maxKeepTime is as long as GitHub's tokens last. It limits a time that cannot be
	// right.
	maxKeepTime = 24 * time.Hour
)

type copilotToken struct {
	value      string
	receivedAt time.Time // by the clock on the wall
	keepFor    time.Duration
}

func (t *copilotToken) isFresh() bool {
	age := wallClock().Sub(t.receivedAt)
	// The age is negative after the clock was set back.
	return age >= 0 && age < t.keepFor
}

// wallClock returns a time that also counts while the computer sleeps, which Go's
// usual measure of elapsed time does not on every system.
func wallClock() time.Time { return time.Now().Round(0) }

// tokenAnswer is GitHub's answer. Its fields can have any type, so that a wrong time
// does not make the token useless.
type tokenAnswer struct {
	Token     any `json:"token"`
	ExpiresAt any `json:"expires_at"` // seconds since 1970, or a date as text
	RefreshIn any `json:"refresh_in"` // seconds until GitHub suggests to ask again
}

func (a tokenAnswer) keepFor() time.Duration {
	// Unlike expires_at, refresh_in is right even if this computer's clock isn't.
	if seconds, isNumber := a.RefreshIn.(float64); isNumber && seconds > 0 {
		return limitKeepTime(seconds)
	}
	var expiresAt float64
	switch value := a.ExpiresAt.(type) {
	case float64:
		expiresAt = value
	case string:
		date, err := time.Parse(time.RFC3339, value)
		if err != nil {
			return minKeepTime
		}
		expiresAt = inSeconds(date)
	}
	return limitKeepTime(expiresAt - inSeconds(time.Now()) - expiryMargin.Seconds())
}

func inSeconds(t time.Time) float64 { return float64(t.UnixMilli()) / 1000 }

// limitKeepTime compares before it converts, because a time.Duration cannot hold more
// than 292 years.
func limitKeepTime(seconds float64) time.Duration {
	limited := min(max(seconds, minKeepTime.Seconds()), maxKeepTime.Seconds())
	return time.Duration(limited * float64(time.Second))
}

// exchange is a request to GitHub for a Copilot token. Everybody who needs the token
// meanwhile waits for it.
type exchange struct {
	githubToken string
	generation  int
	done        chan struct{} // is closed when token and err are known
	token       *copilotToken
	err         error
}

// copilotToken returns a token that is still good for a while. It ignores that ctx is
// cancelled, because other requests can use the token too.
func (c *Client) copilotToken(ctx context.Context) (string, error) {
	ctx = context.WithoutCancel(ctx)
	c.mu.Lock()
	generation := c.generation
	kept := c.freshToken(generation)
	c.mu.Unlock()
	if kept != nil {
		return kept.value, nil
	}
	// Not shared: it can wait for the user to unlock the credential store.
	signIn, err := c.githubTokenInUse(ctx)
	if err != nil {
		return "", err
	}
	token, err := c.shareExchange(ctx, signIn, generation)
	if err != nil {
		return "", err
	}
	return token.value, nil
}

// freshToken returns nil if a new token is needed. The caller must hold c.mu.
func (c *Client) freshToken(generation int) *copilotToken {
	if generation == c.generation && c.token != nil && c.token.isFresh() {
		return c.token
	}
	return nil
}

// shareExchange joins an exchange that is already running for the same GitHub token.
// generation is from before the GitHub token was read.
func (c *Client) shareExchange(ctx context.Context, signIn githubToken, generation int) (*copilotToken, error) {
	c.mu.Lock()
	// Another request can have finished while this one read the sign-in.
	if token := c.freshToken(generation); token != nil {
		c.mu.Unlock()
		return token, nil
	}
	if running := c.exchange; running != nil && running.githubToken == signIn.value && running.generation == generation {
		c.mu.Unlock()
		<-running.done
		return running.token, running.err
	}
	started := &exchange{githubToken: signIn.value, generation: generation, done: make(chan struct{})}
	c.exchange = started
	c.mu.Unlock()

	started.token, started.err = c.exchangeToken(ctx, signIn)
	c.mu.Lock()
	defer c.mu.Unlock()
	// The token can belong to a sign-in that was deleted while GitHub answered.
	if started.err == nil && generation == c.generation {
		c.token = started.token
	}
	if c.exchange == started {
		c.exchange = nil
	}
	close(started.done)
	return started.token, started.err
}

// sendWithToken calls send with a Copilot token. If Copilot refuses that token, it
// calls send once more with a new one.
func (c *Client) sendWithToken(ctx context.Context, send func(copilotToken string) (*http.Response, error)) (*http.Response, error) {
	token, err := c.copilotToken(ctx)
	if err != nil {
		return nil, err
	}
	response, err := send(token)
	if err != nil || response.StatusCode != http.StatusUnauthorized {
		return response, err
	}
	response.Body.Close()
	c.discard(token)
	if token, err = c.copilotToken(ctx); err != nil {
		return nil, err
	}
	return send(token)
}

func (c *Client) discard(refusedToken string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.token != nil && c.token.value == refusedToken {
		c.token = nil
	}
}

// githubToken is the one chosen for modmux, and what to say if GitHub refuses it.
type githubToken struct {
	value                  string
	ifInvalid, ifNoCopilot string
}

// githubTokenInUse never tries another account after the one chosen for modmux.
func (c *Client) githubTokenInUse(ctx context.Context) (githubToken, error) {
	if token := os.Getenv("MODMUX_GITHUB_TOKEN"); token != "" {
		return githubToken{
			value:       token,
			ifInvalid:   "GitHub did not accept the token in MODMUX_GITHUB_TOKEN.",
			ifNoCopilot: "The GitHub account of the token in MODMUX_GITHUB_TOKEN cannot use Copilot.",
		}, nil
	}

	token, err := c.loadSignIn(ctx)
	if err != nil {
		return githubToken{}, &AuthError{
			Code:    SignInUnreadable,
			Message: "Could not read your saved sign-in: " + err.Error(),
			Cause:   err,
		}
	}
	if token == "" {
		return githubToken{}, &AuthError{
			Code:    TokenInvalid,
			Message: "Nobody is signed in to modmux. Run 'modmux auth login'.",
		}
	}
	return githubToken{
		value:       token,
		ifInvalid:   "GitHub did not accept your modmux sign-in. Run 'modmux auth login' to sign in again.",
		ifNoCopilot: "The GitHub account that is signed in to modmux cannot use Copilot. Run 'modmux auth login' to sign in with another account.",
	}, nil
}

func (c *Client) exchangeToken(ctx context.Context, signIn githubToken) (*copilotToken, error) {
	ctx, cancel := context.WithTimeout(ctx, exchangeTimeout)
	defer cancel()
	token, err := c.requestToken(ctx, signIn)
	if err != nil && ctx.Err() != nil {
		return nil, &AuthError{
			Code:    NetworkError,
			Message: "GitHub did not answer in time when Modmux asked for a Copilot token.",
			Cause:   err,
		}
	}
	return token, err
}

func (c *Client) requestToken(ctx context.Context, signIn githubToken) (*copilotToken, error) {
	response, err := c.getToken(ctx, tokenURL, signIn.value)
	if err == nil && response.StatusCode == http.StatusNotFound {
		response.Body.Close()
		debugf("Falling back to v1 Copilot token endpoint")
		response, err = c.getToken(ctx, olderTokenURL, signIn.value)
	}
	if err != nil {
		return nil, err
	}
	defer response.Body.Close()

	switch status := response.StatusCode; {
	case isOK(response):
	case status == http.StatusUnauthorized:
		return nil, &AuthError{Code: TokenInvalid, Message: signIn.ifInvalid}
	case status == http.StatusForbidden:
		return nil, &AuthError{Code: SubscriptionRequired, Message: signIn.ifNoCopilot}
	case status == http.StatusTooManyRequests:
		return nil, &AuthError{Code: RateLimited, Message: "Too many requests. Please wait and try again."}
	case status == http.StatusNotFound:
		return nil, &AuthError{Code: NetworkError, Message: "Copilot token endpoint returned HTTP 404 after trying v2 and v1. Verify Copilot access/subscription and proxy/network routing to api.github.com."}
	case status >= 500:
		return nil, &AuthError{Code: NetworkError, Message: "GitHub API unavailable"}
	default:
		return nil, &AuthError{Code: NetworkError, Message: fmt.Sprintf("Token exchange failed: HTTP %d", status)}
	}

	var answer tokenAnswer
	if err := json.NewDecoder(response.Body).Decode(&answer); err != nil {
		return nil, fmt.Errorf("GitHub's answer with the Copilot token cannot be read: %w", err)
	}
	token, _ := answer.Token.(string)
	if token == "" {
		return nil, &AuthError{Code: NetworkError, Message: "GitHub answered without a Copilot token."}
	}
	return &copilotToken{value: token, receivedAt: wallClock(), keepFor: answer.keepFor()}, nil
}

func (c *Client) getToken(ctx context.Context, url, githubToken string) (*http.Response, error) {
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return nil, err
	}
	setEditorHeaders(request.Header)
	request.Header.Set("Accept", "application/json")
	request.Header.Set("Authorization", "token "+githubToken)
	request.Header.Set("X-Vscode-User-Agent-Library-Version", "electron-fetch")

	debugf("Token exchange attempt: %s", url)
	response, err := c.do(request)
	if err != nil {
		if untrusted := new(tls.CertificateVerificationError); errors.As(err, &untrusted) {
			fmt.Fprintln(os.Stderr, "[modmux] TLS certificate error during token exchange.")
			return nil, &AuthError{Code: NetworkError, Message: untrustedCertificateMessage, Cause: err}
		}
		return nil, err
	}
	debugf("Token exchange response: %s -> HTTP %d", url, response.StatusCode)
	return response, nil
}

func debugf(format string, args ...any) {
	if os.Getenv("DEBUG_MODMUX") == "1" {
		fmt.Fprintf(os.Stderr, "[modmux] "+format+"\n", args...)
	}
}
