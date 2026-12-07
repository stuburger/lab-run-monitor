// What the screen may claim about its own completeness: the connection
// states beyond the provided gate-4 tests. See decisions.md O5, O6, O14.
import { describe, expect, test } from 'vitest'
import { z } from 'zod'
import fixture from './fixtures/run-with-retry.json'
import { LabEventSchema } from '../src/lib/schema'
import {
  applyResync,
  isGapFrame,
  selectResyncDue,
  HOLE_AFTER,
  applyMessage,
  applyTransport,
  createRunState,
  applySnapshot,
  selectBeingUpdated,
  selectConnection,
  selectMissingSeq,
  selectResumeFrom,
  selectTracks,
  selectAxisEnd,
} from '../src/lib/runState'
import type { LabEvent, RunState, Snapshot } from '../src/lib/runState'

// Parsed, not cast: a fixture that drifts from the wire contract fails here.
const CLEAN: LabEvent[] = z.array(LabEventSchema).parse(fixture)
const fold = (events: unknown[], from: RunState = createRunState()) =>
  events.reduce<RunState>((s, e) => applyMessage(s, e), from)
const open = () => applyTransport(createRunState(), 'open')

describe('connecting', () => {
  test('nothing heard yet is connecting, not live', () => {
    expect(selectConnection(createRunState()).status).toBe('connecting')
  })

  test('the socket opening is what makes it live', () => {
    expect(selectConnection(open()).status).toBe('live')
  })
})

describe('closed socket', () => {
  test('mid-run, the note says the screen is not being updated', () => {
    const c = selectConnection(
      applyTransport(fold(CLEAN.slice(0, 10), open()), 'closed'),
    )
    expect(c.status).toBe('stale')
    expect(c.note).toMatch(/not being updated/)
  })

  test('after run.completed, the note says the record is final', () => {
    const c = selectConnection(applyTransport(fold(CLEAN, open()), 'closed'))
    expect(c.status).toBe('stale')
    expect(c.note).toMatch(/completed/)
  })

  test('reopening returns to live', () => {
    const s = applyTransport(applyTransport(open(), 'closed'), 'open')
    expect(selectConnection(s).status).toBe('live')
  })
})

describe('a seq missing on an open socket', () => {
  test('reordering within the threshold stays live', () => {
    const late = CLEAN.slice(0, 20).filter((e) => e.seq !== 11)
    // 10 is the last seq before the hole: up to HOLE_AFTER - 1 later seqs is still reordering
    const withinThreshold = late.filter((e) => e.seq < 10 + HOLE_AFTER)
    expect(selectConnection(fold(withinThreshold, open())).status).toBe('live')
  })

  test('the note names the missing seq', () => {
    const c = selectConnection(
      fold(
        CLEAN.filter((e) => e.seq !== 11),
        open(),
      ),
    )
    expect(c.status).toBe('stale')
    expect(c.note).toMatch(/Event 11/)
  })

  test('the resume position stops below the hole, so a reconnect can fill it', () => {
    expect(selectResumeFrom(fold(CLEAN.filter((e) => e.seq !== 11)))).toBe(10)
  })

  test('the missing seq arriving late restores live and the full resume position', () => {
    const s = fold([...CLEAN.filter((e) => e.seq !== 11), CLEAN[10]], open())
    expect(selectConnection(s).status).toBe('live')
    expect(selectResumeFrom(s)).toBe(28)
  })
})

