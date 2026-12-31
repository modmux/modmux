package copilot

import (
	"context"
	"io"
	"net/http"
	"testing"
	"testing/synctest"
	"time"
)

type transportFunc func(*http.Request) (*http.Response, error)

func (f transportFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestSilenceBeforeTheAnswer(t *testing.T) {
	t.Setenv("MODMUX_GITHUB_TOKEN", "")
	synctest.Test(t, func(t *testing.T) {
		fake := &fakeCopilot{models: claudeAndGPT, answer: func(_ http.ResponseWriter, r *http.Request) {
			<-r.Context().Done()
		}}
		start := time.Now()
		_, err := NewClient(inMemory{fake}, signedIn).Chat(t.Context(), Request{Model: "gpt-4.1"}, ChatOptions{})
		if err != errTimedOut || time.Since(start) != maxSilence {
			t.Errorf("got %v after %v", err, time.Since(start))
		}
	})
}

func TestSilenceInTheAnswer(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		writer := make(chan *io.PipeWriter, 1)
		client := NewClient(transportFunc(func(r *http.Request) (*http.Response, error) {
			body, w := io.Pipe()
			context.AfterFunc(r.Context(), func() { w.CloseWithError(r.Context().Err()) })
			writer <- w
			return &http.Response{StatusCode: 200, Body: body}, nil
		}), signedIn)
		request, _ := http.NewRequestWithContext(t.Context(), http.MethodGet, chatURL, nil)
		response, err := client.do(request)
		if err != nil {
			t.Fatal(err)
		}
		defer response.Body.Close()

		time.Sleep(2 * maxSilence) // The caller is slow, not Copilot.
		w := <-writer
		go func() {
			for range 2 {
				time.Sleep(maxSilence - time.Second)
				_, _ = w.Write([]byte("x"))
			}
		}()
		start := time.Now()
		text, err := io.ReadAll(response.Body)
		if string(text) != "xx" || err != errTimedOut {
			t.Errorf("got %q, %v", text, err)
		}
		if waited := time.Since(start); waited != 3*maxSilence-2*time.Second {
			t.Errorf("waited %v", waited)
		}
	})
}
