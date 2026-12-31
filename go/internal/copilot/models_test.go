package copilot

import (
	"context"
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
