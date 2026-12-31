package copilot

import (
	"crypto/tls"
	"crypto/x509"
	"fmt"
	"net/http"
	"os"
)

// NewTransport returns the connection to the internet that modmux uses. It follows
// HTTPS_PROXY and NO_PROXY, and trusts the system's certificates and those in the
// file NODE_EXTRA_CA_CERTS.
func NewTransport() *http.Transport {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.TLSClientConfig = &tls.Config{RootCAs: trustedCertificates()}
	transport.MaxIdleConnsPerHost = transport.MaxIdleConns
	// Bun, which runs modmux 0.9.0, sends no HTTP/2 requests either.
	transport.Protocols = new(http.Protocols)
	transport.Protocols.SetHTTP1(true)
	return transport
}

// trustedCertificates returns nil, which means the system's certificates, if there
// are no others.
func trustedCertificates() *x509.CertPool {
	path := os.Getenv("NODE_EXTRA_CA_CERTS")
	if path == "" {
		return nil
	}
	extra, err := os.ReadFile(path)
	if err != nil {
		fmt.Fprintf(os.Stderr, "Warning: Ignoring the certificates in NODE_EXTRA_CA_CERTS: %v\n", err)
		return nil
	}
	pool, err := x509.SystemCertPool()
	if err != nil {
		pool = x509.NewCertPool()
	}
	pool.AppendCertsFromPEM(extra)
	return pool
}
