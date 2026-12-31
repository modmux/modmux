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
	if len(models) == 0 {
		var requested string
		_ = json.Unmarshal(body["model"], &requested)
		models = []string{requested}
	}
	var candidates []candidate
	for _, model := range models {
		candidates = append(candidates, candidate{model: model, endpoint: responsesEndpoint})
	}
	response, _, err := c.postToFirstModel(ctx, candidates, func(candidate candidate) post {
		forModel := maps.Clone(body)
		forModel["model"], _ = marshal(candidate.model)
		return post{body: forModel}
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
