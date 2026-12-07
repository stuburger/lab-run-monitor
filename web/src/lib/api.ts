// Plain fetch against the simulator. Every response is checked: a non-OK
// status throws, and a body is validated against its schema rather than cast,
// so a caller never mistakes an error body for data (code review #4).
import type { z } from 'zod'
import {
  CreatedRunSchema,
  RetryAcceptedSchema,
  RetryRefusedSchema,
  RunListSchema,
  WorkflowDefinitionSchema,
  SnapshotSchema,
} from './schema'
import type { Snapshot } from './types'
import type { StepDefinition } from './runState'

const BASE = import.meta.env.VITE_SIM_URL ?? 'http://localhost:5002'

/** A non-OK response. `status` lets a caller tell "no such run" from a blip. */
export class HttpError extends Error {
  constructor(
    readonly url: string,
    readonly status: number,
  ) {
    super(`${url}: HTTP ${status}`)
  }
}

/** Throw on a non-OK status; otherwise parse the body with `schema`. */
async function read<T>(r: Response, schema: z.ZodType<T>): Promise<T> {
  if (!r.ok) throw new HttpError(r.url, r.status)
  return schema.parse(await r.json())
}

/**
 * Create a run. `failStep` chooses which step fails once, on attempt 1, for
 * this run only; '' is a clean run. Left out, the simulator's FAIL_STEP
 * applies (decisions.md P7).
 */
export async function createRun(failStep?: string): Promise<string> {
  const r = await fetch(`${BASE}/runs`, {
    method: 'POST',
    ...(failStep === undefined
      ? {}
      : {
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ fail_step: failStep }),
        }),
  })
  return (await read(r, CreatedRunSchema)).id
}

export async function startRun(id: string): Promise<void> {
  await fetch(`${BASE}/runs/${id}/start`, { method: 'POST' })
}

/** Every run the simulator holds, newest first (decisions.md O22). */
export async function listRuns(): Promise<{ id: string; status: string }[]> {
  const r = await fetch(`${BASE}/runs`)
  const runNumber = (id: string) => Number(/(\d+)$/.exec(id)?.[1] ?? 0)
  return (await read(r, RunListSchema)).runs.sort(
    (a, b) => runNumber(b.id) - runNumber(a.id),
  )
}

/** The workflow a new run will follow, for the screen before any run (O21). */
export async function fetchWorkflow(): Promise<StepDefinition[]> {
  const r = await fetch(`${BASE}/workflows`)
  return (await read(r, WorkflowDefinitionSchema)).steps.map((st) => ({
    id: st.ID,
    deviceId: st.DeviceID,
    dependsOn: st.DependsOn ?? [],
  }))
}

export async function fetchSnapshot(id: string): Promise<Snapshot> {
  const r = await fetch(`${BASE}/runs/${id}`)
  return read(r, SnapshotSchema)
}

/** What the endpoint said about a retry (decisions.md O12, O15). */
export type RetryResult =
  | { ok: true; nextAttempt: number }
  | { ok: false; error: string; message: string }

/**
 * Ask for a failed step to run again. `attempt` is the attempt that failed:
 * sending it makes the request safe to repeat (a second identical call gets
 * the same 202). 202 means accepted, not done -- the stream confirms it.
 * Throws only when the request never reached the server.
 */
export async function retryStep(
  runId: string,
  stepId: string,
  attempt: number,
): Promise<RetryResult> {
  const r = await fetch(`${BASE}/runs/${runId}/steps/${stepId}/retry`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ attempt }),
  })
  const body: unknown = await r.json().catch(() => null)
  const accepted = RetryAcceptedSchema.safeParse(body)
  if (r.status === 202 && accepted.success)
    return { ok: true, nextAttempt: accepted.data.next_attempt }
  const refused = RetryRefusedSchema.safeParse(body)
  if (refused.success)
    return {
      ok: false,
      error: refused.data.error,
      message: refused.data.message,
    }
  return {
    ok: false,
    error: 'unexpected_response',
    message: `The simulator answered HTTP ${r.status} with a body this screen does not understand.`,
  }
}

export function wsURL(runId: string, resumeFrom: number): string {
  const base = BASE.replace(/^http/, 'ws')
  return `${base}/ws?run_id=${encodeURIComponent(runId)}&resume_from=${resumeFrom}`
}
