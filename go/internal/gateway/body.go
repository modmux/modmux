package gateway

import (
	"bytes"
	"cmp"
	"encoding/json"
	jsonv2 "encoding/json/v2"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
)

// body is the JSON object that a client sent.
type body struct {
	raw    []byte
	fields map[string]json.RawMessage
	// problem says why there is no object, or is "".
	problem string
}

// maxReserved limits the memory for a body that has not arrived, because its length
// is only what the client says.
const maxReserved = 1 << 20

func readBody(r *http.Request) body {
	raw := bytes.NewBuffer(make([]byte, 0, min(max(r.ContentLength, 0), maxReserved)+bytes.MinRead))
	_, err := io.Copy(raw, r.Body)
	read := body{raw: bytes.TrimPrefix(raw.Bytes(), []byte("\ufeff"))}
	switch trimmed := bytes.TrimSpace(read.raw); {
	case err != nil || len(trimmed) == 0 || string(trimmed) == "null":
		read.problem = "Invalid JSON body"
	case trimmed[0] == '{':
		if json.Unmarshal(trimmed, &read.fields) != nil {
			read.problem = "Invalid JSON body"
		}
	case !json.Valid(trimmed):
		read.problem = "Invalid JSON body"
	case trimmed[0] != '[': // A list counts as an object without fields.
		read.problem = "Request body is required"
	}
	return read
}

// decode fails with a message for the user if a field has the wrong type.
func (b body) decode(request any) error {
	// As in JavaScript, names in other capitals are other fields.
	err := jsonv2.Unmarshal(b.raw, request, json.DefaultOptionsV1(), jsonv2.MatchCaseInsensitiveNames(false))
	if wrong := new(json.UnmarshalTypeError); errors.As(err, &wrong) {
		field := cmp.Or(strings.TrimPrefix(wrong.Field, "."), "messages")
		return fmt.Errorf("The request has a value of the wrong type (%s) in %s", wrong.Value, field)
	}
	return err
}

// text returns a field that is text, or "".
func (b body) text(name string) string { return textOf(b.fields[name]) }

func (b body) hasItems(name string) bool { return hasItems(b.fields[name]) }

func (b body) isPositive(name string) bool {
	var number float64
	return json.Unmarshal(b.fields[name], &number) == nil && number > 0
}

// textOf returns "" for JSON that is not text.
func textOf(value json.RawMessage) string {
	text, _ := asText(value)
	return text
}

func asText(value json.RawMessage) (text string, isText bool) {
	if len(value) == 0 || value[0] != '"' {
		return "", false
	}
	return text, json.Unmarshal(value, &text) == nil
}

func hasItems(value json.RawMessage) bool {
	return isList(value) && len(bytes.TrimSpace(value[1:len(value)-1])) > 0
}

func isList(value json.RawMessage) bool { return len(value) > 0 && value[0] == '[' }

// itemsOf returns nothing for JSON that is not a list.
func itemsOf(value json.RawMessage) []json.RawMessage {
	if !isList(value) {
		return nil
	}
	var items []json.RawMessage
	_ = json.Unmarshal(value, &items)
	return items
}

func asObject(value json.RawMessage) (fields map[string]json.RawMessage, isObject bool) {
	if len(value) == 0 || value[0] != '{' {
		return nil, false
	}
	return fields, json.Unmarshal(value, &fields) == nil
}
