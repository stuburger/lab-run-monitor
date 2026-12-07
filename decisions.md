# Decision records

One record per decision, in ADR form: the question, its context, the options,
what was decided (or is recommended), and what follows from it. `NOTES.md` is
curated from this before submission. The same records, with diagrams and
screen states, are in the reference artifact:
https://claude.ai/artifact/VpN1cUfqqmoqbxaBrZXh4g

IDs: **P** = how the work is done, **O** = design. Status is **Accepted** or
**Proposed** (recommended, not yet decided). Earlier drafts used D1–D8:
D1–D4 are now P1–P4, D5 is O1, D6 is O2, D7 is O12, and D8 (tests written
before `stream.go`) is folded into O1 and O2.

---

## Process

### P1. Which simulator: Go or Python?
**Accepted 2026-12-02.** Go. Some prior Go experience (Pulumi), and
production runs Go and Python behind the contracts, so either is relevant.

### P2. Write code first, or map the data flow first?
**Accepted 2026-12-02.** Map it first: the reference artifact draws every
screen state from the fixture and links it to sequence diagrams. The brief is
about what the screen may honestly claim, which depends on knowing which
events produce which screen.

### P3. Should a run be startable from a template (clean, incubator fails, not retryable) for smoke testing?
**Superseded by P7, 2026-12-07.** Was: No. `FAIL_STEP` and the chaos knobs are read once
per process, so templates mean changing `POST /runs` and the engine for a
debugging aid. Restarting the simulator with a knob does the same job.

### P4. Do the new tests need new recorded fixtures?
**Accepted 2026-12-06.** No, not for now. The provided tests derive variants
from `run-with-retry.json` by transformation (`scramble()`, `filter`, `map`).
New tests do the same. Revisit if a case cannot be derived.

---

### P5. Validate data from the wire with Zod, or check it by hand and cast?
**Accepted 2026-12-07.** Zod. `web/src/lib/schema.ts` holds one schema per
wire shape (event, gap frame, snapshot, POST/GET /runs), each annotated
`z.ZodType<Interface>` against `types.ts`, so `tsc` fails if they drift.
`applyMessage` and `applySnapshot` `safeParse` their input; `api.ts` throws
on a non-OK status and parses every body. No `as` casts remain in `src/`.
Unknown fields are stripped, not rejected, so a newer server stays readable.
The provided `runState.replay.test.ts` still casts its fixture; left as
provided. New tests parse the fixture with the schema.

---

### P6. Is the deliverable the working app, or the app and its documentation?
**Accepted 2026-12-07.** Both, with the documentation as a primary output,
not a by-product.
- The reference artifact (screens, sequence diagrams as built and original,
  decision records, vocabulary) and this file are what I study before an
  interview, what I would share with a team to spread the knowledge, and
  what I come back to when I need to remember why a choice was made.
- Consequence: every decision updates the code, `decisions.md`, the
  artifact's decision record and its As built diagrams together.
- `NOTES.md` states this as a goal of the submission.

### P7. Should a run be startable with a chosen failure, from the browser and from tests?
**Accepted 2026-12-07.** Yes. Reverses P3.
- Why P3 was wrong: `NewRun` already takes the failing step per run; only
  `http.go` read it from `FAIL_STEP`, once per process. The change is
  `createRun` alone.
- `POST /runs` takes an optional body `{"fail_step": "<step id>"}`; `""` is a
  clean run; left out, `FAIL_STEP` applies. A step not in the workflow is 400
  `unknown_step`; a malformed body, an unknown field or trailing data is 400
  `bad_request`. `api.ts` `createRun(failStep?)` sends it.
- The debug view (O17) has a scenario picker: simulator default, clean, and
  one failure per instrument the README names (incubator, liquid handler,
  plate reader). The chaos settings stay env vars: they are about the
  connection, not the run.
- Not built: new workflow files. The three failures cover every instrument in
  the one workflow; another workflow would test layout, not failures.
- Tests: `runs_test.go` (`TestCreateRunChoosesItsFailure`, 7 cases);
  `api.test.ts` ("createRun"); `e2e/debug.spec.ts` (a plate reader run blocks,
  a clean run completes). Passing.

---

## Stream (`simulator/stream.go`, `ws.go`)

### O1. When the replay buffer is full, should `Publish` evict the oldest event, grow the buffer, or wait for room?
**Accepted 2026-12-06.**
- Context: `stream.go:37`, "deciding what happens when it fills is part of
  the exercise".
- Decision: a circular buffer that evicts the oldest event. A resume is a gap
  when `resumeFrom + 1` is older than the oldest event held.
