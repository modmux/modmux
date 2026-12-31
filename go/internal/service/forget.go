package service

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"

	"github.com/modmux/modmux/go/internal/config"
)

const (
	// ForgetPath makes a running modmux drop what it keeps in memory for the account.
	ForgetPath = "/auth/forget"
	// UnknownPathAnswer is what every version answers to a path that it does not
	// know, which tells an older modmux apart from other programs.
	UnknownPathAnswer = `{"type":"error","error":{"type":"invalid_request_error","message":"Not found","param":null}}`
)

// ForgetAnswer is what a modmux answers on ForgetPath.
type ForgetAnswer struct {
	Status            string `json:"status"` // "forgotten"
	UsesTokenVariable bool   `json:"usesTokenVariable"`
}

// Forgetting is what ForgetSignIn found.
type Forgetting int

const (
	NothingRunning Forgetting = iota
	Forgot
	UsesTokenVariable
)

// ForgetSignIn makes a running modmux forget its tokens. Call it after the saved
// sign-in was deleted, because modmux reads that again. It fails if a modmux is
// running that did not confirm.
func ForgetSignIn(ctx context.Context, manager Manager, background *Background) (Forgetting, error) {
	servicePort := config.ServicePort()
	ports := map[int]bool{servicePort: true}
	daemonPort := background.Port()
	if daemonPort != 0 {
		ports[daemonPort] = true
	}
	if settings, err := config.Load(); err == nil {
		ports[settings.Port] = true
	}

	confirmed := map[int]bool{}
	olderPort, result := 0, NothingRunning
	for port := range ports {
		body, answered := PostToLocalPort(port, ForgetPath)
		if !answered {
			continue
		}
		var answer ForgetAnswer
		if string(body) == UnknownPathAnswer {
			olderPort = port
		} else if json.Unmarshal(body, &answer) == nil && answer.Status == "forgotten" {
			confirmed[port] = true
			result = max(result, Forgot)
			if answer.UsesTokenVariable {
				result = UsesTokenVariable
			}
		}
	}

	// Another user's modmux can answer too, so only the right port counts.
	daemonConfirmed := confirmed[daemonPort] || daemonPort == 0 && len(confirmed) > 0
	if background.IsRunning() && !daemonConfirmed || manager.IsRunning(ctx) && !confirmed[servicePort] {
		return result, errors.New("Modmux is still running and did not confirm that it forgot your sign-in, so it can keep using the account it had. Run 'modmux stop' to end that.")
	}
	// The login service cannot be checked on every computer.
	if olderPort != 0 {
		return result, fmt.Errorf("An older Modmux is running on port %d and cannot forget your sign-in. If you started it, run 'modmux stop'. If that does not end it, end the process yourself.", olderPort)
	}
	return result, nil
}
