package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

// ---------------------------------------------------------------------------
// TASK 1 -- the stream is resumable.
// ---------------------------------------------------------------------------

func TestSeqIsAssignedAndMonotonic(t *testing.T) {
	st := NewStream(64)
	_, live, _, cancel := st.Subscribe(0)
	defer cancel()

	for i := 0; i < 5; i++ {
		st.Publish(Event{RunID: "r-1", Type: EventStepStarted})
	}

	var last uint64
	for i := 0; i < 5; i++ {
		e := recv(t, live)
		if e.Seq == 0 {
			t.Fatal("event has no sequence number")
		}
		if e.Seq <= last {
			t.Fatalf("seq %d did not advance past %d", e.Seq, last)
		}
		last = e.Seq
	}
	if got := st.Watermark(); got != last {
		t.Errorf("Watermark() = %d, want %d", got, last)
	}
}

func TestResumeReturnsExactlyTheGap(t *testing.T) {
	st := NewStream(64)
	for i := 0; i < 10; i++ {
		st.Publish(Event{RunID: "r-1", Type: EventStepStarted})
	}

	backlog, _, gap, cancel := st.Subscribe(4)
	defer cancel()

	if gap {
		t.Fatal("buffer holds 64 and only 10 were published, so nothing was evicted")
	}
	if len(backlog) != 6 {
		t.Fatalf("backlog = %d events, want 6 (seq 5 through 10)", len(backlog))
	}
	for i, e := range backlog {
		if want := uint64(i + 5); e.Seq != want {
			t.Errorf("backlog[%d].Seq = %d, want %d", i, e.Seq, want)
		}
	}
}

func TestEvictedCursorReportsGap(t *testing.T) {
	st := NewStream(4)
	for i := 0; i < 20; i++ {
		st.Publish(Event{RunID: "r-1", Type: EventStepStarted})
	}

	_, _, gap, cancel := st.Subscribe(1)
	defer cancel()

	if !gap {
		t.Fatal("resumed from seq 1 with a 4-event buffer holding 17-20; want gap")
	}
}

// One viewer that stops reading must not take the run down with it, and must
// not be left with a hole it cannot see.
//
// There is more than one defensible answer here. Blocking is not one of them.
func TestOneStalledViewerDoesNotBreakTheRun(t *testing.T) {
	const total = 2000

	st := NewStream(4096)

	// A viewer that reads everything.
	_, healthy, _, cancelHealthy := st.Subscribe(0)
	defer cancelHealthy()
	seen := make(chan int, 1)
	go func() {
		n := 0
		for range healthy {
			n++
			if n == total {
				seen <- n
				return
			}
		}
		seen <- n
	}()

	// A viewer that opened the page and walked away. It never reads.
	_, stalled, _, cancelStalled := st.Subscribe(0)
	defer cancelStalled()

	done := make(chan struct{})
	go func() {
		for i := 0; i < total; i++ {
			st.Publish(Event{RunID: "r-1", Type: EventStepStarted})
		}
		close(done)
	}()

	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("publishing stalled: one viewer that stopped reading has blocked the whole run")
	}

	select {
	case n := <-seen:
		if n != total {
			t.Fatalf("the healthy viewer got %d of %d events", n, total)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the healthy viewer never caught up")
	}

	// Now look at what the stalled viewer was left holding. Either it is still
	// whole, or it was disconnected and can resume. What it must not be is
	// quietly missing events with no way to find out.
	var got []Event
	disconnected := false
drain:
	for {
		select {
		case e, ok := <-stalled:
			if !ok {
				disconnected = true
				break drain
			}
			got = append(got, e)
		default:
			break drain
		}
	}
	if disconnected {
		return // told it lost its place; it can reconnect with resume_from
	}
	for i, e := range got {
		if want := uint64(i + 1); e.Seq != want {
			t.Fatalf("the stalled viewer holds seq %d at position %d (want %d) and was never told: "+
				"events were dropped silently", e.Seq, i, want)
		}
	}
}

