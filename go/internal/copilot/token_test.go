package copilot

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"sync"
	"testing"
	"testing/synctest"
	"time"
)

func TestTokenRequest(t *testing.T) {
	fake := &fakeCopilot{}
	token, err := newTestClient(t, fake).copilotToken(t.Context())
	if err != nil || token != "tid=made-up" {
		t.Fatalf("got %q, %v", token, err)
	}
	want := map[string]string{
		"Authorization":                       "token " + fakeGitHubToken,
		"Accept":                              "application/json",
		"Content-Type":                        "application/json",
		"Editor-Version":                      "vscode/1.104.3",
		"Editor-Plugin-Version":               "copilot-chat/0.26.7",
		"User-Agent":                          "GitHubCopilotChat/0.26.7",
		"X-Github-Api-Version":                "2025-04-01",
		"X-Vscode-User-Agent-Library-Version": "electron-fetch",
	}
	header := fake.sentTo(tokenURL)[0].header
	for name, value := range want {
		if header.Get(name) != value {
			t.Errorf("%s: got %q, want %q", name, header.Get(name), value)
		}
	}
}

func TestTokenIsRenewedAMinuteBeforeItExpires(t *testing.T) {
	t.Setenv("MODMUX_GITHUB_TOKEN", "")
	synctest.Test(t, func(t *testing.T) {
		fake := &fakeCopilot{} // Its tokens expire after 30 minutes.
		client := NewClient(inMemory{fake}, signedIn)
		for _, step := range []struct {
			wait time.Duration
			want int
		}{{0, 1}, {29*time.Minute - time.Second, 1}, {time.Second, 2}} {
			time.Sleep(step.wait)
			if _, err := client.copilotToken(t.Context()); err != nil {
				t.Fatal(err)
			}
			if got := len(fake.sentTo(tokenURL)); got != step.want {
				t.Fatalf("after %v more: %d requests, want %d", step.wait, got, step.want)
			}
		}
	})
}

// As in 0.9.0, only a date is understood, so other tokens are never used twice.
func TestTokenWithoutADateIsNotKept(t *testing.T) {
	inAnHour := time.Now().Add(time.Hour)
	for name, test := range map[string]struct {
		expiresAt any
		requests  int
	}{
		"date":         {inAnHour.UTC().Format(time.RFC3339), 1},
		"milliseconds": {inAnHour.UnixMilli(), 1},
		"seconds":      {inAnHour.Unix(), 2},
		"nothing":      {nil, 2},
		"other text":   {"soon", 2},
	} {
		t.Run(name, func(t *testing.T) {
			fake := &fakeCopilot{token: func(w http.ResponseWriter, _ *http.Request) { sendToken(w, test.expiresAt) }}
			client := newTestClient(t, fake)
			for range 2 {
				if _, err := client.copilotToken(t.Context()); err != nil {
					t.Fatal(err)
				}
			}
			if got := len(fake.sentTo(tokenURL)); got != test.requests {
				t.Errorf("%d requests, want %d", got, test.requests)
			}
		})
	}
}

// As in 0.9.0, requests that arrive together do not share a token request.
func TestSimultaneousRequestsEachAskForAToken(t *testing.T) {
	const count = 4
	var allAsked sync.WaitGroup
	allAsked.Add(count)
	fake := &fakeCopilot{token: func(w http.ResponseWriter, _ *http.Request) {
		allAsked.Done()
		allAsked.Wait()
		sendToken(w, time.Now().Add(time.Hour))
	}}
	client := newTestClient(t, fake)
	var group sync.WaitGroup
	for range count {
		group.Go(func() {
			if _, err := client.copilotToken(t.Context()); err != nil {
				t.Error(err)
			}
		})
	}
	group.Wait()
	if got := len(fake.sentTo(tokenURL)); got != count {
		t.Errorf("%d requests, want %d", got, count)
	}
}

func TestTokenErrors(t *testing.T) {
	for _, test := range []struct {
		status   int
		variable string
		code     AuthErrorCode
		message  string
	}{
		{401, "", TokenInvalid, "GitHub did not accept your modmux sign-in. Run 'modmux auth login' to sign in again."},
		{403, "", SubscriptionRequired, "The GitHub account that is signed in to modmux cannot use Copilot. Run 'modmux auth login' to sign in with another account."},
		{401, "ghp_variable", TokenInvalid, "GitHub did not accept the token in MODMUX_GITHUB_TOKEN."},
		{403, "ghp_variable", SubscriptionRequired, "The GitHub account of the token in MODMUX_GITHUB_TOKEN cannot use Copilot."},
		{429, "", RateLimited, "Too many requests. Please wait and try again."},
		{404, "", NetworkError, "Copilot token endpoint returned HTTP 404 after trying v2 and v1. Verify Copilot access/subscription and proxy/network routing to api.github.com."},
		{500, "", NetworkError, "GitHub API unavailable"},
		{418, "", NetworkError, "Token exchange failed: HTTP 418"},
	} {
		t.Run(test.message, func(t *testing.T) {
			client := newTestClient(t, &fakeCopilot{token: refuseWith(test.status, "no")})
			t.Setenv("MODMUX_GITHUB_TOKEN", test.variable)
			expectAuthError(t, client, test.code, test.message)
		})
	}
}

