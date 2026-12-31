package process

import (
	"os/exec"
	"testing"
)

func TestRunSucceedsWhileAChildHoldsTheOutput(t *testing.T) {
	if _, err := exec.LookPath("sh"); err != nil {
		t.Skip("needs sh")
	}
	result, err := Run(t.Context(), Options{}, "sh", "-c", "sleep 2 & echo started")
	if err != nil || !result.OK() || result.Stdout != "started\n" {
		t.Errorf("got %+v, %v", result, err)
	}
}