- Rejected: growing without bound (memory grows with the run); waiting for
  room (stops the engine).
- Consequences: a gap is possible on any reconnect that outlasts the buffer. A
  snapshot does not stand in for evicted events: it restores the latest
  attempt per step, not history. Attempts replaced inside a gap, and
  refusals, are lost for good, so the gap has to be shown to the user.
- Implemented 2026-12-06 in `stream.go`: a fixed `[]Event` with `start` and
  `n`; `lastSeq` is the watermark. `bufSize < 1` is treated as 1. A caller
  already at or past `lastSeq` gets no backlog and no gap.
- Tests: `TestBufferKeepsTheMostRecent`, `TestSubscribeDuringPublishLosesNothing`
  (`stream_test.go`), provided `TestSeqIsAssignedAndMonotonic`,
  `TestResumeReturnsExactlyTheGap`, `TestEvictedCursorReportsGap`. Passing
  under `-race`, 30 repeated runs.

### O2. When a subscriber's channel is full because its socket is not reading, should `Publish` drop its events, queue them without limit, or disconnect it so it resumes?
**Accepted 2026-12-06.**
- Context: `stream_test.go:79`, "more than one defensible answer. Blocking is
  not one of them." The starter drops silently, which leaves a hole the
  subscriber cannot see.
- Decision: close its channel and remove it from `subs`. `serveWS` sees the
  channel closed and drops the socket; the client reconnects with
  `resume_from` and gets the backlog, or a gap.
- Rejected: an unbounded queue per subscriber (memory). Not chosen but named
  for `NOTES.md` as the approach at scale: subscribers that read from the
  buffer at their own position, as JetStream consumers do.
- Consequences: reuses the resume path that already has to exist. Few readers
  per run (a tab, perhaps a script), so mass reconnects are not a concern.
  `cancel` must tolerate a channel the stream already closed.
- Implemented 2026-12-06. Each subscriber channel holds 256 events
  (`minSubSize`): enough that a tick's burst never disconnects a healthy
  viewer. First implemented as `max(bufSize, 256)` "so a subscriber is never
  dropped while the buffer could still replay what it is missing"; the code
  review showed that reasoning backwards. A subscriber dropped early resumes
  from the buffer and loses nothing, while a channel the size of the buffer
  costs that much memory per viewer. Corrected 2026-12-07.
- Tests: `TestStalledSubscriberIsClosed` (rewritten to be deterministic: the
  healthy subscriber is drained after each publish), provided
  `TestOneStalledViewerDoesNotBreakTheRun`. Passing.

### O3. When a client asks to resume from a seq the buffer no longer holds, how does the server tell it: a frame on the open socket, a close code, or a refused upgrade?
**Accepted 2026-12-06.**
- Context: `ws.go:57` TASK 4, "the shape is yours". The vitest tests already
  send `{type: 'gap', from, earliest}` into `applyMessage`.
- Decision: one JSON frame, written before the backlog:
  `{"type":"gap","from":<resumeFrom>,"earliest":<oldest seq held>}`. Then the
  backlog, then live.
- Rejected: a close code (the client loses what the buffer still holds and
  has to reconnect anyway); HTTP 410 before the upgrade (same, plus no
  socket).
- Consequences: the frame has a `type` no event uses and no `seq`, so a
  client, or an integrator, can tell it from an event and from a clean
  resume. It becomes part of the event contract in `events.go` and `types.ts`.
- Implemented 2026-12-06: `GapFrame` and `FrameGap` in `events.go`, written
  by `serveWS` through a new `writeFrame`. `earliest` is the first backlog
  seq, or `Watermark()+1` if the backlog is empty.
- Tests: `ws_test.go` — gap frame first then the backlog, no gap frame on a
  clean resume. Passing. The vitest gap tests wait on `runState.ts`.
  End to end: `scripts/check-gap.sh` runs `e2e/gap.spec.ts` with
  `SOCKET_KILL_MS=2500 SOCKET_REJECT_MS=6000 REPLAY_BUFFER_SIZE=2` (gap line in
  the debug view, banner `gap`). Passing; fails at the gap line without the
  settings.

### O4. Is a first connection with `resume_from=0` a gap when seq 1 has already been evicted, and should the browser connect before or after the snapshot is applied?
**Accepted 2026-12-06.**
- Context: `RunPage` starts `fetchSnapshot` and `connect` together, so the
  first `resume_from` is usually 0.
- Decision: yes, 0 is a position like any other: a gap if seq 1 is gone. And
  `RunPage` connects only after the snapshot is applied, so the first
  `resume_from` is the snapshot's seq and that gap rarely happens.
