package main

import (
	"context"
	"encoding/json"
	"math/rand"
	"net/http"
	"strconv"
	"time"

	"github.com/coder/websocket"
)

// serveWS is provided: connection lifecycle, query parsing, and the wire
// chaos knobs. The one hole in it is marked TASK 4 below.
//
//	GET /ws?run_id=r-1&resume_from=41
//
// resume_from is the last sequence number the client already has. It is 0 on a
// first connection.
func (s *Server) serveWS(w http.ResponseWriter, req *http.Request) {
	stream := s.streamFor(req.URL.Query().Get("run_id"))
	if stream == nil {
		http.Error(w, "no such run", http.StatusNotFound)
		return
	}

	// SOCKET_REJECT_MS: stay unreachable for a while after dropping someone,
	// so the run genuinely moves on without them.
	s.mu.Lock()
	closed := time.Now().Before(s.openFrom)
	s.mu.Unlock()
	if closed {
		http.Error(w, "unavailable", http.StatusServiceUnavailable)
		return
	}

	conn, err := websocket.Accept(w, req, &websocket.AcceptOptions{InsecureSkipVerify: true})
	if err != nil {
		return
	}
	defer conn.CloseNow()

	resumeFrom, _ := strconv.ParseUint(req.URL.Query().Get("resume_from"), 10, 64)
	backlog, live, gap, cancel := stream.Subscribe(resumeFrom)
	defer cancel()

	// CloseRead answers the client's close frame and cancels readCtx when the
	// client goes away. Without it a browser's ws.close() waits for a reply
	// that never comes, so a client-initiated reconnect stalls (F5).
	readCtx := conn.CloseRead(req.Context())
	ctx := readCtx
	if s.cfg.SocketKillMS > 0 {
		var stop context.CancelFunc
		ctx, stop = context.WithTimeout(ctx, time.Duration(s.cfg.SocketKillMS)*time.Millisecond)
		defer stop()
	}

	if gap {
		// TASK 4 (decisions.md O3). The client asked to resume from a position
		// the buffer no longer holds: some of the run happened and nobody can
		// replay it. Say so in one frame before the backlog, then carry on with
		// what the buffer does hold. The frame has a type no event uses and no
		// seq, so a client can tell it from an event and from a clean resume.
		earliest := stream.Watermark() + 1
		if len(backlog) > 0 {
			earliest = backlog[0].Seq
		}
		if err := writeFrame(ctx, conn, GapFrame{Type: FrameGap, From: resumeFrom, Earliest: earliest}); err != nil {
			return
		}
	}

	for _, e := range backlog {
		if err := writeEvent(ctx, conn, e); err != nil {
			return
		}
	}
	wire := &chaos{reorderPct: s.cfg.ReorderPct, duplicatePct: s.cfg.DuplicatePct}
	tick := time.NewTicker(maxHold / 2)
	defer tick.Stop()
	for {
		select {
		case <-tick.C:
			if wire.due() {
				if err := wire.release(ctx, conn); err != nil {
					return
				}
			}
		case <-ctx.Done():
			// Only our own SOCKET_KILL_MS timer starts the rejection window,
			// not a client that left on its own.
			if readCtx.Err() == nil && s.cfg.SocketRejectMS > 0 {
				s.mu.Lock()
				s.openFrom = time.Now().Add(time.Duration(s.cfg.SocketRejectMS) * time.Millisecond)
				s.mu.Unlock()
			}
			_ = conn.Close(websocket.StatusGoingAway, "closing")
			return
		case e, ok := <-live:
			if !ok {
				return
			}
			if err := wire.write(ctx, conn, e); err != nil {
				return
			}
		}
	}
}

// chaos applies DUPLICATE_PCT and REORDER_PCT on the wire, after sequence
// numbers have been assigned. It models a lossy network, not a bug in
// anyone's code, which is why it lives here and not in stream.go.
//
// One per connection (F4). The starter kept held events on Server, shared by
// every socket and every run, unlocked: an event held for one run's viewer
// was released onto another run's socket.
type chaos struct {
	reorderPct, duplicatePct int
	held                     []Event
	heldAt                   time.Time
}

// maxHold bounds how long a reordered event waits. A network delivers late,
// not never: without a bound, an event held at the end of a run waits for a
// later event that never comes, and the run's last events are lost (F6).
const maxHold = 200 * time.Millisecond

func (c *chaos) write(ctx context.Context, conn *websocket.Conn, e Event) error {
	if c.reorderPct > 0 && rand.Intn(100) < c.reorderPct {
		if len(c.held) == 0 {
			c.heldAt = time.Now()
		}
		c.held = append(c.held, e)
		if len(c.held) < 2 {
			return nil
		}
		return c.release(ctx, conn)
	}
	if err := writeEvent(ctx, conn, e); err != nil {
		return err
	}
	if c.duplicatePct > 0 && rand.Intn(100) < c.duplicatePct {
		return writeEvent(ctx, conn, e)
	}
	return nil
}

// release writes every held event, newest first.
func (c *chaos) release(ctx context.Context, conn *websocket.Conn) error {
	held := c.held
	c.held = nil
	for i := len(held) - 1; i >= 0; i-- {
		if err := writeEvent(ctx, conn, held[i]); err != nil {
			return err
		}
	}
	return nil
}

// due reports whether held events have waited maxHold.
func (c *chaos) due() bool {
	return len(c.held) > 0 && time.Since(c.heldAt) >= maxHold
}

func writeEvent(ctx context.Context, conn *websocket.Conn, e Event) error {
	return writeFrame(ctx, conn, e)
}

func writeFrame(ctx context.Context, conn *websocket.Conn, v any) error {
	b, err := json.Marshal(v)
	if err != nil {
		return err
	}
	return conn.Write(ctx, websocket.MessageText, b)
}
