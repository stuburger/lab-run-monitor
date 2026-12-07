// Everything the screen shows comes from here. Two sources feed it:
//
//   * a snapshot -- current state, and the stream position it reflects
//   * a stream of frames: events, which can arrive late, twice, or out of
//     order, and the gap frame, which says part of the stream is gone
//
// Shape (decisions.md O7): every event received is kept, by seq. Attempts are
// never stored; selectors derive them from the newest snapshot plus the
// events above its seq, in seq order. Arrival order and duplicates therefore
// cannot change what the screen shows, and the full log stays available for
// debugging.
//
// Plain TypeScript on purpose: no React in this file, so the tests call
// straight into it.
import type { GapFrame, LabEvent, Snapshot, StepError } from './types'
import { DEVICES } from './types'
import { z } from 'zod'
import { GapFrameSchema, LabEventSchema, SnapshotSchema } from './schema'

export type AttemptStatus = 'dispatched' | 'running' | 'done' | 'failed'

/** One occupancy of one device by one step. */
export interface Attempt {
  stepId: string
  attempt: number
  deviceId: string
  status: AttemptStatus
  refused: boolean
  /**
   * step.dispatched (or later) seen. A refusal alone is not one: the device
   * was busy and the engine still holds the step pending (F9 #9).
   */
  dispatched: boolean
  /**
   * It ended, but when was lost in a gap: a later attempt of the step exists,
   * and only a retry of a failed attempt makes one. `endedAt` stays null;
   * `endBy` is the latest it can have ended (F9 #1).
   */
  endLost: boolean
  /** With endLost: the next attempt's first known time, or null. */
  endBy: number | null
  /** Epoch ms, or null while the instrument has not confirmed it started. */
  startedAt: number | null
  /** Epoch ms, or null while it is still running. Never guess this. */
  endedAt: number | null
  /** Why it failed, when it did. Null otherwise. */
  error: StepError | null
}

export interface Track {
  deviceId: string
  attempts: Attempt[]
}

export type ConnectionStatus = 'connecting' | 'live' | 'stale' | 'gap'

export interface Connection {
  status: ConnectionStatus
  /** Highest sequence number applied with nothing missing below it. */
  lastSeq: number
  /** Shown to the user when the status is not 'live'. */
  note?: string
}

/** The socket as RunPage last reported it. */
export type Transport = 'connecting' | 'open' | 'closed'

/**
 * How many later seqs may arrive while one is missing before the screen
 * stops claiming to be live. Larger than ordinary reordering, so a late
 * event does not raise an alarm (decisions.md O5, provisional).
 */
export const HOLE_AFTER = 8

/** Not exported as a contract: the selectors are the contract, not this. */
export interface RunState {
  /** The newest snapshot applied, or null before one arrives. */
  base: Snapshot | null
  /** Every event received, keyed by seq. A duplicate overwrites itself. */
  events: ReadonlyMap<number, LabEvent>
  /**
   * Highest seq with every seq at or below it accounted for: received, covered
   * by the snapshot, or written off by a gap frame. Where to resume from.
   */
  contiguous: number
  /** Highest seq received or covered by a snapshot. */
  maxSeen: number
  /** Every gap frame received. Never cleared: the loss is permanent. */
  gaps: readonly GapFrame[]
  /**
   * Seqs of frames that carried a seq but did not parse as an event: a newer
   * server's event type, say. Received, so they hold back nothing (F9 #2).
   */
  unreadable: ReadonlySet<number>
  /**
   * The missing seq a reconnect was last requested for (O5). Kept in run
   * state, so a new run starts without it (code review #3).
   */
  resyncedFor: number | null
  transport: Transport
  /**
   * Retries the endpoint accepted (202) that the stream has not confirmed
   * yet: step id -> the attempt it will dispatch (decisions.md O15).
   */
  retryRequested: ReadonlyMap<string, number>
}

export function createRunState(): RunState {
  return {
    base: null,
    events: new Map(),
    contiguous: 0,
    maxSeen: 0,
    gaps: [],
    unreadable: new Set(),
    resyncedFor: null,
    transport: 'connecting',
    retryRequested: new Map(),
  }
}

/**
 * Record a retry the endpoint accepted: the step shows "retry requested"
 * until the stream shows `nextAttempt` (decisions.md O15). Nothing but the
 * stream confirms a retry, so this only marks the wait. A request for an
 * attempt the stream has already shown changes nothing.
 */
