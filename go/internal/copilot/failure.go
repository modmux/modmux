package copilot

import (
	"cmp"
	"encoding/json"
	"fmt"
	"net/http"
	"regexp"
	"strings"
)

// Failure says why there is no answer from a model that Copilot has only on
// /responses: Copilot refused the request, or its answer failed.
type Failure struct {
	Status  int // the HTTP status for the client
	Message string
	Code    string // Copilot's own code, such as "model_not_supported", or ""
}

func (f *Failure) Error() string { return f.Message }

// AnthropicType returns the type that Anthropic's API gives such an error.
func (f *Failure) AnthropicType() string { return anthropicErrorType(f.Status) }

func anthropicErrorType(status int) string {
	switch status {
	case http.StatusBadRequest:
		return "invalid_request_error"
	case http.StatusUnauthorized:
		return "authentication_error"
	case http.StatusForbidden:
		return "permission_error"
	case http.StatusTooManyRequests:
		return "rate_limit_error"
	case http.StatusServiceUnavailable:
		return "overloaded_error"
	}
	return "api_error"
}

// failureOf reads the message from a JSON error, or takes the whole body.
func failureOf(refused *refusal) *Failure {
	failure := &Failure{
		Status:  refused.status,
		Message: cmp.Or(strings.TrimSpace(refused.body), fmt.Sprintf("GitHub Copilot answered HTTP %d.", refused.status)),
	}
	var body struct {
		Error struct {
			Message any `json:"message"`
			Code    any `json:"code"`
		} `json:"error"`
	}
	if json.Unmarshal([]byte(refused.body), &body) != nil {
		return failure
	}
	if message, isText := body.Error.Message.(string); isText {
		failure.Message = message
	}
	failure.Code, _ = body.Error.Code.(string)
	return failure
}

// responsesError is a problem that Copilot reports with HTTP status 200.
type responsesError struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

func (e responsesError) failure() *Failure {
	return &Failure{
		Status:  statusOf(e.Code),
		Message: cmp.Or(e.Message, "GitHub Copilot could not finish the answer."),
		Code:    e.Code,
	}
}

// refusedRequestCode matches OpenAI's codes for a problem with the request itself.
var refusedRequestCode = regexp.MustCompile(`^invalid_|image|policy|^context_length_exceeded$|^data_residency_mismatch$`)

func statusOf(code string) int {
	switch {
	case code == "rate_limit_exceeded":
		return http.StatusTooManyRequests
	// A client should not repeat these requests, as it would after a 5xx status.
	case refusedRequestCode.MatchString(code):
		return http.StatusBadRequest
	}
	return http.StatusBadGateway
}
