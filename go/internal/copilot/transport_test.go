package copilot

import (
	"context"
	"encoding/pem"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

// transportTo connects to the server, whatever the address of a request.
func transportTo(server *httptest.Server) *http.Transport {
	transport := NewTransport()
	transport.DialContext = func(ctx context.Context, network, _ string) (net.Conn, error) {
		return new(net.Dialer).DialContext(ctx, network, server.Listener.Addr().String())
	}
	return transport
}

func TestTrustedCertificates(t *testing.T) {
	server := httptest.NewTLSServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}))
	defer server.Close()
	file := filepath.Join(t.TempDir(), "certificate.pem")
	certificate := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: server.Certificate().Raw})
	if err := os.WriteFile(file, certificate, 0o600); err != nil {
		t.Fatal(err)
	}
	for name, test := range map[string]struct {
		file    string
		trusted bool
	}{
		"in NODE_EXTRA_CA_CERTS": {file, true},
		"no NODE_EXTRA_CA_CERTS": {"", false},
		"missing file":           {file + "x", false},
	} {
		t.Run(name, func(t *testing.T) {
			t.Setenv("NODE_EXTRA_CA_CERTS", test.file)
			t.Setenv("NODE_TLS_REJECT_UNAUTHORIZED", "0")
			client := http.Client{Transport: transportTo(server)}
			// The test server's certificate is for this name.
			response, err := client.Get("https://example.com/")
			if err == nil {
				response.Body.Close()
			}
			if trusted := err == nil; trusted != test.trusted {
				t.Errorf("got %v", err)
			}
		})
	}
}

func TestUntrustedCertificateIsExplained(t *testing.T) {
	server := httptest.NewTLSServer(http.NotFoundHandler())
	defer server.Close()
	t.Setenv("NODE_EXTRA_CA_CERTS", "")
	t.Setenv("MODMUX_GITHUB_TOKEN", fakeGitHubToken)
	_, err := NewClient(transportTo(server), nil).copilotToken(t.Context())
	var authError *AuthError
	if !errors.As(err, &authError) || authError.Message != untrustedCertificateMessage {
		t.Errorf("got %v", err)
	}
}
