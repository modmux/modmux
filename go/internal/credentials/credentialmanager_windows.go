package credentials

import (
	"fmt"
	"unsafe"

	"golang.org/x/sys/windows"
)

// https://learn.microsoft.com/windows/win32/api/wincred/
var (
	advapi32       = windows.NewLazySystemDLL("advapi32.dll")
	procCredRead   = advapi32.NewProc("CredReadW")
	procCredWrite  = advapi32.NewProc("CredWriteW")
	procCredDelete = advapi32.NewProc("CredDeleteW")
	procCredFree   = advapi32.NewProc("CredFree")
)

const (
	credTypeGeneric         = 1
	credPersistLocalMachine = 2
)

// credential is CREDENTIALW.
type credential struct {
	flags          uint32
	credType       uint32
	targetName     *uint16
	comment        *uint16
	lastWritten    windows.Filetime
	blobSize       uint32
	blob           *byte
	persist        uint32
	attributeCount uint32
	attributes     uintptr
	targetAlias    *uint16
	userName       *uint16
}

// windowsCredentials is the user's Credential Manager.
type windowsCredentials struct{}

func (windowsCredentials) read(target string) ([]byte, error) {
	name, err := windows.UTF16PtrFromString(target)
	if err != nil {
		return nil, err
	}
	var found *credential
	ok, _, err := procCredRead.Call(uintptr(unsafe.Pointer(name)), credTypeGeneric, 0, uintptr(unsafe.Pointer(&found)))
	if ok == 0 {
		if err == windows.ERROR_NOT_FOUND {
			return nil, nil
		}
		return nil, fmt.Errorf("CredReadW failed: %w", err)
	}
	defer procCredFree.Call(uintptr(unsafe.Pointer(found)))
	return append([]byte{}, unsafe.Slice(found.blob, found.blobSize)...), nil
}

func (windowsCredentials) write(target, username string, password []byte) error {
	name, err := windows.UTF16PtrFromString(target)
	if err != nil {
		return err
	}
	user, err := windows.UTF16PtrFromString(username)
	if err != nil {
		return err
	}
	entry := credential{
		credType:   credTypeGeneric,
		targetName: name,
		blobSize:   uint32(len(password)),
		blob:       unsafe.SliceData(password),
		persist:    credPersistLocalMachine,
		userName:   user,
	}
	ok, _, err := procCredWrite.Call(uintptr(unsafe.Pointer(&entry)), 0)
	if ok == 0 {
		return fmt.Errorf("CredWriteW failed: %w", err)
	}
	return nil
}

func (windowsCredentials) delete(target string) error {
	name, err := windows.UTF16PtrFromString(target)
	if err != nil {
		return err
	}
	ok, _, err := procCredDelete.Call(uintptr(unsafe.Pointer(name)), credTypeGeneric, 0)
	if ok == 0 && err != windows.ERROR_NOT_FOUND {
		return fmt.Errorf("CredDeleteW failed: %w", err)
	}
	return nil
}
