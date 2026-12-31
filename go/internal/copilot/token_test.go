package copilot

import (
	"context"
	"errors"
	"fmt"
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

func TestHowLongATokenIsKept(t *testing.T) {
	t.Setenv("MODMUX_GITHUB_TOKEN", "")
	type times map[string]any
	for name, test := range map[string]struct {
		answer func(now time.Time) times
		want   time.Duration
	}{
		"until a minute before a number of seconds": {
			func(now time.Time) times { return times{"expires_at": now.Add(30 * time.Minute).Unix()} }, 29 * time.Minute},
		"until a minute before a date as text": {
			func(now time.Time) times { return times{"expires_at": now.Add(30 * time.Minute).Format(time.RFC3339)} }, 29 * time.Minute},
		"for refresh_in if this computer's clock is ahead": {
			func(now time.Time) times {
				return times{"expires_at": now.Add(-24 * time.Hour).Unix(), "refresh_in": 1500}
			}, 25 * time.Minute},
		"for refresh_in if this computer's clock is behind": {
			func(now time.Time) times {
				return times{"expires_at": now.Add(24 * time.Hour).Unix(), "refresh_in": 1500}
			}, 25 * time.Minute},
		"for a minute without a time":           {func(time.Time) times { return times{} }, time.Minute},
		"for a minute if the time is null":      {func(time.Time) times { return times{"expires_at": nil, "refresh_in": nil} }, time.Minute},
		"for a minute if the time is text":      {func(time.Time) times { return times{"expires_at": "soon", "refresh_in": "soon"} }, time.Minute},
		"for a minute if the time is an object": {func(time.Time) times { return times{"expires_at": times{}} }, time.Minute},
		"for a minute if the time is past":      {func(time.Time) times { return times{"expires_at": 1, "refresh_in": 0} }, time.Minute},
		"for a day at most, by expires_at":      {func(time.Time) times { return times{"expires_at": 4102444800} }, 24 * time.Hour},
		"for a day at most, by refresh_in":      {func(time.Time) times { return times{"refresh_in": 1e12} }, 24 * time.Hour},
	} {
		t.Run(name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				fake := &fakeCopilot{token: func(w http.ResponseWriter, _ *http.Request) {
					answer := test.answer(time.Now())
					answer["token"] = "tid=made-up"
					sendJSON(w, answer)
				}}
				client := NewClient(inMemory{fake}, signedIn)
				for _, step := range []struct {
					wait     time.Duration
					requests int
				}{{0, 1}, {test.want - time.Second, 1}, {time.Second, 2}} {
					time.Sleep(step.wait)
					if _, err := client.copilotToken(t.Context()); err != nil {
						t.Fatal(err)
					}
					if got := len(fake.sentTo(tokenURL)); got != step.requests {
						t.Fatalf("after %v more: %d requests, want %d", step.wait, got, step.requests)
					}
				}
			})
		})
	}
}

func TestTokenIsNotFreshAfterTheClockWasSetBack(t *testing.T) {
	token := copilotToken{receivedAt: time.Now().Add(time.Hour), keepFor: 2 * time.Hour}
	if token.isFresh() {
		t.Error("still fresh")
	}
}

func TestAnswerWithoutATokenIsAnErrorAndNotKept(t *testing.T) {
	fake := &fakeCopilot{token: func(w http.ResponseWriter, _ *http.Request) { sendJSON(w, map[string]any{"refresh_in": 1500}) }}
	client := newTestClient(t, fake)
	for range 2 {
		expectAuthError(t, client, NetworkError, "GitHub answered without a Copilot token.")
	}
	if got := len(fake.sentTo(tokenURL)); got != 2 {
		t.Errorf("%d requests, want 2", got)
	}
}

// askFourTimes returns the errors of four requests for a token that arrive together.
func askFourTimes(client *Client) []error {
	errs := make([]error, 4)
	var group sync.WaitGroup
	for i := range errs {
		group.Go(func() { _, errs[i] = client.copilotToken(context.Background()) })
	}
	group.Wait()
	return errs
}

func TestSimultaneousRequestsShareOneRenewal(t *testing.T) {
	t.Setenv("MODMUX_GITHUB_TOKEN", "")
	slowly := func(answer http.HandlerFunc) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			time.Sleep(time.Second) // until all have asked
			answer(w, r)
		}
	}
	synctest.Test(t, func(t *testing.T) {
		fake := &fakeCopilot{token: slowly(refuseWith(http.StatusTooManyRequests, ""))}
		client := NewClient(inMemory{fake}, signedIn)
		expectAll(t, askFourTimes(client), "Too many requests. Please wait and try again.")
		if got := len(fake.sentTo(tokenURL)); got != 1 {
			t.Errorf("%d requests, want 1", got)
		}

		fake.token = slowly(func(w http.ResponseWriter, _ *http.Request) { sendToken(w) })
		for _, err := range askFourTimes(client) {
			if err != nil {
				t.Error(err)
			}
		}
		if got := len(fake.sentTo(tokenURL)); got != 2 {
			t.Errorf("%d requests, want 2, because an error is not kept", got)
		}
	})
}