export function applyRetryRequested(
  state: RunState,
  stepId: string,
  nextAttempt: number,
): RunState {
  const seen = derive(state).attempts.some(
    (a) => a.stepId === stepId && a.attempt >= nextAttempt,
  )
  if (seen || state.retryRequested.get(stepId) === nextAttempt) return state
  const retryRequested = new Map(state.retryRequested)
  retryRequested.set(stepId, nextAttempt)
  return { ...state, retryRequested }
}

/**
 * Fold in a snapshot. The newest snapshot by seq wins; an older one, which can
 * arrive after the events that followed it, changes nothing. Its seq is a
 * position the stream has covered, so it advances the resume position.
 * Anything that is not a snapshot (an error body, say) is ignored.
 */
export function applySnapshot(state: RunState, input: unknown): RunState {
  const parsed = SnapshotSchema.safeParse(input)
  if (!parsed.success) return state
  const snap = parsed.data
  if (state.base && snap.seq < state.base.seq) return state
  return advance({
    ...state,
    base: snap,
    contiguous: Math.max(state.contiguous, snap.seq),
    maxSeen: Math.max(state.maxSeen, snap.seq),
  })
}

/**
 * Fold in one frame off the socket. A frame is an event, a gap frame, or
 * something this client does not recognise: a newer server may send frame
 * types this code has never seen. One of those that carries a seq still took
 * that seq, so it is counted as received; anything else is ignored.
 */
export function applyMessage(state: RunState, msg: unknown): RunState {
  const gap = GapFrameSchema.safeParse(msg)
  if (gap.success) return applyGap(state, gap.data)
  const event = LabEventSchema.safeParse(msg)
  if (event.success) return applyEvent(state, event.data)
  const numbered = NumberedFrameSchema.safeParse(msg)
  if (numbered.success) return applyUnreadable(state, numbered.data)
  return state
}

/** Just enough of a frame to know it took a seq, and whose run it is. */
const NumberedFrameSchema = z.object({
  seq: z.number().int().positive(),
  run_id: z.string().optional(),
})

function applyUnreadable(
  state: RunState,
  f: z.infer<typeof NumberedFrameSchema>,
): RunState {
  if (state.base && f.run_id !== undefined && f.run_id !== state.base.run.id)
    return state
  if (state.events.has(f.seq) || state.unreadable.has(f.seq)) return state
  return advance({
    ...state,
    unreadable: new Set(state.unreadable).add(f.seq),
    maxSeen: Math.max(state.maxSeen, f.seq),
  })
}

/** Received: an event, or a frame with that seq this client could not read. */
function received(state: RunState, seq: number): boolean {
  return state.events.has(seq) || state.unreadable.has(seq)
}

/** Whether a frame is a well-formed gap frame. Shared with RunPage. */
export function isGapFrame(msg: unknown): msg is GapFrame {
  return GapFrameSchema.safeParse(msg).success
}

/**
 * Fold in one already-typed event. Stored by seq, so a duplicate is a no-op
 * and order of arrival does not matter. Once a snapshot names the run, events
 * for any other run are ignored.
 */
export function applyEvent(state: RunState, e: LabEvent): RunState {
  // Each run has its own seqs. An event for another run (F4) would collide
  // with ours by seq, so it is not ours to apply.
  if (state.base && e.run_id !== state.base.run.id) return state
  if (received(state, e.seq)) return state
  const events = new Map(state.events)
  events.set(e.seq, e)
  return advance({ ...state, events, maxSeen: Math.max(state.maxSeen, e.seq) })
}

/**
 * Fold in a transport change: the socket opened, or it went away. A closed
 * socket does not change what the lab is doing, only what this screen can
 * honestly claim to know.
 */
export function applyTransport(
  state: RunState,
  kind: 'open' | 'closed',
): RunState {
  const transport: Transport = kind === 'open' ? 'open' : 'closed'
  return state.transport === transport ? state : { ...state, transport }
}

/**
 * Record that a reconnect has been requested to fetch `seq`, so RunPage asks
 * once per missing seq (O5).
 */
export function applyResync(state: RunState, seq: number): RunState {
  return state.resyncedFor === seq ? state : { ...state, resyncedFor: seq }
}

