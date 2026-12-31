package gateway

import (
	"encoding/json"
	"errors"
	"io/fs"
	"maps"
	"math"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/modmux/modmux/go/internal/config"
	"github.com/modmux/modmux/go/internal/files"
	"github.com/modmux/modmux/go/internal/logfile"
)

// clientLeft is the status of a request whose client disconnected before the
// answer, which is neither a success nor an error.
const clientLeft = 0

// usageNumbers is what /v1/usage answers, and what usage.json has.
type usageNumbers struct {
	Process struct {
		StartedAt time.Time `json:"started_at"`
		UpdatedAt time.Time `json:"updated_at"`
	} `json:"process"`
	Totals struct {
		Requests int `json:"requests"`
		Success  int `json:"success"`
		Errors   int `json:"errors"`
	} `json:"totals"`
	Endpoints map[string]endpointUsage `json:"endpoints"`
	Models    map[string]int           `json:"models"`
	Agents    map[agent]int            `json:"agents"`
	Copilot   *copilotUsage            `json:"github_copilot,omitempty"`
}

type endpointUsage struct {
	Calls  int `json:"calls"`
	Status struct {
		Success     int `json:"2xx"`
		ClientError int `json:"4xx"`
		ServerError int `json:"5xx"`
	} `json:"status"`
	Latency latency `json:"latency_ms"`
}

type latency struct {
	Count   int     `json:"count"`
	Min     float64 `json:"min"`
	Max     float64 `json:"max"`
	Average float64 `json:"avg"`
}

func (l latency) with(ms float64) latency {
	if l.Count == 0 {
		return latency{1, ms, ms, ms}
	}
	return latency{
		Count:   l.Count + 1,
		Min:     min(l.Min, ms),
		Max:     max(l.Max, ms),
		Average: (l.Average*float64(l.Count) + ms) / float64(l.Count+1),
	}
}

func (l latency) rounded() latency {
	round := func(ms float64) float64 { return math.Round(ms*1000) / 1000 }
	return latency{l.Count, round(l.Min), round(l.Max), round(l.Average)}
}

// usage counts the requests to the gateway.
type usage struct {
	mu      sync.Mutex
	numbers usageNumbers
}

func newUsage() *usage {
	u := &usage{}
	u.numbers.Process.StartedAt = currentTime()
	u.numbers.Process.UpdatedAt = currentTime()
	u.numbers.addMissingMaps()
	return u
}

func (n *usageNumbers) addMissingMaps() {
	if n.Endpoints == nil {
		n.Endpoints = map[string]endpointUsage{}
	}
	if n.Models == nil {
		n.Models = map[string]int{}
	}
	if n.Agents == nil {
		n.Agents = map[agent]int{}
	}
}

func currentTime() time.Time { return time.Now().UTC().Truncate(time.Millisecond) }

func (u *usage) record(path string, status int, took time.Duration, model string, from agent) {
	u.mu.Lock()
	defer u.mu.Unlock()
	numbers := &u.numbers
	endpoint := numbers.Endpoints[path]
	endpoint.Calls++
	numbers.Totals.Requests++
	switch status / 100 {
	case 2:
		endpoint.Status.Success++
		numbers.Totals.Success++
	case 4:
		endpoint.Status.ClientError++
		numbers.Totals.Errors++
	case 5:
		endpoint.Status.ServerError++
		numbers.Totals.Errors++
	}
	if status != clientLeft {
		endpoint.Latency = endpoint.Latency.with(float64(took) / float64(time.Millisecond))
	}
	numbers.Endpoints[path] = endpoint
	if strings.TrimSpace(model) != "" {
		numbers.Models[model]++
	}
	if from != "" {
		numbers.Agents[from]++
	}
	numbers.Process.UpdatedAt = currentTime()
}

func (u *usage) soFar() usageNumbers {
	u.mu.Lock()
	defer u.mu.Unlock()
	numbers := u.numbers
	numbers.Endpoints = maps.Clone(numbers.Endpoints)
	numbers.Models = maps.Clone(numbers.Models)
	numbers.Agents = maps.Clone(numbers.Agents)
	for path, endpoint := range numbers.Endpoints {
		endpoint.Latency = endpoint.Latency.rounded()
		numbers.Endpoints[path] = endpoint
	}
	return numbers
}

func (g *Gateway) usageSoFar(c *call) answer {
	numbers := g.usage.soFar()
	numbers.Copilot = g.quota.load(c.ctx)
	return jsonAnswer(http.StatusOK, numbers)
}

func (u *usage) keep(settings config.UsageMetrics) (finish func()) {
	if !settings.Persist {
		return func() {}
	}
	path := filepath.Join(config.Dir(), "usage.json")
	if settings.FilePath != nil {
		path = *settings.FilePath
	}
	u.read(path)
	ticker := time.NewTicker(time.Duration(settings.SnapshotIntervalMs) * time.Millisecond)
	finished := make(chan struct{})
	var saving sync.WaitGroup
	saving.Go(func() {
		for {
			select {
			case <-ticker.C:
				u.save(path)
			case <-finished:
				return
			}
		}
	})
	return func() {
		ticker.Stop()
		close(finished)
		saving.Wait()
		u.save(path)
	}
}

func (u *usage) read(path string) {
	contents, err := os.ReadFile(path)
	if errors.Is(err, fs.ErrNotExist) {
		return
	}
	var saved usageNumbers
	if err == nil {
		err = json.Unmarshal(contents, &saved)
	}
	if err != nil {
		logUsageProblem("Failed to read persisted usage metrics", path, err)
		return
	}
	saved.addMissingMaps()
	u.mu.Lock()
	defer u.mu.Unlock()
	u.numbers = saved
}

func (u *usage) save(path string) {
	contents, err := json.MarshalIndent(u.soFar(), "", "  ")
	if err == nil {
		err = files.Write(path, append(contents, '\n'), 0)
	}
	if err != nil {
		logUsageProblem("Failed to persist usage metrics", path, err)
	}
}

func logUsageProblem(message, path string, err error) {
	logfile.WriteDetails(logfile.Warn, message, map[string]any{"error": err.Error(), "path": path})
}
