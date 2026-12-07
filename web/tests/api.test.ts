// api.ts: what a caller is told when the simulator answers with an error.
import { afterEach, describe, expect, test, vi } from 'vitest'
import { fetchSnapshot } from '../src/lib/api'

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