/**
 * The server cannot replay from+1 .. earliest-1. Those seqs are written off,
 * so the resume position moves past them, and every gap is kept for good.
 */
function applyGap(state: RunState, g: GapFrame): RunState {
  return advance({
    ...state,
    gaps: [...state.gaps, g],
    contiguous: Math.max(state.contiguous, g.earliest - 1),
    maxSeen: Math.max(state.maxSeen, g.earliest - 1),
  })
}

/** Move `contiguous` forward over every seq now held. */
function advance(state: RunState): RunState {
  let c = state.contiguous
  while (received(state, c + 1)) c++
  return c === state.contiguous ? state : { ...state, contiguous: c }
}

// ---------------------------------------------------------------------------
// Selectors. Derived on demand and cached per state object.
// ---------------------------------------------------------------------------

/** One track per device, in DEVICES order. Overlapping attempts on one track
 *  are physically impossible -- an instrument does one thing at a time.
 *  A device not in DEVICES gets a track after them, so nothing is dropped. */
const KNOWN_DEVICES: ReadonlySet<string> = new Set(DEVICES)

export function selectTracks(state: RunState): Track[] {
  return cached(trackCache, state, () => {
    const byDevice = new Map<string, Attempt[]>()
    for (const a of derive(state).attempts) {
      const list = byDevice.get(a.deviceId) ?? []
      list.push(a)
      byDevice.set(a.deviceId, list)
    }
    const order = [
      ...DEVICES,
      ...[...byDevice.keys()].filter((d) => !KNOWN_DEVICES.has(d)),
    ]
    return order.map((deviceId) => ({
      deviceId,
      attempts: (byDevice.get(deviceId) ?? []).sort(byTime),
    }))
  })
}

/**
 * Where the timeline's axis ends (decisions.md O18): null while any attempt
 * is open (no end yet), meaning "follow now"; otherwise the latest end the
 * screen knows. A blocked or completed run then stops moving, so its bars do
 * not shrink while nothing happens. Based on attempts, not run status: the
 * status can be lost in a gap, the attempts are what is drawn.
 */
export function selectAxisEnd(state: RunState): number | null {
  const attempts = derive(state).attempts
  // An attempt whose end was lost in a gap is closed, not open (F9 #1).
  if (
    attempts.length === 0 ||
    attempts.some((a) => a.endedAt === null && !a.endLost)
  )
    return null
  const ends = attempts.flatMap((a) =>
    a.endedAt !== null ? [a.endedAt] : a.endBy !== null ? [a.endBy] : [],
  )
  return ends.length > 0 ? Math.max(...ends) : null
}

/** One failed attempt, as the failure surface shows it (decisions.md O16). */
export interface FailureView {
  stepId: string
  attempt: number
  deviceId: string
  /** Epoch ms of step.failed. */
  failedAt: number | null
  /** Machine-readable, e.g. SETPOINT_NOT_REACHED. */
  code: string
  /** The instrument's own sentence. */
  detail: string
  /** False when retrying cannot succeed (an expired calibration). */
  retryable: boolean
  /** Exactly as the instrument sent it; keys differ per instrument and fault. */
  context: Record<string, unknown>
  /** A later attempt of the same step exists: history, nothing to act on. */
  superseded: boolean
  /** The step's latest attempt, which for history says how the retry went. */
  latest: { attempt: number; status: AttemptStatus }
  /** What the screen offers. */
  action: 'retry' | 'retry-requested' | 'none'
  /** The attempt an accepted retry will dispatch, while action is retry-requested. */
  nextAttempt?: number
  /**
   * Steps downstream of this one, in run order, that have not finished: what
   * the failure is holding up. Empty for history, and without a snapshot (no
   * definition to read `depends_on` from).
   */
  holdingUp: string[]
}

/** One step of the run's workflow, placed for drawing (decisions.md O19). */
export interface WorkflowNode {
  stepId: string
  deviceId: string
  /** 0 for a step with no dependencies; otherwise one after its latest dependency. */
  column: number
  /** Position within its column, in the order the run lists its steps. */
  row: number
  /** The latest attempt's status; `pending` before any attempt. */
  status: AttemptStatus | 'pending'
  /** The latest attempt; 0 before any. */
  attempt: number
}

export interface Workflow {
  nodes: WorkflowNode[]
  /** One per dependency between two steps the run has. */
  edges: { from: string; to: string }[]
}

