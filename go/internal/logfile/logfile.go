// Package logfile writes and reads modmux.log, one JSON object per line.
package logfile

import (
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/modmux/modmux/go/internal/config"
)

const (
	Debug = "debug"
	Info  = "info"
	Warn  = "warn"
	Error = "error"
)

var levels = []string{Debug, Info, Warn, Error}

// Level is the lowest level that Write keeps.
var Level = Info

type entry struct {
	Time    time.Time `json:"ts"`
	Level   string    `json:"level"`
	Message string    `json:"msg"`
}

// Write adds a line. It never fails, because logging must not stop modmux.
func Write(level, message string) { WriteDetails(level, message, nil) }

// WriteDetails is Write with more fields in the line.
func WriteDetails(level, message string, details map[string]any) {
	if slices.Index(levels, level) < slices.Index(levels, Level) {
		return
	}
	line, err := json.Marshal(entry{time.Now().UTC().Truncate(time.Millisecond), level, message})
	if len(details) > 0 && err == nil {
		var fields []byte
		fields, err = json.Marshal(details)
		line = slices.Concat(line[:len(line)-1], []byte(","), fields[min(1, len(fields)):])
	}
	if err != nil || os.MkdirAll(config.Dir(), 0o777) != nil {
		return
	}
	file, err := os.OpenFile(filepath.Join(config.Dir(), "modmux.log"), os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o666)
	if err != nil {
		return
	}
	defer file.Close()
	file.Write(append(line, '\n'))
}

// ServicePath is where the login service logs.
func ServicePath() string { return filepath.Join(config.ServiceDir(), "modmux.log") }

// LastErrorSince returns the last error that the login service logged at or
// after since, or "".
func LastErrorSince(since time.Time) string {
	contents, err := os.ReadFile(ServicePath())
	if err != nil {
		return ""
	}
	since = since.Truncate(time.Millisecond) // As precise as the log
	for _, line := range slices.Backward(strings.Split(string(contents), "\n")) {
		var logged entry
		if json.Unmarshal([]byte(line), &logged) != nil {
			continue // A crash can write lines that are not JSON.
		}
		if logged.Time.Before(since) {
			return ""
		}
		if logged.Level == Error {
			return logged.Message
		}
	}
	return ""
}
