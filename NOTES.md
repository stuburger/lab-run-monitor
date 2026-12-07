# Notes

## Time

About 6 hours:
- About 2 hours reading the code, without AI, including learning how Go
  handles concurrency (goroutines, channels, `sync.Mutex`).
- About 4 hours across three AI sessions (2, 6 and 7 December), with some
  multitasking. Transcript timestamps show 4.6 hours of activity once idle
  gaps over 5 minutes are removed.

## How I worked

- I split the work between delegating decisions to the AI and keeping a
  high-level understanding of how the system works myself.
- The goal was documentation that serves as a reference. Two to four hours is
  not enough to build a complete mental model of a streaming system. What is
  possible is to produce the material that lets someone build that model
  quickly: me now, a teammate later, or me in six months on a production
  system.
- There are two documents:
  - `decisions.md` holds every decision with its options and the one chosen
    (O1–O16). It also records bugs found while building (F1–F8) and process
    choices (P1–P6).
  - A reference page has a screen, an event log and a sequence diagram for
    each state, and each decision with its code:
    https://claude.ai/artifact/VpN1cUfqqmoqbxaBrZXh4g
- I wrote tests before the implementation for each decision, then ran
  `/code-review` over the work and fixed all eight of its findings (F8).

## 1. What I deliberately did not build

- **The Problem 2 failure surface (O15, O16).** The retry endpoint is built
  and tested (O12): it is idempotent by attempt, and every refusal returns
  `{error, message, step}`. The screen that shows failures and offers a retry
  is not built. I stopped to keep the amount of code I don't understand small:
  everything here I can explain line by line, and the surface would have been
  the first part I could not.
- **A `run.resumed` event in the engine.** The client infers the run status
  instead (O13).
- **A fix for F7.** After a simulator restart, run ids start again at `r-1`,
  so a page still open on the old `r-1` shows the new run as if it were the
  old one. Production run ids are unique, so only the server-side half of the
  fix would matter.
- Every decision in `decisions.md` names the options not taken and why. Two
  examples: growing the replay buffer without limit (O1), and a fifth
  connection status (O6).

## 2. Where the state layer is most likely to break

- **Attempts replaced inside a gap are gone for good.**
  - The O10 snapshot refetch repairs only the latest attempt of each step. The
    snapshot has one row per step, so a failure that was retried inside the
    gap never reaches the screen.
  - The banner says part of the run is missing, but not which part.
- **Cost per event.** Each event copies the event log (`Map`) and rebuilds
  attempts from it (O7). That costs O(n) per event, which is fine for
  hundreds of events but not for long runs.
- **`HOLE_AFTER = 8` is a guess.** Reordering wider than 8 seqs causes
  needless reconnects. A narrower setting makes a real hole wait longer.
- **F7**, above.

## 3. An event for a step never seen

- It creates the attempt from that event alone (O9). A partial record that is
  true beats no record.
- Status only moves forward, so a late `step.started` never undoes a
  `step.finished`.
- An unknown device gets its own track, placed after the known devices.
- The event must still parse (Zod) and belong to this run (F4). Otherwise it
  is ignored.

## 4. What I would change in the contract before an integrator builds on it

- **Keep:** monotonic `seq`, `resume_from`, the snapshot carrying its `seq`,
  and `attempt` on every step event. They make replay and deduplication
  possible.
- **Already changed:** a gap frame `{"type":"gap","from","earliest"}` before
  the backlog, when the buffer cannot serve `resume_from` (O3).
- **Change:**
  - Publish an event when a blocked run runs again. Today the run stays
    `blocked` until `completed`.
  - Publish `run.blocked` again when a retry fails. Today the guard
    `r.Status != "blocked"` suppresses the second one, so clients must
    re-derive the engine's rule (O13).
  - Make the snapshot read its `seq` and its rows under one lock. `http.go`
    reads `Watermark()` before taking `Mu`, so a snapshot can be ahead of its
    own seq (O8).
  - Make run ids unique across restarts (F7).
- **Retry endpoint:** require `{"attempt": n}` rather than leaving it
  optional. A retry that does not name the attempt it is retrying cannot be
  made safe to repeat.

## Changes to provided code

- **`ws.go`:**
  - Writes the gap frame.
  - `CloseRead` added, so a close from the client completes (F5).
  - Reorder and duplicate state is held per connection, not on the server
    (F4).
  - A held event is released after 200 ms (F6).
  - `writeWithChaos` is replaced by `chaos.write`, `chaos.release`,
    `chaos.due` and `writeFrame`.
- **`events.go`:** adds `GapFrame`.
- **`http.go`:** removes the server-wide `held` buffer (F4).
- **`retry.go`:** `ClaimRetry(stepID) (int, bool)` becomes
  `ClaimRetry(stepID, seen int) Claim`, so a refusal can say why.
- **`api.ts`:** `retryStep` gains `attempt`, and responses are parsed with Zod.
- **`socket.ts`:** `connect` returns `SocketHandle {close, reconnect}` instead
  of a close function.
- **`runState.ts`:** `applySnapshot` takes `unknown` and parses it itself.
- **`types.ts`:** adds `GapFrame`.
- **`RunPage.tsx`:**
  - Fetches the snapshot before connecting (O4).
  - Refetches the snapshot after a gap (O10).
  - Reconnects to fetch a missing seq (O5).
  - Shows the banner only once a run exists (O14).
- **`Timeline.tsx`:** takes an optional `knownUntil` prop (O11).

## Where this differs from the reference

- **`docs/timeline-gap.png` leaves striped bars after a gap.** We refetch the
  snapshot (O10) and draw the ends the gap hid, because the server knows them.
  The banner still says part of the run is missing.
- **While the screen is not being updated, running bars keep growing,** but
  the part after it stopped is washed out (O11).

## AI conversations

In `ai/`. [How they were exported, and anything left out.]

## Feedback on the exercise

- [Was the brief clear; what I had to guess]
- It took about 6 hours against the suggested 2–4. The extra time went on
  documentation, which I chose to do.
- [What was worth the time, what was not]
- [What got in the way]
- [What I would change]
