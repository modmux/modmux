package copilot

import (
	"context"
	"errors"
	"io"
	"net/http"
	"time"
)

// maxSilence is how long to wait for the next bytes of an answer. Bun, which runs
// modmux 0.9.0, has the same limit.
const maxSilence = 5 * time.Minute

var errTimedOut = errors.New("The operation timed out.")

// do sends the request and ends it after maxSilence. The time that the caller takes
// between two reads of the body does not count.
func (c *Client) do(request *http.Request) (*http.Response, error) {
	ctx, cancel := context.WithCancelCause(request.Context())
	timer := time.AfterFunc(maxSilence, func() { cancel(errTimedOut) })
	response, err := c.http.Do(request.WithContext(ctx))
	timer.Stop()
	if err != nil {
		cancel(nil)
		return nil, timeoutOr(ctx, err)
	}
	response.Body = &impatientBody{ReadCloser: response.Body, ctx: ctx, cancel: cancel, timer: timer}
	return response, nil
}

func timeoutOr(ctx context.Context, err error) error {
	if context.Cause(ctx) == errTimedOut {
		return errTimedOut
	}
	return err
}

type impatientBody struct {
	io.ReadCloser
	ctx    context.Context
	cancel context.CancelCauseFunc
	timer  *time.Timer
}

func (b *impatientBody) Read(p []byte) (int, error) {
	b.timer.Reset(maxSilence)
	n, err := b.ReadCloser.Read(p)
	b.timer.Stop()
	if err != nil && err != io.EOF {
		err = timeoutOr(b.ctx, err)
	}
	return n, err
}

func (b *impatientBody) Close() error {
	b.timer.Stop()
	b.cancel(nil)
	return b.ReadCloser.Close()
}
