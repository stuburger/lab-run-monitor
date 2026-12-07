// api.ts: what a caller is told when the simulator answers with an error.
import { afterEach, describe, expect, test, vi } from 'vitest'
import { createRun, fetchSnapshot } from '../src/lib/api'

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('fetchSnapshot', () => {
  // Code review #4: an error response is not a snapshot; RunPage's retry loop needs a throw.
  test('fetchSnapshot rejects on a non-OK response', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify({ error: 'no such run' }), {
            status: 404,
          }),
      ),
    )
    await expect(fetchSnapshot('r-9')).rejects.toThrow()
  })
})

// Choosing a run's failure (decisions.md P7).
describe('createRun', () => {
  const created = () =>
    vi.fn(async (_url: string, _init?: RequestInit) =>
      new Response(JSON.stringify({ id: 'r-1' }), { status: 201 }),
    )

  test('with no scenario, sends no body: the simulator uses FAIL_STEP', async () => {
    const f = created()
    vi.stubGlobal('fetch', f)
    expect(await createRun()).toBe('r-1')
    expect(f.mock.calls[0]![1]?.body).toBeUndefined()
  })

  test('with a failing step, sends it as fail_step', async () => {
    const f = created()
    vi.stubGlobal('fetch', f)
    await createRun('read_plate')
    expect(JSON.parse(String(f.mock.calls[0]![1]?.body))).toEqual({
      fail_step: 'read_plate',
    })
  })

  test('a clean run sends an empty fail_step, overriding FAIL_STEP', async () => {
    const f = created()
    vi.stubGlobal('fetch', f)
    await createRun('')
    expect(JSON.parse(String(f.mock.calls[0]![1]?.body))).toEqual({
      fail_step: '',
    })
  })
})
