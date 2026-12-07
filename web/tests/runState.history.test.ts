// How the record is built from a snapshot and the event log: what is kept,
// what wins, and what a partial record looks like. See decisions.md O7–O9.
import { describe, expect, test } from 'vitest'
import { z } from 'zod'
import fixture from './fixtures/run-with-retry.json'
import { LabEventSchema } from '../src/lib/schema'
import {
  applyMessage,
  applySnapshot,
  createRunState,
  selectEvents,
  selectResumeFrom,
  selectRunStatus,
  selectTracks,
} from '../src/lib/runState'
import type { LabEvent, RunState, Snapshot } from '../src/lib/runState'

// Parsed, not cast: a fixture that drifts from the wire contract fails here.
const CLEAN: LabEvent[] = z.array(LabEventSchema).parse(fixture)
const fold = (events: unknown[], from: RunState = createRunState()) =>
  events.reduce<RunState>((s, e) => applyMessage(s, e), from)
const attempts = (s: RunState) => selectTracks(s).flatMap((t) => t.attempts)
const find = (s: RunState, step: string, n: number) =>
  attempts(s).find((a) => a.stepId === step && a.attempt === n)

function snapshot(
  seq: number,
  steps: Snapshot['run']['steps'],
  status = 'running',
): Snapshot {
  return { seq, run: { id: 'r-1', status, steps } }
}

describe('the event log (O7)', () => {
  test('every event is kept once, in seq order, whatever the arrival order', () => {
    const s = fold([...CLEAN].reverse().concat(CLEAN))
    expect(selectEvents(s).map((e) => e.seq)).toEqual(CLEAN.map((e) => e.seq))
  })

  test('selectors return the same object until the state changes', () => {
    const s = fold(CLEAN)
    expect(selectTracks(s)).toBe(selectTracks(s))
  })
})

describe('dispatched and refused attempts', () => {
  test('are held with no start and no end before the instrument confirms', () => {
    const s = fold(CLEAN.slice(0, 6))
    for (const step of [
      'incubate_samples',
      'fill_reagent_plate',
      'fill_buffer_plate',
    ]) {
      const a = find(s, step, 1)
      expect(a, step).toBeDefined()
      expect(a!.startedAt).toBeNull()
      expect(a!.endedAt).toBeNull()
    }
    expect(find(s, 'fill_buffer_plate', 1)!.refused).toBe(true)
  })

  // step.refused means the device was busy: the engine still holds the step
  // pending. Only step.dispatched sends it (code review F9 #9).
  test('a refusal alone is not a dispatch', () => {
    const s = fold(CLEAN.slice(0, 6)) // seq 6: fill_buffer_plate refused, never dispatched
    expect(find(s, 'fill_buffer_plate', 1)!.dispatched).toBe(false)
    expect(find(s, 'fill_reagent_plate', 1)!.dispatched).toBe(true)
  })

  test('the dispatch that follows a refusal makes it dispatched', () => {
    const s = fold(CLEAN.slice(0, 10)) // seq 10: fill_buffer_plate dispatched
    expect(find(s, 'fill_buffer_plate', 1)!.dispatched).toBe(true)
  })
})

describe('an event for an attempt never seen (O9)', () => {
  test('a finish with no start creates the attempt, start unknown', () => {
    const finishOnly = CLEAN.find((e) => e.seq === 15)! // fill_buffer_plate finished
    const a = find(fold([finishOnly]), 'fill_buffer_plate', 1)
    expect(a).toBeDefined()
    expect(a!.status).toBe('done')
    expect(a!.startedAt).toBeNull()
    expect(a!.endedAt).toBe(Date.parse(finishOnly.at))
  })

  test('a late start fills in the start and does not undo the finish', () => {
    const s = fold([15, 12].map((n) => CLEAN.find((e) => e.seq === n)!))
    const a = find(s, 'fill_buffer_plate', 1)!
    expect(a.status).toBe('done')
    expect(a.startedAt).not.toBeNull()
  })
})

