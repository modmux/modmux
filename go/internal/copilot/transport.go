package copilot

import (
	"crypto/tls"
	"crypto/x509"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
)

// NewTransport returns the connection to the internet that modmux uses. It follows
// HTTPS_PROXY and NO_PROXY, and trusts the system's certificates and those that
// NODE_EXTRA_CA_CERTS, SSL_CERT_FILE and SSL_CERT_DIR name.
func NewTransport() *http.Transport {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.TLSClientConfig = &tls.Config{RootCAs: trustedCertificates()}
	transport.MaxIdleConnsPerHost = transport.MaxIdleConns
	transport.TLSHandshakeTimeout = 0 // maxSilence limits it
	// Bun, which runs modmux 0.9.0, sends no HTTP/2 requests either.
	transport.Protocols = new(http.Protocols)
	transport.Protocols.SetHTTP1(true)
	return transport
}

// trustedCertificates adds the user's certificates to the system's. It returns nil,
// which means the system's certificates, if there are no others.
func trustedCertificates() *x509.CertPool {
	var added []byte
	if path := os.Getenv("NODE_EXTRA_CA_CERTS"); path != "" {
		certificates, err := os.ReadFile(path)
		if err != nil {
			fmt.Fprintf(os.Stderr, "Warning: Ignoring the certificates in NODE_EXTRA_CA_CERTS: %v\n", err)
		}
		added = append(added, certificates...)
	}
	// Go itself reads these only on Linux, where both together replace the system's.
	paths := []string{os.Getenv("SSL_CERT_FILE")}
	for _, folder := range filepath.SplitList(os.Getenv("SSL_CERT_DIR")) {
		files, _ := os.ReadDir(folder)
		for _, file := range files {
			paths = append(paths, filepath.Join(folder, file.Name()))
		}
	}
	for _, path := range paths {
		certificates, _ := os.ReadFile(path)
		added = append(append(added, '\n'), certificates...)
	}

	pool, err := x509.SystemCertPool()
	if err != nil {
		pool = x509.NewCertPool()
	}
	if !pool.AppendCertsFromPEM(added) {
		return nil
	}
	return pool
}