- Consequences: changes provided code (`RunPage.tsx`). Implemented
  2026-12-06: `RunPage` fetches the snapshot (retrying with backoff on
  failure), applies it to `stateRef` synchronously, then connects.
- Tests: `TestResumeFromZeroAfterEvictionIsAGap` (`ws_test.go`). Passing.

---

## State layer (`web/src/lib/runState.ts`)

### O5. When the browser sees a seq missing from the stream, should it wait, write the seq off and show a gap, or reconnect from the last unbroken seq so the buffer can fill the hole?
**Accepted 2026-12-06.** Option 2: reconnect from the last unbroken seq.
- Context: test "when a sequence number never arrives": a fold with seq 11
  missing must not be `live`, and later events must still land.
  `applyMessage` is pure and synchronous, so no rule can use a clock.
- Where holes come from: a single WebSocket runs over TCP and never reorders
  or loses within a connection. With O2, the stream no longer drops silently.
  So in this system the only source of a hole is the simulated chaos
  (`writeWithChaos` holding an event that is never released).
- Options:
  1. Write off after N later seqs, show `gap`. Simple. A false, permanent
     alarm whenever the event was only late; N has no right value (at
     `REORDER_PCT=30` displacement averages about 3 with no upper limit).
  2. Reconnect from the last unbroken seq after N later seqs. The buffer
     fills the hole, or the server sends a gap frame, so the server decides.
  3. Wait indefinitely. Fails the test.
- Recommendation: option 2.
- Is it better UX? For the record, yes: the screen ends up correct, and the
  red `gap` banner only appears when history is really lost. A permanent
  alarm for something recoverable erodes trust in the banner. The costs:
  the screen shows `stale` for the length of a reconnect (about 250 ms), and
  under heavy reordering a small N makes that flicker. Mitigations: an N
  larger than typical reordering, and `Banner` showing `stale` only after a
  short delay. Also a change to provided code (`socket.ts` needs a way to
  force a reconnect).
- Partly implemented 2026-12-06 (needed by the provided test): a seq missing
  while `HOLE_AFTER` (8) later seqs arrive makes the status `stale` with a
  note naming it; `selectResumeFrom` returns the highest seq with nothing
  missing below it, so any reconnect asks the buffer for the hole. Not done:
  forcing that reconnect (`socket.ts`). Still open.
- Implemented 2026-12-06: `selectMissingSeq` names the seq once `HOLE_AFTER`
  later seqs have arrived without it; `RunPage` then calls the new
  `socket.reconnect()` once per missing seq (so a seq the network keeps losing
  cannot cycle the socket forever). `reconnect` detaches the old socket's
  handlers and opens a new one at once rather than waiting for its close.
- Tests: `runState.connection.test.ts` ("fetching a missing seq").

### O6. While a seq is missing, which `ConnectionStatus` does the screen report: `gap`, `stale`, or a new fifth status?
**Accepted 2026-12-06.** Follows O5: `stale` while reconnecting to fetch it,
with a note naming the seq; `gap` only when the server sends a gap frame.
Missing outranks a closed socket (the reconnect closes it on purpose).
- Tests: `runState.connection.test.ts`.

### O7. Should `runState` update attempts in place as each event arrives, or keep every event by seq and rebuild attempts from that log?
**Accepted 2026-12-06.** Option 2: keep the log.
- Why: order-independence and duplicate handling are structural; the full
  log is available for debugging; it keeps options open (replay, an event
  view, a debug export) without changing the state shape.
- Implemented: `RunState` holds `base` (newest snapshot), `events`
  (`Map<seq, LabEvent>`), `contiguous`, `maxSeen`, `gap`, `transport`.
  Attempts and run status are derived by selectors, cached per state object
  in a `WeakMap` (state is never mutated, so the cache is safe; `RunPage`
  re-renders every 250 ms).
- Consequences: each event copies the map, O(n) per event. Fine for a run of
  tens of events; a run lasting months needs a persistent map or compaction
  below the snapshot seq. For `NOTES.md` under "where it breaks".
- Tests: the provided suite (17), `runState.history.test.ts`.

### O8. When a snapshot is older than events already applied, or ahead of its own seq, which wins?
**Accepted 2026-12-06** as implemented. Changed by the provided tests.
- The recommendation was "replay every event on top of the snapshot". The
  provided test "events already covered by the snapshot are ignored"
  rejects that: replaying events at or below the snapshot's seq changes
  `refused` flags the snapshot does not carry, so the two folds differ.
