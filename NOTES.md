# Notes

## Time

[Total: About 7 hours]

- About 2 hours reading the code without AI, including learning how Go
handles concurrency (goroutines, channels, `sync.Mutex`).
- About 4 hours across three AI sessions (2, 6 and 7 December), with some
multitasking. The transcript timestamps show 4.6 hours of activity once
gaps of more than 5 minutes are removed.
- Problem 2, the reference page and this note on 7 December.
- Why more than the suggested 2–4: after the reading I judged that a full,
working answer to both problems was impossible in that time if I also tried
to understand every line. I chose the working answer, and spent the extra
time on understanding and recording the decisions instead.
- The transcript timestamps are not a measure of time spent: they include
breaks (lunch on 7 December) and sessions left open while I did other
things.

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
  (O1–O22). It also records bugs found while building (F1–F9) and process
  choices (P1–P7).
  - A reference page has a screen, an event log and a sequence diagram for
  each state, and each decision with its code:
  [https://claude.ai/artifact/VpN1cUfqqmoqbxaBrZXh4g](https://claude.ai/artifact/VpN1cUfqqmoqbxaBrZXh4g)
- **Look out for the interactivity.** Both the reference page and the app
show how events map to bars: hover an event line and its bar lights up,
hover a bar and its event lines light up. In the app, open the debug view
with `?debug` (or the header toggle); it also has the scenario picker that
starts a run with a chosen failure (P7). The workflow above the timeline
works the same way: hover a step and its bars light up (O19).
- I wrote tests before the implementation for each decision, then ran
`/code-review` over the work and fixed all eight of its findings (F8). A
second `/code-review` after Problem 2 found nine: seven fixed the same way,
two already recorded as decisions (F9).

## 1. What I deliberately did not build

My approach was to build everything Problems 1 and 2 ask for, end to end,
and to take the expedient route there. I cannot explain this code line by
line. I can in places, but a working answer to both problems in this time and
an understanding of every line were never both possible, and I chose the
working answer.

What I can explain is every decision: at each point where the stream, the
state layer or the screen could go wrong, what the code does, why, and what
else it could have done. `decisions.md` records them, and a test pins down
each one.

My first plan was to answer Problem 1 only. On rereading the brief I saw
Problem 2 carried equal weight, so I rewound the conversation and built both.
Earlier drafts of these notes reflected the first plan.

- **An end-to-end check of the 10 s "not seen attempt n start" message and
of retry refusals (O15).** Both are covered by unit tests only.
- **A fix for F7.** After a simulator restart, run ids start again at `r-1`,
so a page still open on the old `r-1` shows the new run as if it were the
old one. Production run ids are unique, so only the server-side half of the
fix would matter.

Every decision also had options I chose not to build:


| Decision                                   | Built                                                                                                                | Not built                                                                                                                  |
| ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| O1 buffer full                             | Evict the oldest (circular buffer)                                                                                   | Grow without limit; make `Publish` wait for room                                                                           |
| O2 slow subscriber                         | Close its channel; it resumes from the buffer                                                                        | Drop its events silently (the starter); an unbounded queue; per-subscriber cursors into the buffer (the approach at scale) |
| O3 resume past the buffer                  | A gap frame before the backlog                                                                                       | A close code; HTTP 410 before the upgrade                                                                                  |
| O4 first connection                        | Snapshot first, then connect from its seq                                                                            | Connect and fetch at once (the starter)                                                                                    |
| O5 a seq never arrives                     | Reconnect from the last unbroken seq                                                                                 | Write it off as a gap after N seqs; wait indefinitely                                                                      |
| O6 status while a seq is missing           | `stale`, with the seq named                                                                                          | `gap`; a fifth status                                                                                                      |
| O7 state shape                             | Keep every event by seq, derive attempts                                                                             | Update attempts in place                                                                                                   |
| O8 snapshot against events                 | Newest snapshot by seq wins; older attempts from the log                                                             | Replay every event on top of the snapshot (the provided tests reject it)                                                   |
| O9 event for an attempt never seen         | Create it from that event                                                                                            | Drop the event; mark the record incomplete                                                                                 |
| O10 after a gap                            | Refetch the snapshot                                                                                                 | Leave the ends the gap hid unknown                                                                                         |
| O11 running bars while not updated         | Keep growing, wash out the unknown part                                                                              | Stop the bar; grow it unmarked; a new colour                                                                               |
| O12 repeated retry                         | Idempotent by attempt                                                                                                | Idempotency keys stored on the server                                                                                      |
| O13 run status after a retry               | Infer it in the client                                                                                               | Show the server's `blocked`; a new engine event                                                                            |
| O14 banner before a run                    | Nothing until there is a run id                                                                                      | "Connecting to the run."                                                                                                   |
| O15 between a retry's 202 and its dispatch | "Retry requested" until `step.dispatched`; after 10 s say it has not been seen                                       | Report the retry as failed after a timeout                                                                                 |
| O16 where failures live                    | A Failures panel above the timeline; retried failures become history lines; a fault report when `retryable` is false | A popover on the bar; a detail drawer; retry-all; dismissing a failure; notifications                                      |
| O17 seeing what reached the browser        | A debug view, off by default, with the event log                                                                     | —                                                                                                                          |
| O18 the axis once nothing is running       | Stop at the latest end                                                                                               | Always follow `now` (the starter); stop on run status                                                                      |
| O19 showing the workflow | Flat on the page above the timeline, one column per dependency depth, linked to the bars by hover | A sheet or a dialog; drawing it inside the timeline |
| O20 arriving at a run already in trouble | The run in the URL (`?run=r-n`); a run the simulator does not have says so | — |
| O21 the screen before a run | The workflow from `GET /workflows`, every step pending | An empty page |
| O22 finding another run | A rail of every run, newest first, polled | A dropdown; the failing step per run |
| P7 starting a run with a chosen failure    | Optional `{"fail_step"}` on `POST /runs`, picked in the debug view                                                   | Restart the simulator with a knob (P3, reversed); new workflow files                                                       |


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

- **A run opened after it started shows only the latest attempt of each
  step.** From the rail, a link or a reload, the screen applies the snapshot
  and resumes from its seq (O4), so a failure retried before it was opened
  is not shown. The screen says so (O22).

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
- **Already changed:**
  - A gap frame `{"type":"gap","from","earliest"}` before the backlog, when
  the buffer cannot serve `resume_from` (O3).
  - `POST /runs` takes an optional body `{"fail_step"}`; a step not in the
  workflow is 400 `unknown_step` (P7).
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

## The retry endpoint, for an integrator

`POST /runs/{id}/steps/{stepID}/retry`, body `{"attempt": n}`: the attempt you
saw fail. Accepted means the retry is queued, not done: the stream confirms it
with `step.dispatched` for `next_attempt`.

| Status | `error` | When |
| --- | --- | --- |
| 202 | — | Retry claimed, now or by an earlier identical call. Same body both times. |
| 400 | `bad_request` | The body is not empty and not `{"attempt": n}` (unknown fields refused). |
| 400 | `bad_attempt` | `attempt` is below 1, or the step has not reached it. |
| 404 | `unknown_step` | No such step in this run. |
| 409 | `not_failed` | That attempt has not failed (running, done, pending). |
| 409 | `not_retryable` | The instrument says retrying cannot succeed. |
| 409 | `stale_attempt` | The step has moved past that attempt. |

Every refusal is `{error, message, step}`; `step` is the step as it is now,
with the instrument's `error`. A call that names its `attempt` is safe to
repeat: a retried request, a double click and a second script all get the same
202 and one new attempt.

```bash
# Retry attempt 1. Sending it twice queues one retry, not two.
$ curl -X POST localhost:5002/runs/r-1/steps/warm_reagent_plate/retry -d '{"attempt":1}'
{"run_id":"r-1","step_id":"warm_reagent_plate","next_attempt":2,"status":"pending"}   # 202
$ curl -X POST localhost:5002/runs/r-1/steps/warm_reagent_plate/retry -d '{"attempt":1}'
{"run_id":"r-1","step_id":"warm_reagent_plate","next_attempt":2,"status":"pending"}   # 202

# A step that cannot be retried says why, and what the instrument reported.
$ curl -X POST localhost:5002/runs/r-2/steps/read_plate/retry -d '{"attempt":1}'
{"error":"not_retryable",
 "message":"read_plate cannot be retried: last calibration was 41 days ago; limit is 30.",
 "step":{"id":"read_plate","status":"failed","attempt":1,
         "error":{"code":"CALIBRATION_EXPIRED","retryable":false,
                  "context":{"service_ticket":"SVC-3312", ...}}, ...}}           # 409
```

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
- **`http.go`:**
  - Removes the server-wide `held` buffer (F4).
  - `createRun` reads an optional `{"fail_step"}` body (P7).
  - `listRuns` reads each run's status under the run's lock (F9).
- **`retry.go`:** `ClaimRetry(stepID) (int, bool)` becomes
`ClaimRetry(stepID, seen int) Claim`, so a refusal can say why.
- **`api.ts`:**
  - `retryStep` gains `attempt` and returns `{ok: true, nextAttempt}` or
  `{ok: false, error, message}`; responses are parsed with Zod (O15).
  - `createRun` takes an optional failing step (P7).
  - A non-OK response throws `HttpError` with its status, so a 404 is told
    apart from a blip (O20).
  - `listRuns` sorts newest first; `fetchWorkflow` added (O21, O22).
- **`socket.ts`:** `connect` returns `SocketHandle {close, reconnect}` instead
of a close function.
- **`runState.ts`:** `applySnapshot` takes `unknown` and parses it itself.
- **`types.ts`:** adds `GapFrame`.
- **`RunPage.tsx`:**
  - Fetches the snapshot before connecting (O4).
  - Refetches the snapshot after a gap (O10).
  - Reconnects to fetch a missing seq (O5).
  - Shows the banner only once a run exists (O14).
  - Shows the Failures panel and sends retries (O15, O16).
  - Shows the debug view (O17).
  - Shows the workflow above the timeline (O19).
  - Keeps the run in the URL and joins it on load (O20).
  - Shows the workflow before a run (O21) and a rail of every run (O22).
- **`Timeline.tsx`:** takes optional props `knownUntil` (O11), `axisEnd`
(O18), `onSelect` (O16), and `highlight` and `onHover` (O17).
Draws no axis ticks until a step has started (O18). Has a key for the bar
colours. `highlight` takes a step id for every attempt of it (O19).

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

- The brief was clear, although it intentionally left a lot up for  
interpretation. For example, it does not say what you, the reviewer, will find most  
compelling,  I certainly curated my prompting more than i typically would. But I think that resulted in better documentation that I'd be happy to share with my team. 
- It took about 7 hours against the suggested 2–4. The extra time went on
documentation, which I chose to do.
- Absolutely worth the time - I've enjoyed getting my head into a meaty problem. It was rewarding to feel like I'd internalised a little bit more of the domain. 
- Finding the time - I'm a full time dad with a full time job!  
- Nothing, I think it leaves enough ambiguity to allow the candidate to strike a balance between creativity and panic. Jokes aside, I like the fact that it got me questioning what is important to demonstrate. I hope I got that right. 

