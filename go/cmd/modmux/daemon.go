package main

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/signal"
	"slices"
	"syscall"
	"time"

	"github.com/modmux/modmux/go/internal/config"
	"github.com/modmux/modmux/go/internal/copilot"
	"github.com/modmux/modmux/go/internal/credentials"
	"github.com/modmux/modmux/go/internal/files"
	"github.com/modmux/modmux/go/internal/gateway"
	"github.com/modmux/modmux/go/internal/logfile"
)

const howToSignInAndStart = "Run 'modmux auth login', then 'modmux start'."

// runDaemon is the background process, which runs the gateway.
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

	signIns := credentials.NewStore()
	handler := gateway.New(newDaemonClient(signIns), signIns, version)

	address := fmt.Sprintf("127.0.0.1:%d", settings.Port)
	listener, err := net.Listen("tcp", address)
	if err != nil {
		return err
	}
	// Not before listening: a second daemon must not touch the numbers of the first.
	defer handler.KeepUsage(settings.UsageMetrics)()
	logfile.WriteDetails(logfile.Info, "Server started", map[string]any{"address": address})
	server := &http.Server{Handler: handler, ReadHeaderTimeout: time.Minute}
	go func() {
		<-ctx.Done()
		logfile.Write(logfile.Info, "Server shutting down")
		server.Close() // also ends answers that are not finished, as 0.9.0 does
	}()
	if err := server.Serve(listener); !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	return nil
}

// newDaemonClient also uses a sign-in past its date, because GitHub decides that.
func newDaemonClient(signIns credentials.Store) *copilot.Client {
	return copilot.NewClient(copilot.NewTransport(), func(ctx context.Context) (string, error) {
		token, err := signIns.Load(ctx)
		if err != nil || token == nil {
			return "", err
		}
		return token.AccessToken, nil
	})
}
