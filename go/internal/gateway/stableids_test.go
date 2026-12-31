package gateway

import (
	"bytes"
	"io"
	"strings"
	"testing"
	"testing/iotest"
)

const (
	driftingEvents = `: comment
event: response.output_item.added
data: {"type":"response.output_item.added","output_index":0,"item":{"id":"first"}}

data: {"type":"response.output_text.delta","output_index":0,"item_id":"other","delta":"<ü>"}
id: 7

data: {"type":"response.completed",
data: "response":{"output":[{"id":"last"},null]}}

data: [DONE]

data: unfinished`
	stableEvents = `: comment
event: response.output_item.added
data: {"type":"response.output_item.added","output_index":0,"item":{"id":"first"}}

data: {"delta":"<ü>","item_id":"first","output_index":0,"type":"response.output_text.delta"}
id: 7

data: {"response":{"output":[{"id":"first"},null]},"type":"response.completed"}

data: [DONE]

data: unfinished`
)

func TestCopyWithStableIDs(t *testing.T) {
	for name, newline := range map[string]string{"LF": "\n", "CR": "\r", "CRLF": "\r\n"} {
		t.Run(name, func(t *testing.T) {
			sent := strings.ReplaceAll(driftingEvents, "\n", newline)
			want := strings.ReplaceAll(stableEvents, "\n", newline)
			var whole bytes.Buffer
			if err := copyWithStableIDs(&whole, strings.NewReader(sent)); err != nil || whole.String() != want {
				t.Errorf("got %v\n%s\nwant\n%s", err, &whole, want)
			}
			var byteByByte bytes.Buffer
			if err := copyWithStableIDs(&byteByByte, iotest.OneByteReader(strings.NewReader(sent))); err != nil {
				t.Fatal(err)
			}
			// Where \r comes alone, the frame is sent before it is clear that \n follows.
			withoutCR := func(text string) string {
				return strings.ReplaceAll(strings.ReplaceAll(text, "\r\n", "\n"), "\r", "\n")
			}
			if got := withoutCR(byteByByte.String()); got != stableEvents {
				t.Errorf("byte by byte:\n%s", got)
			}
		})
	}
}

func TestCopyWithStableIDsDoesNotWaitForTheNextEvent(t *testing.T) {
	copilotEnd, copilot := io.Pipe()
	clientEnd, client := io.Pipe()
	go copyWithStableIDs(client, copilotEnd)
	defer copilot.Close()
	go io.WriteString(copilot, "data: {}\r\r")
	got := make([]byte, 100)
	if n, err := clientEnd.Read(got); string(got[:n]) != "data: {}\r\r" {
		t.Errorf("got %q, %v", got[:n], err)
	}
}