- Implemented instead: the newest snapshot by seq wins; an older one is a
  no-op. Events at or below its seq are kept in the log but not applied,
  with one exception: an attempt older than the one the snapshot holds for
  that step (a failed attempt that was retried) is taken from the log,
  because the snapshot's one-row-per-step shape cannot represent it. Run
  status comes from the snapshot, then from events above its seq.
- Snapshot rows with status `pending` are skipped: not yet dispatched, or a
  claimed retry whose failure the server has already cleared.
- Tests: provided snapshot tests; `runState.history.test.ts` (older snapshot
  is a no-op, failed attempt kept from the log, run status, resume position).

### O9. When an event arrives for an attempt the browser has never seen (e.g. `step.finished` with no `step.started`), does `runState` create the attempt, drop the event, or mark the record incomplete?
**Accepted 2026-12-06.** Create it from what arrived; missing fields null.
- Implemented in `merge()`. Status only moves forward, so a late
  `step.started` fills in the start without undoing the finish.
- Consequence: `Timeline` draws a finish-only attempt as a 3px bar.
- Tests: `runState.history.test.ts` ("an event for an attempt never seen").

### O10. After a gap, should the browser refetch the snapshot to repair the latest attempt of each step, knowing it cannot restore attempts replaced inside the gap?
**Accepted 2026-12-06.** Yes; status stays `gap`.
- Implemented: `RunPage` fetches the snapshot when a gap frame arrives and
  applies it (O8 merges it without erasing older attempts).
- Seen live with `SOCKET_KILL_MS=2500 SOCKET_REJECT_MS=6000
  REPLAY_BUFFER_SIZE=2`: the run ends `completed` with all seven bars done,
  and the gap banner stays.
- Known limit: an attempt replaced inside the gap whose start was seen but
  whose end was not stays drawn as running (the snapshot holds only the
  attempt that replaced it). O11 territory.
- Tests: `runState.connection.test.ts` ("snapshot refetch after a gap").
  End to end: `e2e/gap.spec.ts` (via `scripts/check-gap.sh`): after a real
  gap the run completes with all 7 bars `done`. Passing.

---

## Screen (Problem 2 and `Timeline`)

### O11. While the connection is stale or after a gap, should running bars keep growing to `now`, stop at the last moment the browser knew about, or keep growing in a different style?
**Accepted and implemented.** Keep growing, same colour, but wash out the
part after the screen stopped being updated (a pale overlay inside the bar).
Stopping the bar would claim the step stopped; growing it unmarked would claim
the screen knows it is still running.
- `selectBeingUpdated(state)`: the socket is open and no seq is missing. A gap
  does not count once the hole is written off: it is a loss in the past, and
  O10 has already repaired the ends it hid.
- `RunPage` records `knownUntil` when that turns false (runState has no clock)
  and passes it to `Timeline`, which draws the overlay from `knownUntil` to
  `now` on bars with no end. Changes provided code: `Timeline` takes a new
  optional prop.
- Tests: `runState.connection.test.ts`, "whether the screen is being updated
  (O11)". The overlay itself was checked by hand in Chrome with
  `SOCKET_KILL_MS=4000 SOCKET_REJECT_MS=4000`.
- Not built: stopping the bar at `knownUntil`; a new colour.

### O12. What does `POST …/retry` return for each case, and how does a repeated call stay safe without storing idempotency keys?
**Accepted 2026-12-06.**
- Context: `retry.go:42`, everything unspecified. Two callers: a scientist's
  button and an integrator's script.
- Decision: idempotent by attempt.
  - Optional body `{"attempt": n}`, the attempt the caller saw fail. Omitted
    means the current attempt (keeps the provided test, which posts no body,
    passing); only a request that names its attempt is safe to repeat.
  - `ClaimRetry(stepID, seen)` compares `seen` with the step's own `Attempt`
    and `Status` inside `Run.Mu`. The engine increments `Attempt` on dispatch,
    so a claimed step reads `seen` while pending and `seen+1` once dispatched.
  - 202 `{run_id, step_id, next_attempt, status}` for claimed now or already
    claimed (same body). Accepted, not done: the stream confirms it.
  - 400 `bad_request` / `bad_attempt`; 404 `unknown_step`; 409 `not_failed`,
    `not_retryable`, `stale_attempt`. Every refusal is
    `{error, message, step}`; `step` carries the instrument's `StepError`.
  - `Retryable` is checked inside the lock (the provided `ClaimRetry` ignored
    it). Unknown JSON fields are refused.
- Consequences: `ClaimRetry` returns a `Claim` struct; `api.ts` `retryStep`
  sends `attempt`.