/**
 * The run's own workflow, from the snapshot's `depends_on` (decisions.md
 * O19). Nothing before a snapshot: the stream does not carry the definition.
 */
export function selectWorkflow(state: RunState): Workflow {
  return cached(workflowCache, state, () => {
    const latest = latestAttempts(derive(state).attempts)
    return layout(
      (state.base?.run.steps ?? []).map((st) => ({
        id: st.id,
        deviceId: st.device_id,
        dependsOn: st.depends_on ?? [],
      })),
      (id) => latest.get(id),
    )
  })
}

/** A step as a workflow definition states it. */
export interface StepDefinition {
  id: string
  deviceId: string
  dependsOn: string[]
}

/**
 * The workflow before there is a run: the definition alone, every step
 * pending (decisions.md O21).
 */
export function workflowFromDefinition(steps: StepDefinition[]): Workflow {
  return layout(steps, () => undefined)
}

function layout(
  steps: StepDefinition[],
  latestOf: (stepId: string) => Attempt | undefined,
): Workflow {
  const ids = new Set(steps.map((st) => st.id))
  const deps = new Map(
    steps.map((st) => [st.id, st.dependsOn.filter((d) => ids.has(d))]),
  )
  const column = new Map<string, number>()
  const place = (id: string, seen: Set<string>): number => {
    const known = column.get(id)
    if (known !== undefined) return known
    if (seen.has(id)) return 0 // a cycle: the engine could never run it; draw it anyway
    seen.add(id)
    const c =
      Math.max(-1, ...(deps.get(id) ?? []).map((d) => place(d, seen))) + 1
    column.set(id, c)
    return c
  }
  const rows = new Map<number, number>()
  const nodes = steps.map((st): WorkflowNode => {
    const c = place(st.id, new Set())
    const row = rows.get(c) ?? 0
    rows.set(c, row + 1)
    const a = latestOf(st.id)
    return {
      stepId: st.id,
      deviceId: st.deviceId,
      column: c,
      row,
      status: a?.status ?? 'pending',
      attempt: a?.attempt ?? 0,
    }
  })
  const edges = steps.flatMap((st) =>
    (deps.get(st.id) ?? []).map((d) => ({ from: d, to: st.id })),
  )
  return { nodes, edges }
}

/** Steps that depend on `stepId`, directly or not, that have not finished. */
function heldUpBy(state: RunState, stepId: string): string[] {
  const { nodes, edges } = selectWorkflow(state)
  const below = new Set<string>()
  const walk = (id: string) => {
    for (const e of edges)
      if (e.from === id && !below.has(e.to)) {
        below.add(e.to)
        walk(e.to)
      }
  }
  walk(stepId)
  return nodes
    .filter((n) => below.has(n.stepId) && n.status !== 'done')
    .map((n) => n.stepId)
}

function latestAttempts(attempts: Attempt[]): Map<string, Attempt> {
  const latest = new Map<string, Attempt>()
  for (const a of attempts) {
    // Refused but not dispatched: nothing has been sent yet (F9 #9).
    if (!a.dispatched) continue
    const seen = latest.get(a.stepId)
    if (!seen || a.attempt > seen.attempt) latest.set(a.stepId, a)
  }
  return latest
}

/**
 * Every failed attempt, actionable ones first (decisions.md O16). Only the
 * latest attempt of a step can be acted on; a failure that was retried is
 * history. Between an accepted retry and its dispatch the action is
 * `retry-requested` (O15).
 */
export function selectFailures(state: RunState): FailureView[] {
  return cached(failureCache, state, () => {
    const attempts = derive(state).attempts
    const latest = latestAttempts(attempts)
    const out: FailureView[] = []
    for (const a of attempts) {
      if (a.status !== 'failed' || !a.error) continue
      const last = latest.get(a.stepId)!
      const superseded = last.attempt > a.attempt
      const requested = state.retryRequested.get(a.stepId)
      const waiting =
        !superseded && requested !== undefined && requested > a.attempt
      out.push({
        stepId: a.stepId,
        attempt: a.attempt,
        deviceId: a.deviceId,
        failedAt: a.endedAt,
        code: a.error.code,
        detail: a.error.detail,
        retryable: a.error.retryable,
        context: a.error.context ?? {},
        superseded,
        latest: { attempt: last.attempt, status: last.status },
        action: superseded
          ? 'none'
          : waiting
            ? 'retry-requested'
            : a.error.retryable
              ? 'retry'
              : 'none',
        ...(waiting ? { nextAttempt: requested } : {}),
        holdingUp: superseded ? [] : heldUpBy(state, a.stepId),
      })
    }
    return out.sort(
      (x, y) =>
        Number(x.superseded) - Number(y.superseded) ||
        (y.failedAt ?? 0) - (x.failedAt ?? 0) ||
        y.attempt - x.attempt,
    )
  })
}

