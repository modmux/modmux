package gateway

import (
	"context"
	"strings"
	"sync"
	"time"

	"github.com/modmux/modmux/go/internal/copilot"
	"github.com/modmux/modmux/go/internal/credentials"
	"github.com/modmux/modmux/go/internal/logfile"
)

const (
	quotaKnown       = "authenticated"
	quotaNotSignedIn = "unauthenticated"
	quotaUnknown     = "error"

	quotaTTL = time.Minute
)

// copilotUsage is the part of /v1/usage that comes from GitHub.
type copilotUsage struct {
	Quota       copilot.Quota `json:"quota"`
	Status      string        `json:"status"`
	LastUpdated time.Time     `json:"lastUpdated"`
}

func newCopilotUsage(status string, quota copilot.Quota) *copilotUsage {
	return &copilotUsage{Quota: quota, Status: status, LastUpdated: currentTime()}
}

// quotaCache keeps GitHub's answer for a while.
type quotaCache struct {
	client  *copilot.Client
	signIns credentials.Store

	mu         sync.Mutex
	kept       *copilotUsage // nil if there is none
	keptFor    string        // the GitHub token it belongs to
	keptAt     time.Time
	generation int // changes with every forget
}

func (q *quotaCache) forget() {
	q.mu.Lock()
	defer q.mu.Unlock()
	q.kept = nil
	q.generation++
}

func (q *quotaCache) load(ctx context.Context) *copilotUsage {
	token := credentials.TokenFromVariable()
	if token == "" {
		signIn, err := q.signIns.Load(ctx)
		if err != nil {
			logfile.WriteDetails(logfile.Warn, "Could not read the stored token", map[string]any{"error": err.Error()})
			return newCopilotUsage(quotaUnknown, copilot.Quota{})
		}
		if !signIn.IsValid() {
			return newCopilotUsage(quotaNotSignedIn, copilot.Quota{})
		}
		token = signIn.AccessToken
	}

	q.mu.Lock()
	kept, keptFor, keptAt, generation := q.kept, q.keptFor, q.keptAt, q.generation
	q.mu.Unlock()
	if kept != nil && keptFor == token && time.Since(keptAt) < quotaTTL {
		return kept
	}

	// Later requests use the answer too, so it does not matter if this client leaves.
	quota, err := q.client.Quota(context.WithoutCancel(ctx), token)
	if err != nil {
		status := quotaUnknown
		if isSignInProblem(err) {
			status = quotaNotSignedIn
		}
		logfile.WriteDetails(logfile.Warn, "Failed to fetch Copilot quota", map[string]any{
			"status": status, "error": err.Error(),
		})
		return newCopilotUsage(status, copilot.Quota{})
	}
	loaded := newCopilotUsage(quotaKnown, *quota)
	q.mu.Lock()
	defer q.mu.Unlock()
	if generation == q.generation {
		q.kept, q.keptFor, q.keptAt = loaded, token, time.Now()
	}
	return loaded
}

func isSignInProblem(err error) bool {
	return containsAny(strings.ToLower(err.Error()),
		"401", "403", "unauthorized", "forbidden", "authentication",
		"invalid token", "expired token", "not logged in")
}
