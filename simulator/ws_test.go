package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
)

// O3: resuming from a position the buffer no longer holds gets a gap frame
// first, then the backlog it does hold, then live events.
func TestResumePastTheBufferSendsGapFrameFirst(t *testing.T) {
	srv, ts, runID := newServerWithRun(t, Config{ReplayBufferSize: 4})
	st := srv.streamFor(runID)
	for i := 0; i < 10; i++ { // buffer now holds 7..10
		st.Publish(Event{RunID: runID, Type: EventStepStarted})
	}

	conn := dialWS(t, ts.URL, runID, 2)
	var gap map[string]any
	readJSON(t, conn, &gap)
	if gap["type"] != "gap" || gap["from"] != float64(2) || gap["earliest"] != float64(7) {
		t.Fatalf("first frame %v, want {type: gap, from: 2, earliest: 7}", gap)
	}
	if _, has := gap["seq"]; has {
		t.Error("a gap frame must carry no seq, or a client could take it for an event")
	}
	for want := uint64(7); want <= 10; want++ {
		var e Event
		readJSON(t, conn, &e)
		if e.Seq != want {
			t.Fatalf("after the gap frame got seq %d, want %d", e.Seq, want)
		}
	}
}

// A clean resume carries no gap frame: the first frame is the next event.
func TestCleanResumeSendsNoGapFrame(t *testing.T) {
	srv, ts, runID := newServerWithRun(t, Config{ReplayBufferSize: 64})
	st := srv.streamFor(runID)
	for i := 0; i < 10; i++ {
		st.Publish(Event{RunID: runID, Type: EventStepStarted})
	}

	conn := dialWS(t, ts.URL, runID, 8)
	var first map[string]any
	readJSON(t, conn, &first)
	if first["type"] == "gap" || first["seq"] != float64(9) {
		t.Fatalf("first frame %v, want event seq 9", first)
	}
}

// O4: resume_from=0 is a position like any other. Once seq 1 is evicted it is a gap.
func TestResumeFromZeroAfterEvictionIsAGap(t *testing.T) {
	st := NewStream(4)
	for i := 0; i < 10; i++ {
		st.Publish(Event{RunID: "r-1", Type: EventStepStarted})
	}
	backlog, _, gap, cancel := st.Subscribe(0)
	defer cancel()
	if !gap {
		t.Fatal("resume_from=0 with seq 1 evicted: want gap")
	}
	if len(backlog) != 4 || backlog[0].Seq != 7 {
		t.Fatalf("backlog %d events from seq %d, want 4 from 7", len(backlog), backlog[0].Seq)
	}
}

func newServerWithRun(t *testing.T, cfg Config) (*Server, *httptest.Server, string) {
	t.Helper()
	srv := NewServer(cfg)
	ts := httptest.NewServer(srv.Routes())
	t.Cleanup(ts.Close)
	res, err := http.Post(ts.URL+"/runs", "application/json", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	var created struct {
		ID string `json:"id"`
	}
	if err := json.NewDecoder(res.Body).Decode(&created); err != nil {
		t.Fatal(err)
	}
	return srv, ts, created.ID
}

func dialWS(t *testing.T, base, runID string, resumeFrom int) *websocket.Conn {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	url := strings.Replace(base, "http", "ws", 1) + "/ws?run_id=" + runID + "&resume_from=" + itoa(resumeFrom)
	conn, _, err := websocket.Dial(ctx, url, nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { conn.CloseNow() })
	return conn
}

func readJSON(t *testing.T, conn *websocket.Conn, v any) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	_, b, err := conn.Read(ctx)
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	if err := json.Unmarshal(b, v); err != nil {
		t.Fatalf("frame is not JSON: %v (%s)", err, b)
	}
}