- Tests: `retry_test.go` (contract table, instrument error on refusal, 50
  concurrent callers claim once). Passing.

### O13. After a retry the server's run status stays `blocked` until `completed`. Should the screen show `blocked`, infer `running` from the next dispatch, or should the engine publish a new event?
**Accepted and implemented.** Infer it in the client. While the server says
`running` or `blocked`, `derive()` applies the engine's own rule
(`engine.go`: any failed and none active) to the latest attempt of each
step: a failure with nothing dispatched or running is `blocked`, anything
else is `running`.
- Found while testing: a retry that fails again publishes no second
  `run.blocked` (`engine.go` guards on `r.Status != "blocked"`). Inferring only
  from the next dispatch would have left the screen on `running`. The rule
  above covers both directions.
- Derived from the sorted log (O7), so a dispatch that arrives before the
  `run.blocked` it follows still reads `running`.
- Tests: `runState.history.test.ts`, "run status after a retry (O13)".
- Not built: a `run.resumed` event in the engine. Named in `NOTES.md`
  question 4 as a contract change to make before an integrator builds on it.

### O14. Before any run exists the banner says "Connecting to the run." Should the screen show nothing until there is a run id?
**Accepted 2026-12-06.** `RunPage` renders `<Banner>` only when there is a
`runId`. Asked alongside: which other states should the screen represent?
Implemented in `selectConnection`, most serious first:
- `gap` — part of the run can never be replayed. Sticky. The note names the
  lost seqs; if the socket is also closed, the note says so too.
- `stale`, socket closed — "not being updated"; after `run.completed`, "the
  run had completed, so this record is final" (status stays `stale`: the
  provided test requires it).
- `stale`, seq missing on an open socket — note names the missing seq (O5/O6,
  provisional: see O5).
- `connecting` — nothing heard yet.
- `live`.
- Not represented, noted: a run the server no longer knows (404 after a
  simulator restart) reconnects forever; unrecognised frames are ignored.
- Tests: `runState.connection.test.ts`.

### O15. Between a 202 from the retry endpoint and the `step.dispatched` that confirms it, what does the screen show, and what if the dispatch never comes?
**Accepted and implemented 2026-12-07.**
- While the request is in flight the button reads "Requesting…", disabled.
- On 202 the card says "Retry requested: waiting for attempt n to start",
  button disabled, until `step.dispatched` for `next_attempt` arrives; then
  the failure becomes a history line.
- No dispatch after 10 s: "The server accepted the retry; this screen has not
  seen attempt n start." It does not claim the retry failed.
- 409/400: the endpoint's `message` on the card. Not sent at all: "Retry not
  sent", button enabled again.
- The marker lives in `RunState` (`applyRetryRequested`), keyed by step and
  `next_attempt`; the 10 s clock lives in `RunPage` (runState has no clock).

### O16. Where do failures live on screen, which are still actionable after a retry, and what does the screen offer instead of a button when `retryable` is false?
**Accepted and implemented 2026-12-07.**
- A Failures panel above the timeline, one card per failed step; clicking a
  red bar scrolls to its card. Not chosen: a popover on the bar (you must
  know to click it); a detail drawer (a step before you learn why).
