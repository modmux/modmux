module github.com/modmux/modmux/go

go 1.27.0

// Keeps the system's certificates on macOS and Windows when SSL_CERT_FILE is set.
godebug x509sslcertoverrideplatform=0