describe('gap frame', () => {
  const gap = { type: 'gap', from: 8, earliest: 15 }
  const afterGap = () =>
    fold(
      [...CLEAN.slice(0, 8), gap, ...CLEAN.filter((e) => e.seq >= 15)],
      open(),
    )

  test('the note names the seqs that cannot be recovered', () => {
    expect(selectConnection(afterGap()).note).toMatch(/events 9–14/)
  })

  test('the written-off seqs do not hold back the resume position', () => {
    expect(selectResumeFrom(afterGap())).toBe(28)
  })

  test('a gap with the socket closed says both', () => {
    expect(selectConnection(applyTransport(afterGap(), 'closed')).note).toMatch(
      /could not be recovered.*not being updated/,
    )
  })

  test('a gap outranks a closed socket: the loss is the more serious claim', () => {
    expect(selectConnection(applyTransport(afterGap(), 'closed')).status).toBe(
      'gap',
    )
  })

  // Code review #5: only seqs the client does not hold were lost.
  test('the gap note counts only seqs this client never received', () => {
    // holds 1–11 and 13–20, missing 12; reconnects from 11; buffer starts at 18
    const s = fold(
      [
        ...CLEAN.filter((e) => e.seq <= 20 && e.seq !== 12),
        { type: 'gap', from: 11, earliest: 18 },
      ],
      open(),
    )
    const note = selectConnection(s).note ?? ''
    expect(note).toMatch(/event 12 could not/)
    expect(note).not.toMatch(/12–17/)
  })

  test('a second gap is described too', () => {
    const s = fold(
      [
        ...CLEAN.slice(0, 8),
        { type: 'gap', from: 8, earliest: 15 },
        ...CLEAN.filter((e) => e.seq >= 15 && e.seq <= 20),
        { type: 'gap', from: 20, earliest: 25 },
        ...CLEAN.filter((e) => e.seq >= 25),
      ],
      open(),
    )
    const note = selectConnection(s).note ?? ''
    expect(note).toMatch(/9–14/)
    expect(note).toMatch(/21–24/)
  })

  // Code review #7: one definition of a gap frame, shared by runState and RunPage.
  test('a gap frame needs numeric from and earliest', () => {
    expect(isGapFrame({ type: 'gap', from: 8, earliest: 15 })).toBe(true)
    expect(isGapFrame({ type: 'gap' })).toBe(false)
    expect(isGapFrame({ type: 'gap', from: '8', earliest: 15 })).toBe(false)
  })
})

describe('frames this client does not recognise', () => {
  test('without a seq: ignored, not applied and not fatal', () => {
    const s = fold(CLEAN.slice(0, 5), open())
    for (const junk of [
      null,
      42,
      'x',
      {},
      { type: 'step.started' },
      { seq: 'six' },
    ]) {
      expect(applyMessage(s, junk)).toBe(s)
    }
  })

  // A newer server may send an event type this code has never seen. It still
  // took a seq, so treating it as never received leaves a hole no reconnect
  // can fill (code review F9 #2).
  const newer = {
    seq: 6,
    run_id: 'r-1',
    type: 'step.paused',
    at: '2026-12-07T10:00:00Z',
  }

  test('with a seq: counted as received, so the resume position moves past it', () => {
    const s = fold([...CLEAN.slice(0, 5), newer, ...CLEAN.slice(6, 8)], open())
    expect(selectResumeFrom(s)).toBe(8)
  })

  test('with a seq: never reported missing, and the screen stays live', () => {
    const s = fold(
      [...CLEAN.slice(0, 5), newer, ...CLEAN.slice(6, 6 + HOLE_AFTER + 2)],
      open(),
    )
    expect(selectMissingSeq(s)).toBeNull()
    expect(selectConnection(s).status).toBe('live')
  })

  test('with a seq: nothing is drawn from it', () => {
    const before = fold(CLEAN.slice(0, 5), open())
    expect(selectTracks(applyMessage(before, newer))).toEqual(
      selectTracks(before),
    )
  })

  test("with a seq but another run's id: not ours, ignored", () => {
    const s = applySnapshot(open(), {
      seq: 0,
      run: { id: 'r-1', status: 'running', steps: [] },
    })
    expect(applyMessage(s, { ...newer, run_id: 'r-2' })).toBe(s)
  })
})

