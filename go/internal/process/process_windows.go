package process

import (
	"fmt"
	"os"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

// stillActive is the exit code that Windows gives for a process that runs.
const stillActive = 259

// The console window of a detached program would otherwise be visible.
func detached() *syscall.SysProcAttr {
	return &syscall.SysProcAttr{
		CreationFlags: windows.CREATE_NO_WINDOW | windows.CREATE_NEW_PROCESS_GROUP,
	}
}

// Exists reports whether there is a process that this user may query.
func Exists(pid int) bool {
	handle, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, uint32(pid))
	if err != nil {
		return false
	}
	defer windows.CloseHandle(handle)
	var code uint32
	return windows.GetExitCodeProcess(handle, &code) == nil && code == stillActive
}

// Terminate ends a process at once: Windows has no SIGTERM.
func Terminate(pid int) error {
	process, err := os.FindProcess(pid)
	if err != nil {
		return err
	}
	defer process.Release()
	return process.Kill()
}

// Image returns the file name of a process's program, also for other users'
// processes.
func Image(pid int) (string, error) {
	snapshot, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return "", ErrHidden
	}
	defer windows.CloseHandle(snapshot)
	entry := windows.ProcessEntry32{Size: uint32(unsafe.Sizeof(windows.ProcessEntry32{}))}
	for err = windows.Process32First(snapshot, &entry); err == nil; err = windows.Process32Next(snapshot, &entry) {
		if entry.ProcessID == uint32(pid) {
			return windows.UTF16ToString(entry.ExeFile[:]), nil
		}
	}
	if err == windows.ERROR_NO_MORE_FILES {
		return "", ErrNotRunning
	}
	return "", ErrHidden
}

// CommandLine returns how a process was started. Windows hides it for some
// processes of other users.
func CommandLine(pid int) (string, error) {
	handle, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, uint32(pid))
	if err == windows.ERROR_INVALID_PARAMETER {
		return "", ErrNotRunning
	}
	if err != nil {
		return "", ErrHidden
	}
	defer windows.CloseHandle(handle)

	var size uint32
	windows.NtQueryInformationProcess(handle, windows.ProcessCommandLineInformation, nil, 0, &size)
	if size == 0 {
		return "", ErrHidden
	}
	// Windows fills it with a string header, followed by the text it points to.
	buffer := make([]uint64, size/8+1)
	err = windows.NtQueryInformationProcess(handle, windows.ProcessCommandLineInformation,
		unsafe.Pointer(&buffer[0]), size, &size)
	if err != nil {
		return "", ErrHidden
	}
	return (*windows.NTUnicodeString)(unsafe.Pointer(&buffer[0])).String(), nil
}

// UserSID identifies the current user. Unlike a name, it is plain ASCII and
// never ambiguous.
func UserSID() (string, error) {
	user, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		return "", fmt.Errorf("could not determine the current Windows user: %w", err)
	}
	return user.User.Sid.String(), nil
}
