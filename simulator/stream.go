package main

import "sync"

// Stream carries one run's events to connected browsers, and keeps the
// recent past so a browser that reconnects can resume where it left off.
//
//   - Publish gives every event the next Seq (1, 2, 3, ...) and records it.
//   - The record is a circular buffer of the most recent bufSize events.
//     When it is full, the oldest event is evicted (decisions.md O1).
//   - Subscribe(resumeFrom) returns every held event after resumeFrom as the
//     backlog, then delivers live events on a channel. If an event the caller
//     needs has been evicted, gap is true (O1, O3).
//   - A subscriber whose channel fills up has stopped reading. Its channel is
//     closed so its socket drops and the browser resumes (O2).
//
// One mutex guards everything. Publish is called from the engine's goroutine,
// Subscribe and cancel from one goroutine per socket, Watermark from HTTP
// handlers: all at once, so every field is read and written under mu.
type Stream struct {
	mu sync.Mutex

	buf   []Event // circular: len(buf) == bufSize, never resized
	start int     // index in buf of the oldest event held
	n     int     // events held, 0..len(buf)

	lastSeq uint64 // Seq of the most recent event published; 0 before any

	subs    map[int]chan Event
	nextID  int
	subSize int // capacity of each subscriber's channel
}

// minSubSize is the smallest subscriber channel. A tick publishes a handful
// of events at once, so a tiny buffer (REPLAY_BUFFER_SIZE=2) must not make a
// tiny channel and disconnect healthy viewers on every burst.
const minSubSize = 256

func NewStream(bufSize int) *Stream {
	if bufSize < 1 {
		bufSize = 1
	}
	// A subscriber is disconnected once it is subSize events behind. Making
	// that at least bufSize means a subscriber is never dropped while the
	// buffer could still have replayed everything it is missing.
	subSize := max(bufSize, minSubSize)
	return &Stream{
		buf:     make([]Event, bufSize),
		subs:    map[int]chan Event{},
		subSize: subSize,
	}
}

// Publish numbers an event, records it, and delivers it to every subscriber.
// It never blocks: the engine calls it, and a slow viewer must not stall the run.
func (s *Stream) Publish(e Event) {
	s.mu.Lock()
	defer s.mu.Unlock()

	s.lastSeq++
	e.Seq = s.lastSeq

	if s.n < len(s.buf) {
		s.buf[(s.start+s.n)%len(s.buf)] = e
		s.n++
	} else {
		s.buf[s.start] = e // overwrites the oldest: evicted
		s.start = (s.start + 1) % len(s.buf)
	}

	for id, ch := range s.subs {
		select {
		case ch <- e:
		default:
			// Full: this subscriber stopped reading. Dropping the event would
			// leave a hole it cannot see, so disconnect it instead. serveWS sees
			// the closed channel, closes the socket, and the browser resumes
			// from the last seq it applied.
			close(ch)
			delete(s.subs, id)
		}
	}
}

// Subscribe registers a listener that resumes after seq resumeFrom.
//
// backlog is every held event with Seq > resumeFrom, oldest first, to be
// written before ch is drained. gap is true when an event the caller needs
// (resumeFrom+1 onwards) has already been evicted; the backlog then starts
// at the oldest event still held.
//
// The backlog is read and the subscriber registered under one lock, so no
// event can be published between the two: nothing is lost or delivered twice
// across the join.
func (s *Stream) Subscribe(resumeFrom uint64) (backlog []Event, ch <-chan Event, gap bool, cancel func()) {
	s.mu.Lock()
	defer s.mu.Unlock()

	if s.n > 0 {
		oldest := s.lastSeq - uint64(s.n) + 1
		// The caller needs resumeFrom+1. Gone if that is older than what we hold.
		// A caller already at or past lastSeq needs nothing.
		gap = resumeFrom < s.lastSeq && resumeFrom+1 < oldest
		for i := 0; i < s.n; i++ {
			e := s.buf[(s.start+i)%len(s.buf)]
			if e.Seq > resumeFrom {
				backlog = append(backlog, e)
			}
		}
	}

	id := s.nextID
	s.nextID++
	c := make(chan Event, s.subSize)
	s.subs[id] = c

	return backlog, c, gap, func() {
		s.mu.Lock()
		defer s.mu.Unlock()
		// Publish may already have closed and removed this channel. Closing a
		// closed channel panics, so close only what is still registered.
		if c, ok := s.subs[id]; ok {
			delete(s.subs, id)
			close(c)
		}
	}
}

// Watermark is the Seq of the most recent published event, 0 before any.
// The snapshot handler puts it in its response so a client knows where the
// snapshot sits relative to the stream.
func (s *Stream) Watermark() uint64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.lastSeq
}
