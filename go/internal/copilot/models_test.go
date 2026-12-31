package copilot

import (
	"context"
	"errors"
	"net/http"
	"slices"
	"testing"
	"testing/synctest"
	"time"
)

func TestModels(t *testing.T) {
	fake := &fakeCopilot{list: func(w http.ResponseWriter, _ *http.Request) {
		sendJSON(w, map[string]any{"data": []any{
			map[string]any{"id": "b", "vendor": "Azure", "supported_endpoints": []string{"/responses"}},
			map[string]any{"id": "a"},
		}})
	}}
	models, err := newTestClient(t, fake).Models(t.Context(), 0)
	if err != nil || !slices.Equal(idsOf(models), []string{"b", "a"}) {
		t.Fatalf("got %v, %v", models, err)
	}
	if !slices.Equal(models[0].SupportedEndpoints, []string{"/responses"}) || models[1].SupportedEndpoints != nil {
		t.Errorf("got %v", models)
	}
	if got := fake.sentTo(modelsURL)[0].header.Get("Authorization"); got != "Bearer tid=made-up" {
		t.Errorf("got %q", got)
	}
}

func TestWithoutAListTheModelStaysTheSame(t *testing.T) {
	for name, list := range map[string]http.HandlerFunc{
		"an HTTP error":            refuseWith(http.StatusInternalServerError, ""),
		"an empty list":            refuseWith(http.StatusOK, `{"data":[]}`),
		"an answer without a list": refuseWith(http.StatusOK, `{}`),
		"a page that is not JSON":  refuseWith(http.StatusOK, "<html>"),
	} {
		t.Run(name, func(t *testing.T) {
			fake := &fakeCopilot{list: list, answer: textAnswer}
			client := newTestClient(t, fake)
			for _, model := range []string{"gpt-4o", "claude-sonnet-4-5-20250929"} {
				if _, err := client.Chat(t.Context(), Request{Model: model}, ChatOptions{}); err != nil {
					t.Fatal(err)
				}
			}
			if got := fake.modelsAsked(); !slices.Equal(got, []string{"gpt-4o", "claude-sonnet-4.5"}) {
				t.Errorf("got %v", got)
			}
			if got := len(fake.sentTo(modelsURL)); got != 1 {
				t.Errorf("asked %d times for the list", got)
			}
		})
	}
}

func TestListOfModelsDuringAnOutage(t *testing.T) {
	t.Setenv("MODMUX_GITHUB_TOKEN", "")
	synctest.Test(t, func(t *testing.T) {
		fake := &fakeCopilot{models: []string{"gpt-4o"}}
		client := NewClient(inMemory{fake}, signedIn)
		expect := func(wantModels, wantRequests int) {
			t.Helper()
			models, _ := client.Models(t.Context(), time.Minute)
			if requests := len(fake.sentTo(modelsURL)); len(models) != wantModels || requests != wantRequests {
				t.Errorf("got %d models after %d requests, want %d after %d", len(models), requests, wantModels, wantRequests)
			}
		}
		expect(1, 1)
		expect(1, 1)
		fake.list = func(_ http.ResponseWriter, r *http.Request) { <-r.Context().Done() }
		time.Sleep(time.Minute)
		start := time.Now()
		expect(0, 2)
		if took := time.Since(start); took != listTimeout {
			t.Errorf("waited %v", took)
		}
		expect(0, 2) // fails at once
		if len(client.LastModels()) != 1 {
			t.Error("lost the last good list")
		}
		fake.list = nil
		time.Sleep(retryListAfter)
		expect(1, 3)
	})
}

func TestSigningInHelpsTheListAtOnce(t *testing.T) {
	signIn := ""
	t.Setenv("MODMUX_GITHUB_TOKEN", "")
	client := NewClient(inMemory{&fakeCopilot{models: []string{"gpt-4o"}}},
		func(context.Context) (string, error) { return signIn, nil })
	if _, err := client.Models(t.Context(), 0); err == nil {
		t.Error("no error without a sign-in")
	}
	signIn = fakeGitHubToken
	if _, err := client.Models(t.Context(), 0); err != nil {
		t.Error(err)
	}
}

// refusedOnce refuses the first token that a request for the list has.
func refusedOnce(fake *fakeCopilot) http.HandlerFunc {
	return func(w http.ResponseWriter, _ *http.Request) {
		if len(fake.sentTo(modelsURL)) == 1 {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		sendJSON(w, map[string]any{"data": []any{map[string]string{"id": "gpt-4o"}}})
	}
}

func TestSlowRenewalDoesNotUseUpTheTimeForTheList(t *testing.T) {
	t.Setenv("MODMUX_GITHUB_TOKEN", "")
	synctest.Test(t, func(t *testing.T) {
		fake := &fakeCopilot{}
		fake.list = refusedOnce(fake)
		fake.token = func(w http.ResponseWriter, _ *http.Request) {
			time.Sleep(listTimeout + time.Second)
			sendToken(w)
		}
		if _, err := NewClient(inMemory{fake}, signedIn).Models(t.Context(), 0); err != nil {
			t.Error(err)
		}
	})
}

func TestLockedCredentialStoreAfterARefusedToken(t *testing.T) {
	t.Setenv("MODMUX_GITHUB_TOKEN", "")
	synctest.Test(t, func(t *testing.T) {
		fake := &fakeCopilot{}
		fake.list = refusedOnce(fake)
		reads := 0
		client := NewClient(inMemory{fake}, func(context.Context) (string, error) {
			if reads++; reads == 2 {
				time.Sleep(2 * listTimeout) // The user looks at the prompt, and dismisses it.
				return "", errors.New("locked")
			}
			return fakeGitHubToken, nil
		})
		_, err := client.Models(t.Context(), 0)
		if problem := new(AuthError); !errors.As(err, &problem) || problem.Code != SignInUnreadable {
			t.Errorf("got %v", err)
		}
		if _, err := client.Models(t.Context(), 0); err != nil {
			t.Errorf("after unlocking: %v", err)
		}
	})
}

func TestTokenThatIsAlwaysRefusedIsAnOutage(t *testing.T) {
	fake := &fakeCopilot{list: refuseWith(http.StatusUnauthorized, "")}
	client := newTestClient(t, fake)
	for range 2 {
		if _, err := client.Models(t.Context(), 0); err == nil {
			t.Error("no error")
		}
	}
	if got := len(fake.sentTo(modelsURL)); got != 2 {
		t.Errorf("asked %d times for the list, want 2", got)
	}
}

func TestKeptListDoesNotBecomeYounger(t *testing.T) {
	t.Setenv("MODMUX_GITHUB_TOKEN", "")
	synctest.Test(t, func(t *testing.T) {
		fake := &fakeCopilot{models: []string{"gpt-4o"}}
		client := NewClient(inMemory{fake}, signedIn)
		for range 3 {
			_, _ = client.Models(t.Context(), time.Minute)
			time.Sleep(40 * time.Second)
		}
		if got := len(fake.sentTo(modelsURL)); got != 2 {
			t.Errorf("asked %d times for the list, want 2", got)
		}
	})
}
