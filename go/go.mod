module github.com/modmux/modmux/go

go 1.27.0

// Keeps the system's certificates on macOS and Windows when SSL_CERT_FILE is set.
godebug x509sslcertoverrideplatform=0

require (
	github.com/BurntSushi/toml v1.6.0
	golang.org/x/sys v0.51.0
)