export function selectRunStatus(state: RunState): string {
  return derive(state).runStatus
}

/**
 * What the screen can honestly claim, most serious first:
 *  gap        part of the run can never be replayed (sticky)
 *  stale      the socket is closed, or a seq is missing on an open socket
 *  connecting nothing has been heard yet
 *  live       complete and current
 */
export function selectConnection(state: RunState): Connection {
  return cached(connectionCache, state, () => {
    const lastSeq = state.contiguous
    if (state.gaps.length > 0) {
      return {
        status: 'gap',
        lastSeq,
        note:
          `Reconnected, but ${describeLost(state)} could not be recovered. Part of this run is missing from the screen.` +
          // Two facts, one banner: the loss is permanent, and right now
          // nothing new is arriving either.
          (state.transport === 'closed'
            ? ' Disconnected again: not being updated.'
            : ''),
      }
    }
    const missing = selectMissingSeq(state)
    if (missing !== null) {
      // O6: stale while the client reconnects to fetch it. If the server can
      // no longer replay it, a gap frame follows and the status becomes gap.
      return {
        status: 'stale',
        lastSeq,
        note: `Event ${missing} has not arrived. Reconnecting to fetch it; until then the record may be incomplete.`,
      }
    }
    if (state.transport === 'closed') {
      const done = derive(state).runStatus === 'completed'
      return {
        status: 'stale',
        lastSeq,
        note: done
          ? 'Disconnected. The run had completed, so this record is final.'
          : 'Disconnected. This screen is not being updated.',
      }
    }
    if (state.transport === 'connecting')
      return { status: 'connecting', lastSeq }
    return { status: 'live', lastSeq }
  })
}

/**
 * Whether new events are reaching the screen right now: the socket is open
 * and no seq is missing. A gap is a loss in the past, so it does not count
 * once the hole is written off. While this is false, a running bar is drawn
 * as known only up to the moment it became false (decisions.md O11).
 */
export function selectBeingUpdated(state: RunState): boolean {
  return state.transport === 'open' && selectMissingSeq(state) === null
}

/**
 * The seq missing on this connection, once HOLE_AFTER later seqs have arrived
 * without it; null otherwise. RunPage reconnects when this becomes non-null
 * (decisions.md O5); the resume position stops just below it.
 */
export function selectMissingSeq(state: RunState): number | null {
  return state.maxSeen - state.contiguous >= HOLE_AFTER
    ? state.contiguous + 1
    : null
}

/**
 * The missing seq a reconnect should now be requested for: the missing seq,
 * unless a reconnect was already requested for it. RunPage reconnects when
 * this is non-null and records it with applyResync.
 */
export function selectResyncDue(state: RunState): number | null {
  const missing = selectMissingSeq(state)
  return missing !== null && missing !== state.resyncedFor ? missing : null
}

/**
 * The seqs every gap frame wrote off that this client never received, as
 * text: "event 12", "events 9–14", "events 9–14 and 21–24". A gap frame's
 * range starts at the client's resume position, which can sit below seqs it
 * already holds, so only those it lacks were lost (code review #5).
 */
function describeLost(state: RunState): string {
  const lost = new Set<number>()
  for (const g of state.gaps)
    for (let seq = g.from + 1; seq < g.earliest; seq++)
      if (!received(state, seq)) lost.add(seq)
  const seqs = [...lost].sort((a, b) => a - b)
  if (seqs.length === 0) return 'part of the stream'
  const ranges: string[] = []
  let start = seqs[0]!
  let prev = start
  for (const seq of [...seqs.slice(1), Number.NaN]) {
    if (seq === prev + 1) {
      prev = seq
      continue
    }
    ranges.push(start === prev ? `${start}` : `${start}–${prev}`)
    start = prev = seq
  }
  const word = seqs.length === 1 ? 'event' : 'events'
  return `${word} ${ranges.length > 1 ? ranges.slice(0, -1).join(', ') + ' and ' + ranges.at(-1) : ranges[0]}`
}

