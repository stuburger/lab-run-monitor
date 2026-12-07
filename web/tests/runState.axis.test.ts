// Where the timeline's axis ends (decisions.md O18). It follows `now` only
// while some attempt is open (no end yet); otherwise it stops at the latest
// end the screen knows, so finished bars do not shrink while nothing happens.
import { describe, expect, test } from 'vitest'
import { z } from 'zod'
import fixture from './fixtures/run-with-retry.json'
import { LabEventSchema } from '../src/lib/schema'
import {
  applyMessage,
  applyTransport,
  createRunState,
  selectAxisEnd,
} from '../src/lib/runState'
import type { LabEvent, RunState } from '../src/lib/runState'

const RUN: LabEvent[] = z.array(LabEventSchema).parse(fixture)
const upTo = (seq: number) => RUN.filter((e) => e.seq <= seq)
const fold = (events: unknown[], from: RunState = createRunState()) =>
  events.reduce<RunState>((s, e) => applyMessage(s, e), from)
const at = (seq: number) => Date.parse(RUN.find((e) => e.seq === seq)!.at)

describe('where the axis ends', () => {
  test('a run with nothing on it follows now', () => {
    expect(selectAxisEnd(createRunState())).toBeNull()
  })

  test('while an attempt is running it follows now', () => {
    expect(selectAxisEnd(fold(upTo(16)))).toBeNull()
  })

  test('a blocked run stops at the failure', () => {
    expect(selectAxisEnd(fold(upTo(18)))).toBe(at(17))
  })

  test('the retry starts it moving again', () => {
    expect(selectAxisEnd(fold(upTo(20)))).toBeNull()
  })

  test('a completed run stops at its last end', () => {
    expect(selectAxisEnd(fold(RUN))).toBe(at(27))
  })

  test('a waiting (dispatched or refused) attempt keeps it moving', () => {
    // seq 4-6: dispatched and refused, nothing started yet on those
    expect(selectAxisEnd(fold(upTo(6)))).toBeNull()
  })

  test('an attempt still open while the socket is closed keeps it moving (O11)', () => {
    const s = applyTransport(fold(upTo(8)), 'closed')
    expect(selectAxisEnd(s)).toBeNull()
  })

  test('order of arrival does not matter', () => {
    expect(selectAxisEnd(fold([...RUN].reverse()))).toBe(at(27))
  })
})
