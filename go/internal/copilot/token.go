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

	// minTokenLife is how long a token must still be valid to be used again.
	minTokenLife = 60 * time.Second
)

type copilotToken struct {
	Value     string     `json:"token"`
	ExpiresAt expiryTime `json:"expires_at"`
}

func (t *copilotToken) isFresh() bool {
	return time.Until(t.ExpiresAt.Time) > minTokenLife
}

// expiryTime reads a time as modmux 0.9.0 does: a number is in milliseconds, and
// anything it cannot read means that the token has expired.
type expiryTime struct{ time.Time }

func (t *expiryTime) UnmarshalJSON(data []byte) error {
	var milliseconds float64
	if json.Unmarshal(data, &milliseconds) == nil {
		t.Time = time.UnixMilli(int64(milliseconds))
	} else if t.Time.UnmarshalJSON(data) != nil {
		t.Time = time.Time{}
	}
	return nil
}

// copilotToken returns a token that is valid for at least another minute. It
// ignores that ctx is cancelled, because other requests can use the token too.
func (c *Client) copilotToken(ctx context.Context) (string, error) {
	c.mu.Lock()
	token, generation := c.token, c.generation
	c.mu.Unlock()
	if token != nil && token.isFresh() {
		return token.Value, nil
	}

	token, err := c.requestToken(context.WithoutCancel(ctx))
	if err != nil {
		return "", err
	}
	c.keepIfCurrent(generation, func() { c.token = token })
	return token.Value, nil
}

// requestToken uses the one GitHub token chosen for modmux, and never tries
// another account. If GitHub refuses it, the error says how to fix that.
func (c *Client) requestToken(ctx context.Context) (*copilotToken, error) {
	if token := os.Getenv("MODMUX_GITHUB_TOKEN"); token != "" {
		return c.exchangeToken(ctx, token,
			"GitHub did not accept the token in MODMUX_GITHUB_TOKEN.",
			"The GitHub account of the token in MODMUX_GITHUB_TOKEN cannot use Copilot.")
	}

	token, err := c.loadSignIn(ctx)
	if err != nil {
		return nil, &AuthError{
			Code:    SignInUnreadable,
			Message: "Could not read your saved sign-in: " + err.Error(),
			Cause:   err,
		}
	}
	if token == "" {
		return nil, &AuthError{
			Code:    TokenInvalid,
			Message: "Nobody is signed in to modmux. Run 'modmux auth login'.",
		}
	}
	return c.exchangeToken(ctx, token,
		"GitHub did not accept your modmux sign-in. Run 'modmux auth login' to sign in again.",
		"The GitHub account that is signed in to modmux cannot use Copilot. Run 'modmux auth login' to sign in with another account.")
}

func (c *Client) exchangeToken(ctx context.Context, githubToken, ifInvalid, ifNoCopilot string) (*copilotToken, error) {
	response, err := c.getToken(ctx, tokenURL, githubToken)
	if err == nil && response.StatusCode == http.StatusNotFound {
		response.Body.Close()
		debugf("Falling back to v1 Copilot token endpoint")
		response, err = c.getToken(ctx, olderTokenURL, githubToken)
	}
	if err != nil {
		return nil, err
	}
	defer response.Body.Close()

	switch status := response.StatusCode; {
	case isOK(response):
	case status == http.StatusUnauthorized:
		return nil, &AuthError{Code: TokenInvalid, Message: ifInvalid}
	case status == http.StatusForbidden:
		return nil, &AuthError{Code: SubscriptionRequired, Message: ifNoCopilot}
	case status == http.StatusTooManyRequests:
		return nil, &AuthError{Code: RateLimited, Message: "Too many requests. Please wait and try again."}
	case status == http.StatusNotFound:
		return nil, &AuthError{Code: NetworkError, Message: "Copilot token endpoint returned HTTP 404 after trying v2 and v1. Verify Copilot access/subscription and proxy/network routing to api.github.com."}
	case status >= 500:
		return nil, &AuthError{Code: NetworkError, Message: "GitHub API unavailable"}
	default:
		return nil, &AuthError{Code: NetworkError, Message: fmt.Sprintf("Token exchange failed: HTTP %d", status)}
	}

	token := new(copilotToken)
	if err := json.NewDecoder(response.Body).Decode(token); err != nil {
		return nil, fmt.Errorf("GitHub's answer with the Copilot token cannot be read: %w", err)
	}
	return token, nil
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
