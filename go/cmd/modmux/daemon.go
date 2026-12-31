package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"os/signal"
	"slices"
	"syscall"
	"time"

	"github.com/modmux/modmux/go/internal/config"
	"github.com/modmux/modmux/go/internal/credentials"
	"github.com/modmux/modmux/go/internal/files"
	"github.com/modmux/modmux/go/internal/logfile"
	"github.com/modmux/modmux/go/internal/service"
)

const howToSignInAndStart = "Run 'modmux auth login', then 'modmux start'."

// runDaemon is the background process. It stands in for the gateway: it answers
// only what the commands of this program ask it.
func runDaemon(args []string) error {
	// A service manager that cannot end its own processes needs the PID.
	if i := slices.Index(args, "--pid-file"); i >= 0 && i+1 < len(args) {
		if err := files.Write(args[i+1], fmt.Appendln(nil, os.Getpid()), 0); err != nil {
			logfile.Write(logfile.Warn, fmt.Sprintf("Could not write %s: %v", args[i+1], err))
		}
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	if credentials.TokenFromVariable() == "" {
		token, err := readSignIn(ctx)
		if err != nil {
			return err
		}
		if !token.IsValid() {
			logfile.Write(logfile.Error, "Nobody is signed in, or the sign-in has expired, so the daemon did not start. "+howToSignInAndStart)
			return nil // After an error, systemd would start it again and again.
		}
	}
	if err := serve(ctx); err != nil {
		logfile.Write(logfile.Error, fmt.Sprintf("The daemon stopped: %v", err))
		return err
	}
	return nil
}

func serve(ctx context.Context) error {
	settings, err := config.Load()
	if err != nil {
		return err
	}
	logfile.Level = settings.LogLevel
	now := time.Now().UTC().Format("2006-01-02T15:04:05.000Z")
	settings.LastStarted = &now
	if err := settings.Save(); err != nil {
		return err
	}

	server := &http.Server{
		Addr:              fmt.Sprintf("127.0.0.1:%d", settings.Port),
		Handler:           newHandler(),
		ReadHeaderTimeout: 10 * time.Second,
	}
	go func() {
		<-ctx.Done()
		logfile.Write(logfile.Info, "Server shutting down")
		server.Close()
	}()
	if err := server.ListenAndServe(); !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	return nil
}

func newHandler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/health", func(w http.ResponseWriter, _ *http.Request) {
		answer(w, http.StatusOK, service.Health{Status: "ok", PID: os.Getpid(), Version: version})
	})
	mux.HandleFunc("POST "+service.ForgetPath, func(w http.ResponseWriter, r *http.Request) {
		// Browsers add this header, and no web page may cause new token requests.
		if r.Header.Get("Origin") != "" {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		usesVariable := credentials.TokenFromVariable() != ""
		answer(w, http.StatusOK, service.ForgetAnswer{Status: "forgotten", UsesTokenVariable: usesVariable})
	})
	mux.HandleFunc("/", func(w http.ResponseWriter, _ *http.Request) {
		answer(w, http.StatusNotFound, json.RawMessage(service.UnknownPathAnswer))
	})
	return mux
}

func answer(w http.ResponseWriter, status int, body any) {
	encoded, _ := json.Marshal(body)
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	w.Write(encoded)
}
