package copilot

import "sync"

// sharedCalls makes requests that need the same result wait for one call, instead of
// each making its own.
type sharedCalls[Key comparable, Result any] struct {
	mu      sync.Mutex
	running map[Key]*sharedCall[Result]
}

type sharedCall[Result any] struct {
	done   chan struct{} // is closed when result and err are known
	result Result
	err    error
}

// do returns what call returns. If a call for key is already running, it waits for
// that one. Results are not kept, so call must check first whether it is still needed.
func (s *sharedCalls[Key, Result]) do(key Key, call func() (Result, error)) (Result, error) {
	s.mu.Lock()
	if other := s.running[key]; other != nil {
		s.mu.Unlock()
		<-other.done
		return other.result, other.err
	}
	own := &sharedCall[Result]{done: make(chan struct{})}
	if s.running == nil {
		s.running = map[Key]*sharedCall[Result]{}
	}
	s.running[key] = own
	s.mu.Unlock()

	// Deferred, because a panic must not make the others wait forever.
	defer func() {
		s.mu.Lock()
		delete(s.running, key)
		s.mu.Unlock()
		close(own.done)
	}()
	own.result, own.err = call()
	return own.result, own.err
}