- Actionable: only the latest attempt of a step, while `failed`. A failure
  that was retried is history: one muted line ("attempt 1 failed:
  SETPOINT_NOT_REACHED · retried, attempt 2 done").
- A card: `detail` first, then device, attempt, when, `code`; `context` as a
  generic key/value table, keys exactly as sent, so a new instrument's keys
  appear with no code change.
- `retryable: false`: no button. The card says retrying will fail the same
  way and someone is needed at the instrument, and offers "Copy fault report"
  (step, attempt, code, detail, context; the plate reader's context carries a
  `service_ticket`).
- `selectFailures(state)` returns what each card needs, including the action:
  `retry`, `retry-requested` or `none`.
- Added with O19: the card says what the failure is holding up ("Holding up:
  combine, read_plate"), the unfinished steps downstream of it, from
  `depends_on`. `FailureView.holdingUp`; empty for history.
- Not built: retry-all, acknowledging or dismissing a failure, notifications.
- Implemented: `selectFailures`, `applyRetryRequested` (`runState.ts`);
  `retryStep` returns `{ok, nextAttempt}` or `{ok: false, error, message}`,
  parsed with Zod; `Failures.tsx`; `Timeline` takes `onSelect`.
- Tests: `runState.failures.test.ts` (15), `api.test.ts` ("retryStep", 4),
  `e2e/failures.spec.ts` (6: incubator card and retry, plate reader report,
  liquid handler keys, bar selects card, clean run has no panel). Passing.
  The 10 s message and refusals were not exercised end to end.

### O18. Once a run is blocked or completed, should the timeline's axis keep following `now`?
**Accepted and implemented 2026-12-07.** No. The axis follows `now` only
while some attempt is open (no end yet); otherwise it stops at the latest end
the screen knows.
- Why: `Timeline` scaled first start to `now` regardless, so with nothing
  running every finished bar shrank forever. Not O11: O11 is about running
  bars.
- Based on attempts, not run status: the status can be lost in a gap, the
  attempts are what is drawn. A bar still open while stale or after a gap
  keeps the axis moving, washed out as O11 says. A retry starts it again.
- `selectAxisEnd(state)`; `Timeline` takes an optional `axisEnd` prop.
- Lost: how long a run has been blocked. The failure card shows when the
  step failed instead (O16).
- Added 2026-12-07: before any step has started (no run, or only
  `step.dispatched` so far) the axis has no ticks. `Timeline` anchored it to
  `now` at both ends, so a moving 1 s window flickered "0s 1s" with no run on
  screen. Found by hand.
- Tests: `runState.axis.test.ts` (8); `e2e/timeline.spec.ts` ("before any
  step has started, the axis is empty and still"). Passing.

### O17. How do we see what reached the browser during a live run?
**Accepted 2026-12-07.** A debug view, off by default: a header toggle
(remembered in `localStorage`) or `?debug`.
- An event log under the timeline from `selectEvents(state)`: seq, time from
  the first start, type, `step#attempt`, device, error code. Gap frames are
  listed above it; connection, transport, resume position and highest seq
  seen above that. O7 (keep every event) makes this nearly free.
- Hovering a bar highlights its lines and a line its bar, as in the artifact.
  `Timeline` takes optional `highlight` and `onHover` props.
- The scenario picker (P7) lives here, so a scientist never sees it.
- Tests: `e2e/debug.spec.ts` (6 specs: hidden by default, toggle remembered,
  log in seq order, hover both ways). Passing.

### O19. Should the screen show the workflow, the definition of what is running, and where?
**Accepted and implemented 2026-12-07.** Yes: drawn flat on the page, above
the timeline, below the failures.
- Why: the timeline shows what the instruments did, never what the run is.
  Nothing said that `combine` waits on three steps, or what a failure holds
  up. The job spec: "show what moved and why".
- Source: the snapshot's `depends_on`, the run's own definition (not
  `GET /workflows`, the default one). Nothing before the snapshot.
- Layout as GitHub Actions draws a DAG: one column per dependency depth (a
  step sits one column after its latest dependency), rows in the order the
  run lists its steps, a curve from each step to each step that waits on it.
  Each step's swatch is its latest attempt's colour (`barTone`); `pending`
  before any attempt; `#n` after a retry.
- Hovering a step lights up every bar of it (and its event lines in debug);
  hovering a bar lights up its step. On by default, not only in debug
  (`lib/highlight.ts`: a step id covers every `step#attempt`).
- Not chosen: a sheet or a dialog (a step before you see it; the definition
  is context for the timeline, so it sits next to it); drawing it inside the
  timeline (lanes are devices, not steps).
- `selectWorkflow(state)` returns nodes (column, row, status, attempt) and
  edges; a dependency on a step the run does not have draws no edge; a cycle
  is drawn, not followed.
- Tests: `workflow.test.ts` (7), `e2e/workflow.spec.ts` (drawn above the
  timeline, statuses, hover both ways, hover without debug). Passing.

### O20. Can someone arrive at a run that is already in trouble?
**Accepted and implemented 2026-12-07.** Yes: the run is in the URL.
- Why: the run id lived only in React state. A reload or a second tab during
  a blocked run showed "no run": the failure and its retry were gone. The job
  spec: "users arrive precisely when something has gone wrong".
- Starting a run sets `?run=r-n` (keeping `?debug`); a page opened with it
  joins that run. Joining late already worked: snapshot first (O4), each
  step's `error` in the snapshot.
- A run the simulator does not have (404): the header says "no run r-n on
  this simulator", the URL drops it, and the snapshot is not retried.
  `api.ts` throws `HttpError` with the status, so a 404 is told apart from a
  blip.
- Still open: F7 (run ids restart with the simulator, so an old link can
  land on a new run).
- Tests: `e2e/rejoin.spec.ts` (reload a blocked run and retry it; a second
  tab sees the plate reader failure; an unknown run stops). Passing.

### O21. What does the screen show before there is a run?
**Accepted and implemented 2026-12-07.** The workflow a new run will follow,
every step pending, with the empty timeline under it.
- Source: `GET /workflows`, the provided endpoint (Go field names: `ID`,
  `DeviceID`, `DependsOn`), parsed with Zod in `fetchWorkflow`. Once a run's
  snapshot arrives, the run's own `depends_on` replaces it (O19).
- `workflowFromDefinition` and `selectWorkflow` share one layout.
- Tests: `api.test.ts` ("fetchWorkflow", 2), `workflow.test.ts` ("the
  workflow before a run"), `e2e/runs.spec.ts` (no run: 7 steps, all
  pending). Passing.

### O22. How does someone find a run other than the one on screen?
**Accepted and implemented 2026-12-07.** A rail on the left listing every run
the simulator holds, newest first, each with its status. Choosing one opens it
the same way a link does (O20).
- `GET /runs` (provided), polled every 2 s, so a run started in another tab
  or by a script appears, and the others' statuses move on.
- The run on screen shows this screen's status for it (O13); the others show
  the server's. So a run retried elsewhere reads `blocked` in the rail until
  it completes: the engine publishes nothing when a blocked run runs again
  (the contract change in NOTES question 4).
- Not chosen: a dropdown (hides the failed runs a person is looking for);
  showing the failing step per run (needs a snapshot per run every poll).
- Found in the browser: a run opened after it started (rail, link, reload)
  shows the snapshot, each step's latest attempt; a failure retried before
  it was opened, and its history line, are not shown (O4 resumes from the
  snapshot's seq). Not changed: the screen says so instead ("Opened after it
  started…", `e2e/runs.spec.ts` "a run opened after it started"). Replaying
  from seq 0 would recover short runs and raise a gap banner on long ones.
- Tests: `api.test.ts` ("listRuns": newest first), `e2e/runs.spec.ts`
  (newest first, the current run marked, choosing a run opens it). Passing.

---

## Found while implementing

### F1. A second "Start a run" on the same page kept the first run's state
Found 2026-12-06. The provided `RunPage` never reset state. With a log keyed
by seq, run 2's events (seq 1…) would all be discarded as duplicates of run
1. Fixed: the effect resets state when `runId` changes.

### F2. A gap and a closed socket at once showed only the gap
Found 2026-12-06, in a live run with `SOCKET_KILL_MS=2500
SOCKET_REJECT_MS=6000 REPLAY_BUFFER_SIZE=2`. Fixed: the gap note adds
"Disconnected again: not being updated" while the socket is closed.

### F3. After a real gap, bars whose end was lost run on forever and overlap
Seen in the same live run: `fill_reagent_plate` striped across `combine` on
the liquid handler; two steps entirely inside the gap have no bar. This is
the case O10 (refetch the snapshot) and O11 (how to draw unknown time) exist
for. Not fixed.

### F4. Reordered events leaked between runs
Found 2026-12-06 with `REORDER_PCT=30`: run 3's socket received seq 24 of
run 2. `writeWithChaos` kept held events on `Server`, shared by every socket
and run, unlocked (also a data race). Fixed: chaos state is per connection
(`chaos` in `ws.go`). Defence in depth: `applyEvent` ignores events whose
`run_id` is not the snapshot's run.

### F5. A client-initiated close never completed
`serveWS` never read from the socket, so a browser's `ws.close()` waited for
a close reply that never came, and O5's reconnect stalled. Fixed: `serveWS`
calls `conn.CloseRead`; only the `SOCKET_KILL_MS` timer, not a client
leaving, starts the `SOCKET_REJECT_MS` window.

### F6. An event held at the end of a run was never sent
A reordered event waits for the next event to release it; at the end of a
run there is none, so the last events (often `run.completed`) never arrive.
The client cannot detect this: it does not know a later seq exists, so the
screen said `running` and `live` forever. Fixed: a held event is released
after at most 200 ms (`maxHold`). A network delivers late, not never.

### F7. After a simulator restart, a page holding an old run attaches to the new one silently
Found 2026-12-06 in the browser. Run ids are `r-<n>` in memory, so after a
restart the next run is `r-1` again. A page still showing the old `r-1`
does not reset (`RunPage` resets only when `runId` changes), its socket
reconnects with the old run's `resume_from`, and every event of the new run
is dropped as a duplicate: the screen shows the old run as the new one.
Not fixed. Options: the server treats `resume_from` above its watermark as
a client from another life and says so (a frame, or a close code); and/or
`RunPage` resets on every Start, not only on a new id. In production, run
ids are unique, so only the first applies.

### F8. Code review, 2026-12-07
`/code-review` over `main...HEAD` found eight issues. Each has a test, and
all are fixed:
1. A snapshot taken between a retry claim and its dispatch dropped the failed
   attempt (O8 edge). `derive` treats a `pending` row whose attempt has a
   logged failure as a claimed retry.
2. The old socket's close reported into the next run's state. `close()` now
   detaches handlers.
3. The "reconnect once per missing seq" guard leaked across runs. It moved
   into `RunState` (`applyResync`, `selectResyncDue`).
4. An error response was applied as a snapshot and crashed the page.
   `fetchSnapshot` throws on non-OK and validates (P5); `applySnapshot`
   ignores anything that is not a snapshot.
5. The gap note overstated what was lost and described only the first gap.
   Every gap frame is kept; only seqs never received are named.
6. Subscriber channels scaled with the buffer (see O2).
7. `RunPage` had its own looser gap-frame check. It now uses `isGapFrame`
   from `runState`, a Zod schema.
8. The retry body accepted trailing data. Now 400 `bad_request`.

### F9. Second code review, 2026-12-07
`/code-review` over `main...HEAD`, after Problem 2, O19–O22 and the gap check,
found nine issues. Seven are fixed, each with a test written first and seen
failing; two are recorded decisions.
1. An attempt replaced inside a gap stayed `running` to now forever and kept
   the axis moving (worse than F3: the bar grew after the run completed). A
   later attempt of the same step means this one failed, so `derive` closes
   it: `failed`, `endLost`, drawn washed out to the next attempt's start.
   `endedAt` stays null: the end is still not guessed.
2. A frame with a seq that did not parse as an event (a newer server's event
   type) left a hole no reconnect could fill: the screen went stale for good.
   Its seq now counts as received (`unreadable`); nothing is drawn from it.
3. `GET /runs` read each run's `Status` without the run's lock: a data race,
   now polled every 2 s by the runs rail (O22). Read under `r.Mu`.
4. A retry answered after switching runs was applied to the run on screen.
   Dropped unless the run is still the one it was sent for.
5. A late 404 for a run already left cleared the run opened since. Ignored
   once the effect is cleaned up.
6. (decision) The server keeps `blocked` after a retry: O13, O22, NOTES
   question 4.
7. A `FAIL_STEP` naming no step refused every run (P7 made it so); `onStart`
   swallowed the error. Only a caller's `fail_step` is refused now; a failed
   start is shown.
8. (decision) Resuming past `lastSeq` after a simulator restart: F7.
9. A refusal (device busy) was counted as a dispatch, so the workflow showed
   the step `dispatched` and a retried failure turned to history before its
   retry was sent. Attempts now record `dispatched`.
- Also: the incubator retry spec raced the engine (dispatch can follow the
  202 within one tick). It now holds the 202 to see the disabled button.
- Tests: `runState.connection.test.ts` ("frames this client does not
  recognise", "snapshot refetch after a gap"), `runState.history.test.ts`
  ("dispatched and refused attempts"), `runState.failures.test.ts`,
  `workflow.test.ts`, `runs_test.go` (`TestListRunsWhileARunMoves` under
  `-race`, FAIL_STEP case), `e2e/runs.spec.ts` ("answers that arrive after
  switching runs", "a run the simulator will not create says so"). The
  retry-after-switch spec was also run with the guard removed: it fails.

---

## To do before submission

- [ ] `NOTES.md`: time spent (first commit 2026-12-02; track effort, not
      calendar time); the four questions; feedback on the exercise; the
      documentation goal (P6); what went beyond the four rungs and why; every
      change to provided code and why.
- [ ] `ai/`: export the AI conversations, or link them from `NOTES.md`.
- [x] Restructure the reference artifact so it reads as documentation and an
      ADR (keep decisions, tabs and screens; reorganise around them).
      Done 2026-12-07 (version 17): Start here, How it works, Screens (four
      groups), Sequences, Decisions (log, P, O, F1–F8), Verification, Reference.
- [x] Restyle the artifact after automata.tech's visual language (palette,
      type, spacing). Not their logo or name as branding: the page is mine,
      about their exercise, and must not pass as theirs.
      Done 2026-12-07 (version 18): their published tokens (JetBrains Mono
      headings, Roboto body, graphite and whitesmoke neutrals, action pink).
      The page says it is not an Automata page.
- [x] O11, O13 decided and implemented. F7 deferred, in `NOTES.md` question 2.
- [x] `ai/export.py` written. Run it on the final transcript at submission.
