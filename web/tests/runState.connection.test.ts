// What the screen may claim about its own completeness: the connection
// states beyond the provided gate-4 tests. See decisions.md O5, O6, O14.
import { describe, expect, test } from 'vitest'
import fixture from './fixtures/run-with-retry.json'
import {
  HOLE_AFTER,
  applyMessage,
  applyTransport,
  createRunState,
  selectConnection,
  selectResumeFrom,
} from '../src/lib/runState'
import type { LabEvent, RunState } from '../src/lib/runState'

const CLEAN = fixture as unknown as LabEvent[]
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
})

describe('frames this client does not recognise', () => {
  test('are ignored, not applied and not fatal', () => {
    const s = fold(CLEAN.slice(0, 5), open())
    for (const junk of [
      null,
      42,
      'x',
      {},
      { type: 'run.resumed', seq: 6, at: '' },
      { type: 'step.started' },
    ]) {
      expect(applyMessage(s, junk)).toBe(s)
    }
  })
})