// The endpoint has to work. What it looks like is your call -- this checks what
// it does, not what it returns.
func TestRetryEndpointRetriesTheStep(t *testing.T) {
	srv := NewServer(Config{ReplayBufferSize: 64})
	ts := httptest.NewServer(srv.Routes())
	defer ts.Close()

	var created struct {
		ID string `json:"id"`
	}
	res, err := http.Post(ts.URL+"/runs", "application/json", nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := json.NewDecoder(res.Body).Decode(&created); err != nil {
		t.Fatal(err)
	}
	res.Body.Close()

	run := srv.run(created.ID)
	run.Mu.Lock()
	run.Steps["warm_reagent_plate"].Status = StatusFailed
	run.Steps["warm_reagent_plate"].Attempt = 1
	run.Mu.Unlock()

	post := func(step string) int {
		r, err := http.Post(ts.URL+"/runs/"+created.ID+"/steps/"+step+"/retry", "application/json", nil)
		if err != nil {
			t.Fatal(err)
		}
		defer r.Body.Close()
		return r.StatusCode
	}

	if code := post("warm_reagent_plate"); code >= 400 {
		t.Fatalf("retrying a failed step returned %d; an operator has to be able to do this", code)
	}
	if s, _ := run.Step("warm_reagent_plate"); s.Status != StatusPending {
		t.Fatalf("after a retry the step is %q, want pending so the engine picks it up", s.Status)
	}

	// A step that is not failed must not be quietly restarted.
	post("fill_sample_plate")
	if s, _ := run.Step("fill_sample_plate"); s.Status != StatusPending || s.Attempt != 0 {
		t.Fatalf("retrying a step that never failed changed it to %q attempt %d", s.Status, s.Attempt)
	}
}

func recv(t *testing.T, ch <-chan Event) Event {
	t.Helper()
	select {
	case e, ok := <-ch:
		if !ok {
			t.Fatal("stream closed")
		}
		return e
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for an event")
		return Event{}
	}
}

// ---------------------------------------------------------------------------
// Buffer and subscriber decisions. See decisions.md D5, D6, D8.
// ---------------------------------------------------------------------------

// D5: the buffer keeps the most recent bufSize events and evicts the oldest.
func TestBufferKeepsTheMostRecent(t *testing.T) {
	st := NewStream(4)
	for i := 0; i < 10; i++ {
		st.Publish(Event{RunID: "r-1", Type: EventStepStarted})
	}
	if w := st.Watermark(); w != 10 {
		t.Fatalf("watermark %d, want 10", w)
	}

	cases := []struct {
		resumeFrom  uint64
		wantBacklog []uint64
		wantGap     bool
	}{
		{resumeFrom: 10, wantBacklog: nil, wantGap: false},                  // up to date
		{resumeFrom: 6, wantBacklog: []uint64{7, 8, 9, 10}, wantGap: false}, // exactly the oldest held
		{resumeFrom: 5, wantGap: true},                                      // needs 6, oldest held is 7
		{resumeFrom: 1, wantGap: true},
	}
	for _, tc := range cases {
		backlog, _, gap, cancel := st.Subscribe(tc.resumeFrom)
		cancel()
		if gap != tc.wantGap {
			t.Errorf("resume from %d: gap %v, want %v", tc.resumeFrom, gap, tc.wantGap)
		}
		if tc.wantGap {
			continue
		}
		if len(backlog) != len(tc.wantBacklog) {
			t.Errorf("resume from %d: backlog %d events, want %v", tc.resumeFrom, len(backlog), tc.wantBacklog)
			continue
		}
		for i, e := range backlog {
			if e.Seq != tc.wantBacklog[i] {
				t.Errorf("resume from %d: backlog[%d] is seq %d, want %d", tc.resumeFrom, i, e.Seq, tc.wantBacklog[i])
			}
		}
	}
}

// Subscribing while events are being published: backlog then live must be
// every seq after resumeFrom, once each, in order. This only holds if the
// backlog is read and the subscriber registered under one lock.
func TestSubscribeDuringPublishLosesNothing(t *testing.T) {
	const total = 3000
	st := NewStream(total)

	done := make(chan struct{})
	go func() {
		for i := 0; i < total; i++ {
			st.Publish(Event{RunID: "r-1", Type: EventStepStarted})
		}
		close(done)
	}()

	for n := 0; n < 20; n++ {
		backlog, live, gap, cancel := st.Subscribe(0)
		if gap {
			cancel()
			t.Fatal("resume from 0 with nothing evicted reported a gap")
		}
		want := uint64(1)
		for _, e := range backlog {
			if e.Seq != want {
				cancel()
				t.Fatalf("backlog: seq %d, want %d", e.Seq, want)
			}
			want++
		}
		deadline := time.After(5 * time.Second)
		for want <= total {
			select {
			case e, ok := <-live:
				if !ok {
					cancel()
					t.Fatalf("live channel closed at seq %d", want)
				}
				if e.Seq != want {
					cancel()
					t.Fatalf("subscriber %d: got seq %d, want %d (lost or repeated across backlog and live)", n, e.Seq, want)
				}
				want++
			case <-deadline:
				cancel()
				t.Fatalf("subscriber %d stuck at seq %d", n, want)
			}
		}
		cancel()
	}
	<-done
}

// O2: a subscriber that stops reading is closed, so its socket drops and the
// client resumes. Closing it must not stop the others, and the cancel that
// serveWS defers afterwards must not panic on a channel already closed.
//
// Deterministic: the healthy subscriber is drained after every publish, so it
// never falls behind; only the stalled one fills its channel (minSubSize).
func TestStalledSubscriberIsClosed(t *testing.T) {
	st := NewStream(16)

	_, stalled, _, cancelStalled := st.Subscribe(0)
	_, healthy, _, cancelHealthy := st.Subscribe(0)
	defer cancelHealthy()

	const total = minSubSize + 50
	for i := 1; i <= total; i++ {
		st.Publish(Event{RunID: "r-1", Type: EventStepStarted})
		select {
		case e, ok := <-healthy:
			if !ok {
				t.Fatalf("healthy subscriber closed at seq %d", i)
			}
			if e.Seq != uint64(i) {
				t.Fatalf("healthy subscriber got seq %d, want %d", e.Seq, i)
			}
		default:
			t.Fatalf("healthy subscriber missed seq %d", i)
		}
	}

	n := 0
	for range stalled { // ends when the stream closes it
		n++
	}
	if n != minSubSize {
		t.Fatalf("stalled subscriber held %d events before it was closed, want %d", n, minSubSize)
	}

	func() {
		defer func() {
			if r := recover(); r != nil {
				t.Fatalf("cancel after the stream closed the subscriber panicked: %v", r)
			}
		}()
		cancelStalled()
	}()
}

// Code review #6: a subscriber's channel does not grow with the replay buffer.
// Falling minSubSize behind closes it, and it resumes from the buffer, so a
// larger channel buys nothing but memory per viewer.
func TestSubscriberChannelDoesNotScaleWithBuffer(t *testing.T) {
	_, ch, _, cancel := NewStream(100_000).Subscribe(0)
	defer cancel()
	if got := cap(ch); got != minSubSize {
		t.Fatalf("subscriber channel holds %d events, want %d", got, minSubSize)
	}
}
