package gateway

import (
	"bytes"
	"encoding/json"
	"io"
	"math"
	"slices"
	"strings"
)

// copyWithStableIDs copies the events of a Responses stream and gives each item the
// ID that it had first. Copilot can change an item's ID with every event, but Codex
// uses it to know which events belong together. Everything else stays as it is.
func copyWithStableIDs(client io.Writer, events io.Reader) error {
	ids := itemIDs{}
	var frames frameSplitter
	buffer := make([]byte, 32*1024)
	for {
		read, readErr := events.Read(buffer)
		var ready []byte
		for _, frame := range frames.split(buffer[:read]) {
			ready = append(ready, ids.repair(frame)...)
		}
		if readErr == io.EOF && len(frames.unfinished) > 0 {
			ready = append(ready, ids.repair(frames.unfinished)...)
		}
		if len(ready) > 0 {
			if _, err := client.Write(ready); err != nil {
				return err
			}
		}
		if readErr == io.EOF {
			return nil
		}
		if readErr != nil {
			return readErr
		}
	}
}

// frameSplitter cuts a stream after each empty line. A line ends with \r\n, \r or \n.
type frameSplitter struct {
	unfinished []byte
	lineStart  int // of the last line in unfinished
	// afterCR means that the last part ended with \r, so \n can still belong to it.
	afterCR bool
}

func (s *frameSplitter) split(part []byte) [][]byte {
	var frames [][]byte
	if s.afterCR && len(part) > 0 {
		s.afterCR = false
		if part[0] == '\n' {
			// After a finished frame, \n is left out: an empty line alone means nothing.
			if len(s.unfinished) > 0 {
				s.unfinished = append(s.unfinished, '\n')
				s.lineStart++
			}
			part = part[1:]
		}
	}
	for len(part) > 0 {
		contents, length := measureLine(part)
		if length == contents {
			s.unfinished = append(s.unfinished, part...)
			break
		}
		s.afterCR = length == len(part) && part[length-1] == '\r'
		isEmptyLine := len(s.unfinished) == s.lineStart && contents == 0
		s.unfinished = append(s.unfinished, part[:length]...)
		s.lineStart = len(s.unfinished)
		part = part[length:]
		if isEmptyLine {
			frames = append(frames, s.unfinished)
			s.unfinished, s.lineStart = nil, 0
		}
	}
	return frames
}

// measureLine returns the length of the first line without and with its ending. They
// are the same if it has none.
func measureLine(text []byte) (contents, length int) {
	contents = bytes.IndexAny(text, "\r\n")
	if contents < 0 {
		return len(text), len(text)
	}
	if bytes.HasPrefix(text[contents:], []byte("\r\n")) {
		return contents, contents + 2
	}
	return contents, contents + 1
}

// itemIDs has the first ID of each item, by its place in the output.
type itemIDs map[int]string

// repair returns the frame unchanged if its IDs are right or it has no JSON.
func (ids itemIDs) repair(frame []byte) []byte {
	var data [][]byte
	var before, ending, after []byte // of the first line with data
	for rest := frame; len(rest) > 0; {
		contents, length := measureLine(rest)
		line := rest[:length]
		value, isData := bytes.CutPrefix(line[:contents], []byte("data:"))
		if string(line[:contents]) == "data" {
			value, isData = nil, true
		}
		switch {
		case isData:
			if data == nil {
				ending = line[contents:]
			}
			data = append(data, bytes.TrimPrefix(value, []byte(" ")))
		case data == nil:
			before = append(before, line...)
		default:
			after = append(after, line...)
		}
		rest = rest[length:]
	}
	event, isObject := asObject(bytes.TrimSpace(bytes.Join(data, []byte("\n"))))
	if !isObject || !ids.repairEvent(event) {
		return frame
	}
	return slices.Concat(before, []byte("data: "), encode(event), ending, after)
}

func (ids itemIDs) repairEvent(event map[string]json.RawMessage) (isChanged bool) {
	kind := textOf(event["type"])
	if !strings.HasPrefix(kind, "response.") {
		return false
	}
	if kind == "response.created" {
		clear(ids)
	}
	place, hasPlace := asPlace(event["output_index"])
	if hasPlace {
		if item, isObject := asObject(event["item"]); isObject && ids.repairField(item, "id", place) {
			event["item"] = encode(item)
			isChanged = true
		}
		if _, hasID := event["item_id"]; hasID && ids.repairField(event, "item_id", place) {
			isChanged = true
		}
	}
	response, _ := asObject(event["response"])
	output := itemsOf(response["output"])
	isOutputChanged := false
	for place, encoded := range output {
		if item, isObject := asObject(encoded); isObject && ids.repairField(item, "id", place) {
			output[place] = encode(item)
			isOutputChanged = true
		}
	}
	if isOutputChanged {
		response["output"] = encode(output)
		event["response"] = encode(response)
	}
	return isChanged || isOutputChanged
}

func (ids itemIDs) repairField(object map[string]json.RawMessage, name string, place int) (isChanged bool) {
	id := textOf(object[name])
	first, isKnown := ids[place]
	if !isKnown {
		if id != "" {
			ids[place] = id
		}
		return false
	}
	if id == first {
		return false
	}
	object[name] = encode(first)
	return true
}

func asPlace(value json.RawMessage) (place int, isPlace bool) {
	var number *float64
	if json.Unmarshal(value, &number) != nil || number == nil {
		return 0, false
	}
	isPlace = *number >= 0 && *number <= math.MaxInt32 && *number == math.Trunc(*number)
	return int(*number), isPlace
}