/** What to ask the server to resume from on the next connection attempt:
 *  the highest seq with nothing missing below it, so a reconnect can fill a hole. */
export function selectResumeFrom(state: RunState): number {
  return state.contiguous
}

/** Every event received, in seq order. For debugging and the event log. */
export function selectEvents(state: RunState): LabEvent[] {
  return [...state.events.values()].sort((a, b) => a.seq - b.seq)
}

// ---------------------------------------------------------------------------
// Derivation: the snapshot, then events above its seq, in seq order.
// ---------------------------------------------------------------------------

interface Derived {
  attempts: Attempt[]
  runStatus: string
}

const RANK: Record<AttemptStatus, number> = {
  dispatched: 0,
  running: 1,
  done: 2,
  failed: 2,
}

/**
 * Build attempts and run status.
 *
 * The snapshot is authoritative for what it covers: events at or below its
 * seq are not applied to the attempts it holds (they are kept in the log).
 * The snapshot has one row per step -- the latest attempt -- so an earlier
 * attempt of a step (a failure that was retried) is taken from those older
 * events, the one thing the snapshot cannot represent (decisions.md O8).
 */
function derive(state: RunState): Derived {
  return cached(deriveCache, state, () => {
    const attempts = new Map<string, Attempt>()
    const base = state.base
    const covered = base?.seq ?? 0
    // step -> the lowest attempt the snapshot speaks for. Older attempts of
    // that step are taken from the log.
    const latest = new Map<string, number>()
    let runStatus = base?.run.status ?? 'unknown'
    const events = selectEvents(state)
    const failedInLog = new Set(
      events
        .filter((e) => e.seq <= covered && e.type === 'step.failed')
        .map((e) => key(e.step_id ?? '', e.attempt ?? 0)),
    )

    for (const st of base?.run.steps ?? []) {
      // A claimed retry is `pending` at the attempt that failed, its error
      // already cleared: the snapshot speaks only for the next attempt, and
      // the failure is taken from the log (code review #1). Pending without
      // a logged failure means not yet dispatched.
      const claimedRetry =
        st.status === 'pending' && failedInLog.has(key(st.id, st.attempt))
      latest.set(st.id, claimedRetry ? st.attempt + 1 : st.attempt)
      // attempt 0 never ran; a pending row holds no attempt that has run
      if (st.attempt < 1 || st.status === 'pending') continue
      attempts.set(key(st.id, st.attempt), {
        stepId: st.id,
        attempt: st.attempt,
        deviceId: st.device_id,
        status: asStatus(st.status),
        refused: false,
        dispatched: true,
        endLost: false,
        endBy: null,
        startedAt: toMs(st.started_at),
        endedAt: toMs(st.ended_at),
        error: st.status === 'failed' ? st.error : null,
      })
    }

    for (const e of events) {
      if (e.seq <= covered) {
        // Covered by the snapshot. Only history it cannot hold is taken.
        const snapAttempt = latest.get(e.step_id ?? '')
        if (snapAttempt === undefined || !e.attempt || e.attempt >= snapAttempt)
          continue
      } else if (e.type === 'run.blocked') {
        runStatus = 'blocked'
      } else if (e.type === 'run.completed') {
        runStatus = 'completed'
      }
      merge(attempts, e)
    }
    closeReplaced(attempts, latest)
    return {
      attempts: [...attempts.values()],
      runStatus: afterRetry(runStatus, attempts),
    }
  })
}

/**
 * Run status once a retry is in play (decisions.md O13). The engine sets the
 * run `blocked` once and keeps it until `completed`: nothing says it is
 * running again, and a retry that fails publishes no second `run.blocked`.
 * So while the server says running or blocked, apply the engine's own rule to
 * the latest attempt of each step: a failure with nothing active is blocked,
 * anything else is running.
 */