func expectAuthError(t *testing.T, client *Client, code AuthErrorCode, message string) {
	t.Helper()
	_, err := client.copilotToken(t.Context())
	var authError *AuthError
	if !errors.As(err, &authError) {
		t.Fatalf("got %v, want an AuthError", err)
	}
	if authError.Code != code || authError.Message != message {
		t.Errorf("got %s %q", authError.Code, authError.Message)
	}
}

func TestOlderTokenEndpoint(t *testing.T) {
	fake := &fakeCopilot{}
	fake.token = func(w http.ResponseWriter, r *http.Request) {
		if strings.Contains(r.URL.Path, "/v2/") {
			http.NotFound(w, r)
			return
		}
		sendToken(w, time.Now().Add(time.Hour))
	}
	if token, err := newTestClient(t, fake).copilotToken(t.Context()); err != nil || token == "" {
		t.Fatalf("got %q, %v", token, err)
	}
	if len(fake.sentTo(tokenURL)) != 1 || len(fake.sentTo(olderTokenURL)) != 1 {
		t.Errorf("got %v", fake.requests)
	}
}

func TestWhichGitHubTokenIsUsed(t *testing.T) {
	unreadable := func(context.Context) (string, error) { return "", errors.New("Your keyring is locked") }

	t.Run("the variable, without reading the sign-in", func(t *testing.T) {
		fake := &fakeCopilot{}
		t.Setenv("MODMUX_GITHUB_TOKEN", "ghp_variable")
		if _, err := NewClient(inMemory{fake}, unreadable).copilotToken(t.Context()); err != nil {
			t.Fatal(err)
		}
		if got := fake.sentTo(tokenURL)[0].header.Get("Authorization"); got != "token ghp_variable" {
			t.Errorf("got %q", got)
		}
	})
	t.Setenv("MODMUX_GITHUB_TOKEN", "")
	t.Run("no sign-in", func(t *testing.T) {
		nobody := func(context.Context) (string, error) { return "", nil }
		expectAuthError(t, NewClient(inMemory{&fakeCopilot{}}, nobody), TokenInvalid,
			"Nobody is signed in to modmux. Run 'modmux auth login'.")
	})
	t.Run("a sign-in that cannot be read", func(t *testing.T) {
		expectAuthError(t, NewClient(inMemory{&fakeCopilot{}}, unreadable), SignInUnreadable,
			"Could not read your saved sign-in: Your keyring is locked")
	})
}

func TestForget(t *testing.T) {
	asked, answer := make(chan bool), make(chan bool)
	fake := &fakeCopilot{token: func(w http.ResponseWriter, _ *http.Request) {
		asked <- true
		<-answer
		sendToken(w, time.Now().Add(time.Hour))
	}}
	client := newTestClient(t, fake)
	ask := func() chan error {
		done := make(chan error, 1)
		go func() {
			_, err := client.copilotToken(context.Background())
			done <- err
		}()
		return done
	}

	first := ask()
	<-asked
	client.Forget()
	answer <- true
	if err := <-first; err != nil {
		t.Fatal(err)
	}

	second := ask()
	<-asked // The first token was not kept, although it arrived later.
	answer <- true
	if err := <-second; err != nil {
		t.Fatal(err)
	}
}

func TestTokenIsKeptWhenItsRequestIsCancelled(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	fake := &fakeCopilot{
		models: []string{"gpt-4o"},
		token: func(w http.ResponseWriter, _ *http.Request) {
			cancel()
			sendToken(w, time.Now().Add(time.Hour))
		},
		answer: func(w http.ResponseWriter, _ *http.Request) { sendText(w, "ok") },
	}
	client := newTestClient(t, fake)
	if _, err := client.Chat(ctx, Request{Model: "gpt-4o"}); !errors.Is(err, context.Canceled) {
		t.Fatalf("got %v", err)
	}
	if len(fake.sentTo(chatURL)) != 0 {
		t.Error("asked for an answer that nobody waits for")
	}
	if _, err := client.Chat(t.Context(), Request{Model: "gpt-4o"}); err != nil {
		t.Fatal(err)
	}
	if got := len(fake.sentTo(tokenURL)); got != 1 {
		t.Errorf("%d token requests, want 1", got)
	}
}
