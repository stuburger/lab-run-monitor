// Runtime validation of everything that crosses the wire. The interfaces in
// types.ts stay the contract; each schema is annotated with the interface it
// checks, so tsc fails if the two drift apart.
//
// Unknown fields are stripped, not rejected: a newer server may add fields
// this client has never seen, and that must not make a frame unreadable.
import { z } from 'zod'
import type {
  EventType,
  GapFrame,
  LabEvent,
  Snapshot,
  StepError,
  StepSnapshot,
} from './types'

const EVENT_TYPES = [
  'step.dispatched',
  'step.refused',
  'step.started',
  'step.finished',
  'step.failed',
  'run.blocked',
  'run.completed',
] as const satisfies readonly EventType[]

export const StepErrorSchema: z.ZodType<StepError> = z.object({
  code: z.string(),
  instrument: z.string(),
  detail: z.string(),
  retryable: z.boolean(),
  /** Open on purpose: keys differ by instrument and fault. */
  context: z.record(z.string(), z.unknown()).optional(),
})

/** One event off the stream. `seq` starts at 1. */
export const LabEventSchema: z.ZodType<LabEvent> = z.object({
  seq: z.number().int().positive(),
  run_id: z.string(),
  type: z.enum(EVENT_TYPES),
  step_id: z.string().optional(),
  attempt: z.number().int().positive().optional(),
  device_id: z.string().optional(),
  at: z.string(),
  error: StepErrorSchema.optional(),
})

/** Sent before the backlog when a resume position can no longer be served. */
export const GapFrameSchema: z.ZodType<GapFrame> = z.object({
  type: z.literal('gap'),
  from: z.number().int().nonnegative(),
  earliest: z.number().int().positive(),
})

export const StepSnapshotSchema: z.ZodType<StepSnapshot> = z.object({
  id: z.string(),
  device_id: z.string(),
  depends_on: z.array(z.string()).nullable(),
  status: z.string(),
  attempt: z.number().int().nonnegative(),
  started_at: z.string().nullable(),
  ended_at: z.string().nullable(),
  error: StepErrorSchema.nullable(),
})

/** GET /runs/{id}. */
export const SnapshotSchema: z.ZodType<Snapshot> = z.object({
  seq: z.number().int().nonnegative(),
  run: z.object({
    id: z.string(),
    status: z.string(),
    steps: z.array(StepSnapshotSchema),
  }),
})

/** POST /runs. */
export const CreatedRunSchema = z.object({ id: z.string() })

/**
 * GET /workflows. Provided endpoint: it serialises the Go struct as is, so the
 * field names are Go's. `Duration` (nanoseconds) is not used.
 */
export const WorkflowDefinitionSchema = z.object({
  steps: z.array(
    z.object({
      ID: z.string(),
      DeviceID: z.string(),
      DependsOn: z.array(z.string()).nullable(),
    }),
  ),
})

/** GET /runs. */
export const RunListSchema = z.object({
  runs: z.array(z.object({ id: z.string(), status: z.string() })),
})

/** 202 from POST /runs/{id}/steps/{step}/retry (decisions.md O12). */
export const RetryAcceptedSchema = z.object({
  run_id: z.string(),
  step_id: z.string(),
  next_attempt: z.number().int(),
  status: z.string(),
})

/** Every refusal from the retry endpoint: a code for code, a sentence for people. */
export const RetryRefusedSchema = z.object({
  error: z.string(),
  message: z.string(),
})