function afterRetry(status: string, attempts: Map<string, Attempt>): string {
  if (status !== 'running' && status !== 'blocked') return status
  const latest = new Map<string, Attempt>()
  for (const a of attempts.values()) {
    const seen = latest.get(a.stepId)
    if (!seen || a.attempt > seen.attempt) latest.set(a.stepId, a)
  }
  const now = [...latest.values()]
  const active = now.some(
    (a) => a.status === 'dispatched' || a.status === 'running',
  )
  const failed = now.some((a) => a.status === 'failed')
  return failed && !active ? 'blocked' : 'running'
}

/**
 * Apply one step event to its attempt, creating the attempt if this is the
 * first event seen for it (decisions.md O9): a partial record that is true
 * beats no record. Status only moves forward, so a late `step.started` never
 * undoes a `step.finished`.
 */
function merge(attempts: Map<string, Attempt>, e: LabEvent): void {
  if (!e.step_id || !e.attempt || !e.device_id) return
  const k = key(e.step_id, e.attempt)
  const a = attempts.get(k) ?? {
    stepId: e.step_id,
    attempt: e.attempt,
    deviceId: e.device_id,
    status: 'dispatched',
    refused: false,
    dispatched: false,
    endLost: false,
    endBy: null,
    startedAt: null,
    endedAt: null,
    error: null,
  }
  const at = Date.parse(e.at)
  if (e.type !== 'step.refused') a.dispatched = true
  switch (e.type) {
    case 'step.dispatched':
      break
    case 'step.refused':
      a.refused = true
      break
    case 'step.started':
      a.startedAt = at
      raise(a, 'running')
      break
    case 'step.finished':
      a.endedAt = at
      a.error = null
      raise(a, 'done')
      break
    case 'step.failed':
      a.endedAt = at
      a.error = e.error ?? null
      raise(a, 'failed')
      break
    default:
      return
  }
  attempts.set(k, a)
}

/**
 * An attempt with no end, of a step that has a later attempt, ended: only a
 * retry of a failed attempt makes a new one, so it failed. Its end fell in a
 * gap. Left open, it was drawn running to now forever (F9 #1). `snapLatest`
 * is the attempt the snapshot speaks for, per step.
 */
function closeReplaced(
  attempts: Map<string, Attempt>,
  snapLatest: Map<string, number>,
): void {
  const all = [...attempts.values()]
  for (const a of all) {
    if (a.endedAt !== null) continue
    const later = all
      .filter((b) => b.stepId === a.stepId && b.attempt > a.attempt)
      .sort((x, y) => x.attempt - y.attempt)
    if (later.length === 0 && (snapLatest.get(a.stepId) ?? 0) <= a.attempt)
      continue
    raise(a, 'failed')
    a.endLost = true
    const next = later[0]
    a.endBy = next ? (next.startedAt ?? next.endedAt) : null
  }
}

function raise(a: Attempt, s: AttemptStatus): void {
  if (RANK[s] >= RANK[a.status]) a.status = s
}

function asStatus(s: string): AttemptStatus {
  return s === 'running' || s === 'done' || s === 'failed' ? s : 'dispatched'
}

function key(stepId: string, attempt: number): string {
  return `${stepId}#${attempt}`
}

function toMs(iso: string | null): number | null {
  return iso === null ? null : Date.parse(iso)
}

/** Earliest first by start (or end, if the start is unknown); then by id. */
function byTime(a: Attempt, b: Attempt): number {
  const ta = a.startedAt ?? a.endedAt ?? Number.POSITIVE_INFINITY
  const tb = b.startedAt ?? b.endedAt ?? Number.POSITIVE_INFINITY
  return ta - tb || a.stepId.localeCompare(b.stepId) || a.attempt - b.attempt
}

// ---------------------------------------------------------------------------
// Frame recognition and caching.
// ---------------------------------------------------------------------------

// State objects are never mutated, so a WeakMap keyed on them is a safe cache:
// RunPage re-renders every 250ms and must not re-derive each time.
const deriveCache = new WeakMap<RunState, Derived>()
const trackCache = new WeakMap<RunState, Track[]>()
const failureCache = new WeakMap<RunState, FailureView[]>()
const workflowCache = new WeakMap<RunState, Workflow>()
const connectionCache = new WeakMap<RunState, Connection>()

function cached<T>(
  cache: WeakMap<RunState, T>,
  state: RunState,
  build: () => T,
): T {
  let v = cache.get(state)
  if (v === undefined) {
    v = build()
    cache.set(state, v)
  }
  return v
}

export type { LabEvent, Snapshot, StepError }