func TestStalledExchangeEndsForEverybody(t *testing.T) {
	t.Setenv("MODMUX_GITHUB_TOKEN", "")
	synctest.Test(t, func(t *testing.T) {
		start := time.Now()
		fake := &fakeCopilot{token: func(_ http.ResponseWriter, r *http.Request) { <-r.Context().Done() }}
		client := NewClient(inMemory{fake}, signedIn)
		expectAll(t, askFourTimes(client), "GitHub did not answer in time when Modmux asked for a Copilot token.")
		if took := time.Since(start); took != exchangeTimeout {
			t.Errorf("took %v", took)
		}
	})
}

func expectAll(t *testing.T, errs []error, message string) {
	t.Helper()
	for _, err := range errs {
		if err == nil || err.Error() != message {
			t.Errorf("got %v, want %q", err, message)
		}
	}
}

func TestAnotherAccountDoesNotWaitForTheOldOne(t *testing.T) {
	oldAsked, answerOld := make(chan bool), make(chan bool)
	fake := &fakeCopilot{token: func(w http.ResponseWriter, r *http.Request) {
		githubToken := strings.TrimPrefix(r.Header.Get("Authorization"), "token ")
		if githubToken == "old" {
			oldAsked <- true
			<-answerOld
		}
		sendJSON(w, map[string]any{"token": "copilot-" + githubToken, "refresh_in": 1500})
	}}
	client := newTestClient(t, fake)
	t.Setenv("MODMUX_GITHUB_TOKEN", "old")
	oldDone := make(chan bool)
	go func() {
		_, _ = client.copilotToken(context.Background())
		oldDone <- true
	}()
	<-oldAsked

	client.Forget()
	t.Setenv("MODMUX_GITHUB_TOKEN", "new")
	expectNew := func() {
		t.Helper()
		if token, err := client.copilotToken(t.Context()); err != nil || token != "copilot-new" {
			t.Errorf("got %q, %v", token, err)
		}
	}
	expectNew()
	answerOld <- true
	<-oldDone
	expectNew()
	if got := len(fake.sentTo(tokenURL)); got != 2 {
		t.Errorf("%d requests, want 2", got)
	}
}

// acceptOnly refuses every token of Copilot but one. GitHub gives out copilot-1,
// copilot-2 and so on.
func acceptOnly(accepted *string, answer http.HandlerFunc) *fakeCopilot {
	given := 0
	return &fakeCopilot{
		models: []string{"gpt-4o"},
		token: func(w http.ResponseWriter, _ *http.Request) {
			given++
			sendJSON(w, map[string]any{"token": fmt.Sprintf("copilot-%d", given), "refresh_in": 1500})
		},
		answer: func(w http.ResponseWriter, r *http.Request) {
			if r.Header.Get("Authorization") != "Bearer "+*accepted {
				refuseWith(http.StatusUnauthorized, "unauthorized")(w, r)
				return
			}
			answer(w, r)
		},
	}
}

func TestRefusedTokenIsReplacedOnce(t *testing.T) {
	accepted := "copilot-1"
	fake := acceptOnly(&accepted, textAnswer)
	client := newTestClient(t, fake)
	for _, step := range []struct {
		accepted, want string
		tokenRequests  int
	}{
		{"copilot-1", "Hello!", 1},
		{"copilot-2", "Hello!", 2},
		{"none", "Error: authentication_error (HTTP 401) — unauthorized", 3},
	} {
		accepted = step.accepted
		answer, err := client.Chat(t.Context(), Request{Model: "gpt-4o"}, ChatOptions{})
		if err != nil || answer.Content[0].Text != step.want {
			t.Errorf("%s: got %v, %v", step.accepted, answer, err)
		}
		if got := len(fake.sentTo(tokenURL)); got != step.tokenRequests {
			t.Errorf("%s: %d token requests, want %d", step.accepted, got, step.tokenRequests)
		}
	}
}

func TestListOfModelsIsAskedForAgainWithANewToken(t *testing.T) {
	accepted := "copilot-2"
	fake := acceptOnly(&accepted, nil)
	fake.list = func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+accepted {
			refuseWith(http.StatusUnauthorized, "")(w, r)
			return
		}
		sendJSON(w, map[string]any{"data": []Model{{ID: "gpt-4o"}}})
	}
	models, err := newTestClient(t, fake).Models(t.Context(), 0)
	if err != nil || len(models) != 1 {
		t.Errorf("got %v, %v", models, err)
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
		sendToken(w)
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
		sendToken(w)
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
			sendToken(w)
		},
		answer: func(w http.ResponseWriter, _ *http.Request) { sendText(w, "ok") },
	}
	client := newTestClient(t, fake)
	if _, err := client.Chat(ctx, Request{Model: "gpt-4o"}, ChatOptions{}); !errors.Is(err, context.Canceled) {
		t.Fatalf("got %v", err)
	}
	if len(fake.sentTo(chatURL)) != 0 {
		t.Error("asked for an answer that nobody waits for")
	}
	if _, err := client.Chat(t.Context(), Request{Model: "gpt-4o"}, ChatOptions{}); err != nil {
		t.Fatal(err)
	}
	if got := len(fake.sentTo(tokenURL)); got != 1 {
		t.Errorf("%d token requests, want 1", got)
	}
}
