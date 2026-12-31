package copilot

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"slices"
	"strings"
)

const quotaURL = "https://api.github.com/copilot_internal/user"

// Quota says how much of Copilot an account has used.
type Quota struct {
	Entitlement      float64 `json:"entitlementRequests"`
	Used             float64 `json:"usedRequests"`
	Remaining        float64 `json:"remainingRequests"`
	PercentRemaining float64 `json:"remainingPercentage"`
	Overage          float64 `json:"overage"`
	ResetDate        string  `json:"resetDate,omitempty"`
}

// quotaSnapshot is GitHub's count for one kind of request. A field is nil if GitHub
// left it out.
type quotaSnapshot struct {
	kind             string
	Entitlement      *float64 `json:"entitlement"`
	Remaining        *float64 `json:"remaining"`
	Unlimited        *bool    `json:"unlimited"`
	OverageCount     *float64 `json:"overage_count"`
	OveragePermitted *bool    `json:"overage_permitted"`
	PercentRemaining *float64 `json:"percent_remaining"`
	ResetDate        string   `json:"reset_date"`
}

func (s quotaSnapshot) isComplete() bool {
	return s.Entitlement != nil && s.Remaining != nil && s.Unlimited != nil &&
		s.OverageCount != nil && s.OveragePermitted != nil && s.PercentRemaining != nil
}

func (s quotaSnapshot) isPlaceholder() bool {
	return *s.Entitlement == 1 && *s.Remaining == 0 && *s.PercentRemaining == 100 && *s.OverageCount == 0
}

// Quota asks GitHub about the account of a GitHub token.
func (c *Client) Quota(ctx context.Context, githubToken string) (*Quota, error) {
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, quotaURL, nil)
	if err != nil {
		return nil, err
	}
	request.Header.Set("Authorization", "Bearer "+githubToken)
	request.Header.Set("Accept", "application/json")
	request.Header.Set("User-Agent", "modmux")
	response, err := c.do(request)
	if err != nil {
		return nil, err
	}
	defer response.Body.Close()
	if !isOK(response) {
		body, _ := io.ReadAll(response.Body)
		return nil, errors.New(cmp.Or(string(body), fmt.Sprintf("HTTP %d", response.StatusCode)))
	}

	var user struct {
		ResetDate string                     `json:"quota_reset_date"`
		Snapshots map[string]json.RawMessage `json:"quota_snapshots"`
	}
	if err := json.NewDecoder(response.Body).Decode(&user); err != nil {
		return nil, fmt.Errorf("GitHub's answer about the quota cannot be read: %w", err)
	}
	largest, found := largestQuota(user.Snapshots)
	if !found {
		return nil, errors.New("GitHub did not say how much of Copilot is used")
	}
	return &Quota{
		Entitlement:      *largest.Entitlement,
		Used:             max(*largest.Entitlement-*largest.Remaining, 0),
		Remaining:        max(*largest.Remaining, 0),
		PercentRemaining: *largest.PercentRemaining,
		Overage:          *largest.OverageCount,
		ResetDate:        cmp.Or(user.ResetDate, largest.ResetDate),
	}, nil
}

func largestQuota(encoded map[string]json.RawMessage) (quotaSnapshot, bool) {
	var snapshots []quotaSnapshot
	for kind, data := range encoded {
		snapshot := quotaSnapshot{kind: kind}
		if json.Unmarshal(data, &snapshot) == nil && snapshot.isComplete() {
			snapshots = append(snapshots, snapshot)
		}
	}
	hasReal := slices.ContainsFunc(snapshots, func(s quotaSnapshot) bool { return !s.isPlaceholder() })
	if len(snapshots) == 0 || len(snapshots) > 1 && !hasReal {
		return quotaSnapshot{}, false
	}
	return slices.MinFunc(snapshots, func(a, b quotaSnapshot) int {
		return cmp.Or(
			cmp.Compare(*b.Entitlement, *a.Entitlement),
			cmp.Compare(*b.Remaining, *a.Remaining),
			strings.Compare(a.kind, b.kind),
		)
	}), true
}