describe('fetching a missing seq (O5, O6)', () => {
  const withHole = CLEAN.filter((e) => e.seq !== 11)

  test('no seq is reported missing while reordering is within the threshold', () => {
    expect(
      selectMissingSeq(fold(withHole.filter((e) => e.seq < 10 + HOLE_AFTER))),
    ).toBeNull()
  })

  test('past the threshold the missing seq is named, for RunPage to reconnect', () => {
    expect(selectMissingSeq(fold(withHole))).toBe(11)
  })

  test('while reconnecting to fetch it the screen is stale, not gap', () => {
    const s = applyTransport(fold(withHole, open()), 'closed')
    expect(selectConnection(s).status).toBe('stale')
    expect(selectConnection(s).note).toMatch(/Reconnecting to fetch it/)
  })

  test('the buffer replaying it restores live', () => {
    const s = applyTransport(fold([...withHole, CLEAN[10]], open()), 'open')
    expect(selectMissingSeq(s)).toBeNull()
    expect(selectConnection(s).status).toBe('live')
  })

  test('the server saying it is gone makes it a gap', () => {
    const s = fold(
      [{ type: 'gap', from: 10, earliest: 12 }],
      fold(withHole, open()),
    )
    expect(selectMissingSeq(s)).toBeNull()
    expect(selectConnection(s).status).toBe('gap')
    expect(selectConnection(s).note).toMatch(/event 11 could not/)
  })

  // Code review #3: the "reconnect once per missing seq" guard lives in the run state,
  // so a new run (a new state) starts without it.
  test('a reconnect is due once per missing seq', () => {
    const s = fold(withHole, open())
    expect(selectResyncDue(s)).toBe(11)
    expect(selectResyncDue(applyResync(s, 11))).toBeNull()
  })

  test('a new run is not blocked by the previous run having fetched the same seq', () => {
    const previous = applyResync(fold(withHole, open()), 11)
    expect(selectResyncDue(previous)).toBeNull()
    expect(selectResyncDue(fold(withHole, open()))).toBe(11)
  })
})

