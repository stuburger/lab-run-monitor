# Notes

## Time

About 7 hours in total:
- About 2 hours reading the code without AI, including learning how Go
  handles concurrency (goroutines, channels, `sync.Mutex`).
- About 4 hours across three AI sessions (2, 6 and 7 December), with some
  multitasking. The transcript timestamps show 4.6 hours of activity once
  gaps of more than 5 minutes are removed.
- About 1 more hour to finish: this note, the `ai/` export and the reference
  page.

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

My approach was to build everything Problem 1 asks for. I stopped where going
further would add code I could not explain line by line. That limit is about
keeping my own understanding of the system ahead of the code; it is not a
missing feature.

- **The Problem 2 failure surface (O15, O16).** The retry endpoint is built
  and tested (O12): it is idempotent by attempt, and every refusal returns
  `{error, message, step}`. The screen that shows failures and offers a retry
  is next.
- **A fix for F7.** After a simulator restart, run ids start again at `r-1`,
  so a page still open on the old `r-1` shows the new run as if it were the
  old one. Production run ids are unique, so only the server-side half of the
  fix would matter.

Every decision also had options I chose not to build:

| Decision | Built | Not built |
| --- | --- | --- |
| O1 buffer full | Evict the oldest (circular buffer) | Grow without limit; make `Publish` wait for room |
| O2 slow subscriber | Close its channel; it resumes from the buffer | Drop its events silently (the starter); an unbounded queue; per-subscriber cursors into the buffer (the approach at scale) |
| O3 resume past the buffer | A gap frame before the backlog | A close code; HTTP 410 before the upgrade |
| O4 first connection | Snapshot first, then connect from its seq | Connect and fetch at once (the starter) |
| O5 a seq never arrives | Reconnect from the last unbroken seq | Write it off as a gap after N seqs; wait indefinitely |
| O6 status while a seq is missing | `stale`, with the seq named | `gap`; a fifth status |
| O7 state shape | Keep every event by seq, derive attempts | Update attempts in place |
| O8 snapshot against events | Newest snapshot by seq wins; older attempts from the log | Replay every event on top of the snapshot (the provided tests reject it) |
| O9 event for an attempt never seen | Create it from that event | Drop the event; mark the record incomplete |
| O10 after a gap | Refetch the snapshot | Leave the ends the gap hid unknown |
| O11 running bars while not updated | Keep growing, wash out the unknown part | Stop the bar; grow it unmarked; a new colour |
| O12 repeated retry | Idempotent by attempt | Idempotency keys stored on the server |
| O13 run status after a retry | Infer it in the client | Show the server's `blocked`; a new engine event |
| O14 banner before a run | Nothing until there is a run id | "Connecting to the run." |
| P3 run templates | Restart the simulator with a knob | Templates in `POST /runs` |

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

In `ai/`. I worked with Claude Code. `ai/export.py` turns the session
transcript into `ai/conversation.md`:
- What I typed and what Claude wrote, in order, with a timestamp per message.
- Each tool call as one line (the tool and what it did). Tool output is left
  out: it is mostly file contents and test runs that are already in the repo.
- Turns I rewound are left out, and so are harness messages (reminders,
  background-task notices).
- My home directory and email are redacted.
- Left out: one short session on 6 December about recovering the lost
  conversation, which has nothing about the exercise in it.

## Feedback on the exercise

- [Was the brief clear; what I had to guess]
- It took about 7 hours against the suggested 2–4. The extra time went on
  documentation, which I chose to do.
- [What was worth the time, what was not]
- [What got in the way]
- [What I would change]
