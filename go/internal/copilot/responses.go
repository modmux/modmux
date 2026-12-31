package copilot

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"maps"
	"net/http"
	"strings"
)

// Responses sends a request in the format of OpenAI's Responses API and returns
// Copilot's answer unchanged, also if that is an HTTP error. The caller must close
// its body. It tries the models in order, or the one in body if there are none.
func (c *Client) Responses(ctx context.Context, body map[string]json.RawMessage, models []string) (*http.Response, error) {
	token, err := c.copilotToken(ctx)
	if err != nil {
		return nil, err
	}
	if len(models) == 0 {
		var requested string
		_ = json.Unmarshal(body["model"], &requested)
		models = []string{requested}
	}
	response, err := c.postToFirstModel(ctx, responsesURL, token, false, models,
		func(model string) any {
			forModel := maps.Clone(body)
			forModel["model"], _ = marshal(model)
			return forModel
		})
	if refused := new(refusal); errors.As(err, &refused) {
		return &http.Response{
			StatusCode: refused.status,
			Header:     refused.header,
			Body:       io.NopCloser(strings.NewReader(refused.body)),
		}, nil
	}
	return response, err
}