describe('snapshot against the log (O8)', () => {
  const warm2Done = snapshot(
    21,
    [
      {
        id: 'warm_reagent_plate',
        device_id: 'incubator-1',
        depends_on: null,
        status: 'done',
        attempt: 2,
        started_at: CLEAN[19]!.at,
        ended_at: CLEAN[20]!.at,
        error: null,
      },
    ],
    'blocked',
  )

  // http.go reads Watermark() before taking Mu, so a snapshot can already
  // reflect events above its seq (d-race). Replaying them must change nothing.
  test('a snapshot ahead of its own seq, then the events it already reflects, matches in-order delivery', () => {
    const row = (
      id: string,
      device: string,
      status: string,
      started: string | null,
      ended: string | null,
    ) => ({
      id,
      device_id: device,
      depends_on: null,
      status,
      attempt: 1,
      started_at: started,
      ended_at: ended,
      error: null,
    })
    // seq 3, but the rows already show the dispatches of seq 4 and 5
    const ahead = snapshot(3, [
      row(
        'fill_sample_plate',
        'liquid-handler-1',
        'done',
        CLEAN[1]!.at,
        CLEAN[2]!.at,
      ),
      row('incubate_samples', 'incubator-1', 'dispatched', null, null),
      row('fill_reagent_plate', 'liquid-handler-1', 'dispatched', null, null),
    ])
    const fromSnapshot = fold(
      CLEAN.slice(3, 8),
      applySnapshot(createRunState(), ahead),
    )
    expect(selectTracks(fromSnapshot)).toEqual(
      selectTracks(fold(CLEAN.slice(0, 8))),
    )
  })

  test('an older snapshot arriving after newer events changes nothing', () => {
    const s = applySnapshot(fold(CLEAN.slice(0, 20)), warm2Done)
    expect(applySnapshot(s, snapshot(3, []))).toBe(s)
  })

  test('a failed attempt the snapshot cannot hold is kept from the log', () => {
    // Events 1..21 arrive, then a snapshot at 21 that only knows attempt 2.
    const s = applySnapshot(fold(CLEAN.slice(0, 21)), warm2Done)
    expect(find(s, 'warm_reagent_plate', 1)?.status).toBe('failed')
    expect(find(s, 'warm_reagent_plate', 1)?.error?.code).toBe(
      'SETPOINT_NOT_REACHED',
    )
    expect(find(s, 'warm_reagent_plate', 2)?.status).toBe('done')
  })

  test('run status comes from the snapshot, then from events above its seq', () => {
    const failed = snapshot(
      18,
      [
        {
          id: 'warm_reagent_plate',
          device_id: 'incubator-1',
          depends_on: null,
          status: 'failed',
          attempt: 1,
          started_at: CLEAN[15]!.at,
          ended_at: CLEAN[16]!.at,
          error: CLEAN[16]!.error ?? null,
        },
      ],
      'blocked',
    )
    const s = applySnapshot(createRunState(), failed)
    expect(selectRunStatus(s)).toBe('blocked')
    expect(selectRunStatus(fold(CLEAN.slice(18), s))).toBe('completed')
  })

  test('the snapshot seq is the resume position', () => {
    expect(selectResumeFrom(applySnapshot(createRunState(), warm2Done))).toBe(
      21,
    )
  })

  // Code review #1: a claimed retry shows as pending at the same attempt in the snapshot.
  // The failed attempt it replaces is only in the log, and must stay there.
  test('a snapshot taken between a retry claim and its dispatch keeps the failed attempt', () => {
    const claimed = snapshot(18, [
      {
        id: 'warm_reagent_plate',
        device_id: 'incubator-1',
        depends_on: null,
        status: 'pending',
        attempt: 1,
        started_at: null,
        ended_at: null,
        error: null,
      },
    ])
    const s = applySnapshot(fold(CLEAN.slice(0, 18)), claimed)
    const a = find(s, 'warm_reagent_plate', 1)
    expect(a?.status).toBe('failed')
    expect(a?.error?.code).toBe('SETPOINT_NOT_REACHED')
  })

  // Code review #4: an error body is not a snapshot.
  test('a response that is not a snapshot is ignored, not applied', () => {
    const s = fold(CLEAN.slice(0, 5))
    const notASnapshot = { error: 'no such run' }
    expect(applySnapshot(s, notASnapshot)).toBe(s)
    expect(() => selectTracks(applySnapshot(s, notASnapshot))).not.toThrow()
  })
})

describe('events for another run (F4)', () => {
  test('are ignored once a snapshot names the run', () => {
    const s = applySnapshot(createRunState(), snapshot(0, []))
    const other = { ...CLEAN[0]!, run_id: 'r-2' }
    expect(applyMessage(s, other)).toBe(s)
    expect(applyMessage(s, CLEAN[0])).not.toBe(s)
  })
})

// The engine sets the run `blocked` once and keeps it there until `completed`:
// no event says the run is running again, and a second failure publishes no
// second `run.blocked`. The client applies the engine's own rule to the latest
// attempt of each step: a failure and nothing active is blocked (O13).
describe('run status after a retry (O13)', () => {
  const retried = (n: number) => fold(CLEAN.slice(0, n))

  test('blocked once the failure stops the run', () => {
    expect(selectRunStatus(retried(18))).toBe('blocked')
  })

  test('running again once the retry is dispatched', () => {
    expect(selectRunStatus(retried(19))).toBe('running')
    expect(selectRunStatus(retried(21))).toBe('running')
  })

  test('a dispatch that arrives before the run.blocked it follows still reads running', () => {
    const s = fold([...CLEAN.slice(0, 17), CLEAN[18], CLEAN[17]])
    expect(selectRunStatus(s)).toBe('running')
  })

  test('blocked again when the retry fails, with no second run.blocked', () => {
    const at = CLEAN[19]!.at
    const failedAgain = [
      ...CLEAN.slice(0, 20),
      {
        ...CLEAN[16]!,
        seq: 21,
        attempt: 2,
        at,
      },
    ]
    expect(selectRunStatus(fold(failedAgain))).toBe('blocked')
  })

  test('a blocked snapshot whose rows show the retry running reads running', () => {
    const s = applySnapshot(
      createRunState(),
      snapshot(
        20,
        [
          {
            id: 'warm_reagent_plate',
            device_id: 'incubator-1',
            depends_on: null,
            status: 'running',
            attempt: 2,
            started_at: CLEAN[19]!.at,
            ended_at: null,
            error: null,
          },
        ],
        'blocked',
      ),
    )
    expect(selectRunStatus(s)).toBe('running')
  })

  test('completed stays completed', () => {
    expect(selectRunStatus(fold(CLEAN))).toBe('completed')
  })
})
