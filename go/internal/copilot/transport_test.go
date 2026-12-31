package copilot

import (
	"context"
	"crypto/x509"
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
	// On Linux, Go reads SSL_CERT_FILE and SSL_CERT_DIR only the first time it needs
	// the system's certificates, and would trust them in every later case.
	ignoreUserCertificates(t)
	if _, err := x509.SystemCertPool(); err != nil {
		t.Fatal(err)
	}
	server := httptest.NewTLSServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}))
	defer server.Close()
	folder := filepath.Join(t.TempDir(), "certificates [test]")
	if err := os.Mkdir(folder, 0o700); err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(folder, "certificate.pem")
	certificate := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: server.Certificate().Raw})
	if err := os.WriteFile(file, certificate, 0o600); err != nil {
		t.Fatal(err)
	}
	for name, test := range map[string]struct {
		variable, value string
		trusted         bool
	}{
		"no variable":                      {"", "", false},
		"NODE_EXTRA_CA_CERTS":              {"NODE_EXTRA_CA_CERTS", file, true},
		"NODE_EXTRA_CA_CERTS without file": {"NODE_EXTRA_CA_CERTS", file + "x", false},
		"SSL_CERT_FILE":                    {"SSL_CERT_FILE", file, true},
		"SSL_CERT_DIR":                     {"SSL_CERT_DIR", filepath.Dir(file), true},
		"NODE_TLS_REJECT_UNAUTHORIZED":     {"NODE_TLS_REJECT_UNAUTHORIZED", "0", false},
	} {
		t.Run(name, func(t *testing.T) {
			ignoreUserCertificates(t)
			if test.variable != "" {
				t.Setenv(test.variable, test.value)
			}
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
	ignoreUserCertificates(t)
	t.Setenv("MODMUX_GITHUB_TOKEN", fakeGitHubToken)
	_, err := NewClient(transportTo(server), nil).copilotToken(t.Context())
	var authError *AuthError
	if !errors.As(err, &authError) || authError.Message != untrustedCertificateMessage {
		t.Errorf("got %v", err)
	}
}

func ignoreUserCertificates(t *testing.T) {
	for _, name := range []string{"NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR"} {
		t.Setenv(name, "")
	}
}
