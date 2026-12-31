//go:build !windows

package credentials

import "errors"

// windowsCredentials exists only on Windows.
type windowsCredentials struct{}

var errNotWindows = errors.New("there is no Credential Manager on this system")

func (windowsCredentials) read(string) ([]byte, error)        { return nil, errNotWindows }
func (windowsCredentials) write(string, string, []byte) error { return errNotWindows }
func (windowsCredentials) delete(string) error                { return errNotWindows }
