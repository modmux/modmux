package copilot

// AuthErrorCode is the kind of an [AuthError].
type AuthErrorCode string

const (
	TokenInvalid         AuthErrorCode = "TOKEN_INVALID"
	SignInUnreadable     AuthErrorCode = "SIGN_IN_UNREADABLE"
	SubscriptionRequired AuthErrorCode = "SUBSCRIPTION_REQUIRED"
	RateLimited          AuthErrorCode = "RATE_LIMITED"
	NetworkError         AuthErrorCode = "NETWORK_ERROR"
)

// AuthError says why there is no Copilot token. Its message is meant for the user.
type AuthError struct {
	Code    AuthErrorCode
	Message string
	Cause   error // can be nil
}

func (e *AuthError) Error() string { return e.Message }
func (e *AuthError) Unwrap() error { return e.Cause }

const untrustedCertificateMessage = "TLS certificate error detected (likely a corporate proxy or VPN). " +
	"Install your organization's root certificate in the system's " +
	"certificate store, then try again. See " +
	"https://github.com/modmux/modmux/blob/main/docs/troubleshooting.md"
