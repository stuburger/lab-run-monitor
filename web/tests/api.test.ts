// api.ts: what a caller is told when the simulator answers with an error.
import { afterEach, describe, expect, test, vi } from 'vitest'
import {
  createRun,
  fetchSnapshot,
  fetchWorkflow,
  listRuns,
  retryStep,
} from '../src/lib/api'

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
    vi.fn(
      async (_url: string, _init?: RequestInit) =>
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

// What the screen is told about a retry (decisions.md O12, O15).
describe('retryStep', () => {
  const answer = (status: number, body: unknown) =>
    vi.fn(async () => new Response(JSON.stringify(body), { status }))

  test('202 is accepted, with the attempt the stream will dispatch', async () => {
    vi.stubGlobal(
      'fetch',
      answer(202, {
        run_id: 'r-1',
        step_id: 'warm_reagent_plate',
        next_attempt: 2,
        status: 'pending',
      }),
    )
    expect(await retryStep('r-1', 'warm_reagent_plate', 1)).toEqual({
      ok: true,
      nextAttempt: 2,
    })
  })

  test("a refusal carries the endpoint's code and message", async () => {
    vi.stubGlobal(
      'fetch',
      answer(409, {
        error: 'stale_attempt',
        message: 'Attempt 2 already exists.',
        step: {},
      }),
    )
    expect(await retryStep('r-1', 'warm_reagent_plate', 1)).toEqual({
      ok: false,
      error: 'stale_attempt',
      message: 'Attempt 2 already exists.',
    })
  })

  test('a body that is neither is reported as a refusal, not cast', async () => {
    vi.stubGlobal('fetch', answer(500, 'oops'))
    expect(await retryStep('r-1', 'warm_reagent_plate', 1)).toMatchObject({
      ok: false,
      error: 'unexpected_response',
    })
  })

  test('a request that never reaches the server throws', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('Failed to fetch')
      }),
    )
    await expect(retryStep('r-1', 'warm_reagent_plate', 1)).rejects.toThrow()
  })
})

// The workflow before a run exists (decisions.md O21). GET /workflows is the
// provided endpoint and sends Go's field names.
describe('fetchWorkflow', () => {
  test('maps the definition to step ids, devices and dependencies', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              devices: ['liquid-handler-1'],
              steps: [
                {
                  ID: 'a',
                  DeviceID: 'liquid-handler-1',
                  Duration: 2e9,
                  DependsOn: null,
                },
                {
                  ID: 'b',
                  DeviceID: 'liquid-handler-1',
                  Duration: 2e9,
                  DependsOn: ['a'],
                },
              ],
            }),
          ),
      ),
    )
    expect(await fetchWorkflow()).toEqual([
      { id: 'a', deviceId: 'liquid-handler-1', dependsOn: [] },
      { id: 'b', deviceId: 'liquid-handler-1', dependsOn: ['a'] },
    ])
  })

  test('a body that is not a workflow throws', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ steps: 'no' }))),
    )
    await expect(fetchWorkflow()).rejects.toThrow()
  })
})

// The runs rail (decisions.md O22).
describe('listRuns', () => {
  test('newest first', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              runs: [
                { id: 'r-2', status: 'completed' },
                { id: 'r-10', status: 'running' },
                { id: 'r-9', status: 'blocked' },
              ],
            }),
          ),
      ),
    )
    expect((await listRuns()).map((r) => r.id)).toEqual(['r-10', 'r-9', 'r-2'])
  })
})