describe('snapshot refetch after a gap (O10)', () => {
  /** The snapshot the server would return at `seq`: each step's latest attempt. */
  function snapshotAt(seq: number): Snapshot {
    const rows = new Map<string, Snapshot['run']['steps'][number]>()
    for (const e of CLEAN.filter((x) => x.seq <= seq && x.step_id)) {
      const r = rows.get(e.step_id!) ?? {
        id: e.step_id!,
        device_id: e.device_id!,
        depends_on: null,
        status: 'pending',
        attempt: 0,
        started_at: null,
        ended_at: null,
        error: null,
      }
      if (e.attempt! > r.attempt && e.type === 'step.dispatched') {
        Object.assign(r, {
          attempt: e.attempt!,
          status: 'dispatched',
          started_at: null,
          ended_at: null,
          error: null,
        })
      }
      if (e.type === 'step.started')
        Object.assign(r, { status: 'running', started_at: e.at })
      if (e.type === 'step.finished')
        Object.assign(r, { status: 'done', ended_at: e.at })
      if (e.type === 'step.failed')
        Object.assign(r, { status: 'failed', ended_at: e.at, error: e.error })
      rows.set(e.step_id!, r)
    }
    return {
      seq,
      run: { id: 'r-1', status: 'running', steps: [...rows.values()] },
    }
  }
  const find = (s: RunState, step: string, n: number) =>
    selectTracks(s)
      .flatMap((t) => t.attempts)
      .find((a) => a.stepId === step && a.attempt === n)

  const gapA = () =>
    fold(
      [
        ...CLEAN.slice(0, 8),
        { type: 'gap', from: 8, earliest: 15 },
        ...CLEAN.filter((e) => e.seq >= 15 && e.seq <= 18),
      ],
      open(),
    )

  test('before the refetch, ends lost in the gap are missing', () => {
    expect(find(gapA(), 'fill_reagent_plate', 1)?.endedAt).toBeNull()
    expect(find(gapA(), 'fill_buffer_plate', 1)?.startedAt).toBeNull()
  })

  test('the refetched snapshot repairs them and the status stays gap', () => {
    const s = applySnapshot(gapA(), snapshotAt(18))
    expect(find(s, 'fill_reagent_plate', 1)?.status).toBe('done')
    expect(find(s, 'incubate_samples', 1)?.endedAt).not.toBeNull()
    expect(find(s, 'fill_buffer_plate', 1)?.startedAt).not.toBeNull()
    expect(selectConnection(s).status).toBe('gap')
  })
  // s-gap-retry: the failure, run.blocked, the retry and attempt 2 all fell in
  // the gap. The screen must say so, and must not claim attempt 1 ended.
  test('a gap that swallowed a failure and its retry is admitted, and the retry is repaired', () => {
    const missed = fold(
      [
        ...CLEAN.slice(0, 16),
        { type: 'gap', from: 16, earliest: 22 },
        ...CLEAN.filter((e) => e.seq >= 22 && e.seq <= 24),
      ],
      open(),
    )
    expect(selectConnection(missed).note).toMatch(/events 17–21/)
    expect(find(missed, 'warm_reagent_plate', 1)?.endedAt).toBeNull()
    expect(find(missed, 'warm_reagent_plate', 2)).toBeUndefined()
    expect(find(missed, 'combine', 1)?.status).toBe('done')

    const s = applySnapshot(missed, snapshotAt(24))
    expect(find(s, 'warm_reagent_plate', 2)?.status).toBe('done')
    expect(find(s, 'warm_reagent_plate', 1)?.endedAt).toBeNull()
    expect(selectConnection(s).status).toBe('gap')
  })

  // Same gap. Attempt 1 has only step.started, but attempt 2 exists, and only
  // a retry of a failed attempt makes one: attempt 1 ended, failed, at a time
  // the gap took. Drawn running to now, it grew forever and kept the axis
  // moving after the run completed (code review F9 #1).
  test('an attempt replaced inside the gap is not left running', () => {
    const s = applySnapshot(
      fold(
        [
          ...CLEAN.slice(0, 16),
          { type: 'gap', from: 16, earliest: 22 },
          ...CLEAN.filter((e) => e.seq >= 22),
        ],
        open(),
      ),
      snapshotAt(28),
    )
    expect(find(s, 'warm_reagent_plate', 1)).toMatchObject({
      status: 'failed',
      endedAt: null,
      endLost: true,
    })
    expect(selectAxisEnd(s)).not.toBeNull()
  })

  test('an attempt with no later attempt keeps its end open, not lost', () => {
    expect(find(gapA(), 'fill_reagent_plate', 1)?.endLost).toBe(false)
  })
})

// O11: a running bar is drawn to now only while the screen is being updated.
// A gap is a loss in the past: once the hole is written off and the socket
// is open, new events are arriving and running bars are current again.
describe('whether the screen is being updated (O11)', () => {
  test('an open socket with nothing missing is being updated', () => {
    expect(selectBeingUpdated(fold(CLEAN.slice(0, 5), open()))).toBe(true)
  })

  test('not before the socket opens', () => {
    expect(selectBeingUpdated(createRunState())).toBe(false)
  })

  test('not while the socket is closed', () => {
    const s = applyTransport(fold(CLEAN.slice(0, 5), open()), 'closed')
    expect(selectBeingUpdated(s)).toBe(false)
  })

  test('not while a seq is missing', () => {
    const s = fold(CLEAN.slice(1, 2 + HOLE_AFTER), open())
    expect(selectMissingSeq(s)).not.toBeNull()
    expect(selectBeingUpdated(s)).toBe(false)
  })

  test('again after a gap, once the socket is open and nothing is missing', () => {
    const s = fold(
      [{ type: 'gap', from: 0, earliest: 10 }, ...CLEAN.slice(9, 12)],
      open(),
    )
    expect(selectConnection(s).status).toBe('gap')
    expect(selectBeingUpdated(s)).toBe(true)
  })
})
