// What the failure surface is built from (decisions.md O15, O16): which
// failures a person can act on, what each card shows, and what the screen
// claims between a retry request and the stream confirming it.
import { describe, expect, test } from 'vitest'
import { z } from 'zod'
import fixture from './fixtures/run-with-retry.json'
import { LabEventSchema } from '../src/lib/schema'
import {
  applyMessage,
  applyRetryRequested,
  createRunState,
  selectFailures,
} from '../src/lib/runState'
import type { LabEvent, RunState } from '../src/lib/runState'

const RUN: LabEvent[] = z.array(LabEventSchema).parse(fixture)
const upTo = (seq: number) => RUN.filter((e) => e.seq <= seq)
const fold = (events: unknown[], from: RunState = createRunState()) =>
  events.reduce<RunState>((s, e) => applyMessage(s, e), from)
const failedWarm = RUN.find((e) => e.seq === 17)!

// A step.failed for the same step and a later attempt: a retry that failed again.
function failedAgain(seq: number, attempt: number): LabEvent {
  return { ...failedWarm, seq, attempt, at: '2026-12-07T10:00:30.000Z' }
}

describe('which failures are actionable', () => {
  test('a run with no failure has nothing on the surface', () => {
    expect(selectFailures(fold(upTo(16)))).toEqual([])
  })

  test('a failed latest attempt is actionable, with retry when retryable', () => {
    const [f] = selectFailures(fold(upTo(18)))
    expect(f).toMatchObject({
      stepId: 'warm_reagent_plate',
      attempt: 1,
      deviceId: 'incubator-1',
      superseded: false,
      action: 'retry',
    })
  })

  test('a failure that cannot be retried offers no retry', () => {
    const fatal = {
      ...failedWarm,
      error: { ...failedWarm.error!, retryable: false },
    }
    const [f] = selectFailures(fold([...upTo(16), fatal]))
    expect(f).toMatchObject({
      retryable: false,
      action: 'none',
      superseded: false,
    })
  })

  // A retry claimed elsewhere, then refused while the device is busy: nothing
  // has been sent to the instrument yet (code review F9 #9, O15).
  test('a retry refused because the device is busy is not yet history', () => {
    const refused = {
      ...RUN.find((e) => e.seq === 19)!,
      seq: 19,
      type: 'step.refused' as const,
    }
    const [f] = selectFailures(fold([...upTo(18), refused]))
    expect(f).toMatchObject({ attempt: 1, superseded: false })
  })

  test('once the retry is dispatched, the failure is history', () => {
    const [f] = selectFailures(fold(upTo(19)))
    expect(f).toMatchObject({
      attempt: 1,
      superseded: true,
      action: 'none',
      latest: { attempt: 2, status: 'dispatched' },
    })
  })

  test('history follows the attempt that replaced it to its end', () => {
    const [f] = selectFailures(fold(RUN))
    expect(f!.latest).toEqual({ attempt: 2, status: 'done' })
  })

  test('a retry that fails again: the new failure is actionable, the old one history', () => {
    const fs = selectFailures(fold([...upTo(20), failedAgain(21, 2)]))
    expect(fs.map((f) => [f.attempt, f.superseded, f.action])).toEqual([
      [2, false, 'retry'],
      [1, true, 'none'],
    ])
  })

  test('actionable failures come before history', () => {
    const fs = selectFailures(fold([...upTo(20), failedAgain(21, 2)]))
    expect(fs[0]!.superseded).toBe(false)
  })
})

describe('what a card shows', () => {
  test("the instrument's detail, code and when it failed", () => {
    const [f] = selectFailures(fold(upTo(17)))
    expect(f).toMatchObject({
      code: failedWarm.error!.code,
      detail: failedWarm.error!.detail,
      failedAt: Date.parse(failedWarm.at),
    })
  })

  test('context is passed through as sent, including keys no code knows about', () => {
    const novel = {
      ...failedWarm,
      error: {
        ...failedWarm.error!,
        context: {
          ...failedWarm.error!.context,
          rotor_rpm: 4200,
          lid: { closed: false },
        },
      },
    }
    const [f] = selectFailures(fold([...upTo(16), novel]))
    expect(f!.context).toEqual(novel.error.context)
  })

  test('a failure with no context has an empty one, not a crash', () => {
    const { context: _, ...bare } = failedWarm.error!
    const [f] = selectFailures(
      fold([...upTo(16), { ...failedWarm, error: bare }]),
    )
    expect(f!.context).toEqual({})
  })
})

describe('between a retry request and the stream (O15)', () => {
  test('an accepted retry marks the failure "retry requested" until its dispatch', () => {
    const s = applyRetryRequested(fold(upTo(18)), 'warm_reagent_plate', 2)
    const [f] = selectFailures(s)
    expect(f).toMatchObject({
      superseded: false,
      action: 'retry-requested',
      nextAttempt: 2,
    })
  })

  test('the dispatch of that attempt ends the request', () => {
    const s = fold(
      upTo(19).slice(18),
      applyRetryRequested(fold(upTo(18)), 'warm_reagent_plate', 2),
    )
    const [f] = selectFailures(s)
    expect(f).toMatchObject({ superseded: true, action: 'none' })
  })

  test('a request for an attempt the stream has already shown changes nothing', () => {
    const before = fold(upTo(19))
    const after = applyRetryRequested(before, 'warm_reagent_plate', 2)
    expect(selectFailures(after)).toEqual(selectFailures(before))
  })

  test('a request survives events that arrive out of order around it', () => {
    let s = applyRetryRequested(fold(upTo(18)), 'warm_reagent_plate', 2)
    s = fold([RUN.find((e) => e.seq === 18)!], s) // a duplicate
    expect(selectFailures(s)[0]!.action).toBe('retry-requested')
  })

  test('a new run starts with no request', () => {
    expect(selectFailures(createRunState())).toEqual([])
  })
})
