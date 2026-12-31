package gateway

import (
	"bytes"
	"cmp"
	"encoding/json"
	"errors"
	"io"
	"net/http"

	"github.com/modmux/modmux/go/internal/copilot"
	"github.com/modmux/modmux/go/internal/service"
)

// answer is what a client gets.
type answer struct {
	status int
	header http.Header
	body   []byte
	// stream, if there is one, writes the body instead. Each write reaches the
	// client at once, and waits while the client does not read. After an error, the
	// client sees a broken connection.
	stream func(io.Writer) error
}

func (a answer) send(w http.ResponseWriter) {
	for name, values := range a.header {
		w.Header()[name] = values
	}
	w.WriteHeader(a.status)
	if a.stream == nil {
		_, _ = w.Write(a.body)
		return
	}
	client := flushingWriter{w, http.NewResponseController(w)}
	// The headers go first, because the first event of a stream may take a while.
	_ = client.flush()
	if err := a.stream(client); err != nil {
		panic(http.ErrAbortHandler) // closes the connection without a stack trace
	}
}

type flushingWriter struct {
	http.ResponseWriter
	controller *http.ResponseController
}

func (w flushingWriter) flush() error { return w.controller.Flush() }

func (w flushingWriter) Write(data []byte) (int, error) {
	written, err := w.ResponseWriter.Write(data)
	if err != nil {
		return written, err
	}
	return written, w.flush()
}

func jsonAnswer(status int, body any) answer {
	return answer{
		status: status,
		header: http.Header{"Content-Type": {"application/json"}},
		body:   encode(body),
	}
}

// encode is json.Marshal without its escaping of <, > and &.
func encode(value any) []byte {
	var buffer bytes.Buffer
	encoder := json.NewEncoder(&buffer)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(value); err != nil {
		panic(err) // Everything that the gateway encodes can be encoded.
	}
	return bytes.TrimSuffix(buffer.Bytes(), []byte("\n"))
}

func eventStream(stream func(io.Writer) error) answer {
	return answer{
		status: http.StatusOK,
		header: http.Header{
			"Content-Type":                 {"text/event-stream"},
			"Cache-Control":                {"no-cache, no-store, must-revalidate"},
			"Connection":                   {"keep-alive"},
			"X-Content-Type-Options":       {"nosniff"},
			"Access-Control-Allow-Origin":  {"*"},
			"Access-Control-Allow-Methods": {"GET, POST"},
			"Access-Control-Allow-Headers": {"Content-Type, Authorization"},
			// These ask proxies such as nginx to pass on each event at once.
			"X-Accel-Buffering": {"no"},
			"Proxy-Buffering":   {"off"},
			"Fastcgi-Buffering": {"off"},
		},
		stream: stream,
	}
}

type anthropicErrorBody struct {
	Type  string `json:"type"` // "error"
	Error struct {
		Type    string  `json:"type"`
		Message string  `json:"message"`
		Param   *string `json:"param"`
	} `json:"error"`
}

func newAnthropicError(kind, message, param string) anthropicErrorBody {
	body := anthropicErrorBody{Type: "error"}
	body.Error.Type, body.Error.Message = kind, message
	if param != "" {
		body.Error.Param = &param
	}
	return body
}

// anthropicError names the field that is wrong in param, or has "" there.
func anthropicError(status int, kind, message, param string) answer {
	return jsonAnswer(status, newAnthropicError(kind, message, param))
}

func invalidForAnthropic(message, param string) answer {
	return anthropicError(http.StatusBadRequest, "invalid_request_error", message, param)
}

// unknownPath tells an older modmux apart from other programs.
func unknownPath() answer {
	return jsonAnswer(http.StatusNotFound, json.RawMessage(service.UnknownPathAnswer))
}

type openAIErrorBody struct {
	Error openAIErrorDetail `json:"error"`
}

type openAIErrorDetail struct {
	Message string `json:"message"`
	Type    string `json:"type"`
	Code    string `json:"code"`
}

func openAIError(status int, message, kind, code string) answer {
	return jsonAnswer(status, openAIErrorBody{openAIErrorDetail{message, kind, code}})
}

func openAIErrorKind(status int) (kind, code string) {
	switch status {
	case http.StatusBadRequest:
		return "invalid_request_error", "invalid_value"
	case http.StatusUnauthorized:
		return "authentication_error", "invalid_api_key"
	case http.StatusForbidden:
		return "permission_error", "permission_denied"
	case http.StatusTooManyRequests:
		return "rate_limit_error", "rate_limit_exceeded"
	case http.StatusServiceUnavailable:
		return "api_error", "service_unavailable"
	}
	return "api_error", "upstream_error"
}

// failureForOpenAI tells a client why there is no answer.
func failureForOpenAI(err error) answer {
	failure := new(copilot.Failure)
	if !errors.As(err, &failure) {
		return unavailableForOpenAI(err)
	}
	kind, code := openAIErrorKind(failure.Status)
	return openAIError(failure.Status, failure.Message, kind, cmp.Or(failure.Code, code))
}

func invalidForOpenAI(message string) answer {
	return openAIError(http.StatusBadRequest, message, "invalid_request_error", "invalid_value")
}

func unavailableForOpenAI(err error) answer {
	return openAIError(http.StatusServiceUnavailable, err.Error(), "api_error", "service_unavailable")
}
