// The workflow drawn above the timeline (decisions.md O19), and what a failure
// is holding up (O16). Both come from the snapshot's `depends_on`: the run's
// own definition, not a copy of the default workflow.
import { describe, expect, test } from 'vitest'
import { z } from 'zod'
import fixture from './fixtures/run-with-retry.json'
import { LabEventSchema } from '../src/lib/schema'
import {
  applyMessage,
  applySnapshot,
  createRunState,
  selectFailures,
  selectWorkflow,
  workflowFromDefinition,
} from '../src/lib/runState'
import type { LabEvent, RunState } from '../src/lib/runState'

const RUN: LabEvent[] = z.array(LabEventSchema).parse(fixture)
const upTo = (seq: number) => RUN.filter((e) => e.seq <= seq)
const fold = (events: unknown[], from: RunState) =>
  events.reduce<RunState>((s, e) => applyMessage(s, e), from)

const STEPS: [string, string, string[] | null][] = [
  ['fill_sample_plate', 'liquid-handler-1', null],
  ['incubate_samples', 'incubator-1', ['fill_sample_plate']],
  ['fill_reagent_plate', 'liquid-handler-1', ['fill_sample_plate']],
  ['fill_buffer_plate', 'liquid-handler-1', ['fill_sample_plate']],
  ['warm_reagent_plate', 'incubator-1', ['fill_reagent_plate']],
  [
    'combine',
    'liquid-handler-1',
    ['incubate_samples', 'warm_reagent_plate', 'fill_buffer_plate'],
  ],
  ['read_plate', 'plate-reader-1', ['combine']],
]
function snapshot(steps = STEPS) {
  return {
    seq: 0,
    run: {
      id: 'r-1',
      status: 'created',
      steps: steps.map(([id, device_id, depends_on]) => ({
        id,
        device_id,
        depends_on,
        status: 'pending',
        attempt: 0,
        started_at: null,
        ended_at: null,
        error: null,
      })),
    },
  }
}
const created = () => applySnapshot(createRunState(), snapshot())
const node = (s: RunState, id: string) =>
  selectWorkflow(s).nodes.find((n) => n.stepId === id)!

describe('the workflow', () => {
  test('nothing to draw before the snapshot', () => {
    expect(selectWorkflow(createRunState()).nodes).toEqual([])
  })

  test('each step sits one column after the latest step it depends on', () => {
    const cols = Object.fromEntries(
      selectWorkflow(created()).nodes.map((n) => [n.stepId, n.column]),
    )
    expect(cols).toEqual({
      fill_sample_plate: 0,
      incubate_samples: 1,
      fill_reagent_plate: 1,
      fill_buffer_plate: 1,
      warm_reagent_plate: 2,
      combine: 3,
      read_plate: 4,
    })
  })

  test('steps in one column keep the order the run lists them in', () => {
    const col1 = selectWorkflow(created())
      .nodes.filter((n) => n.column === 1)
      .map((n) => [n.stepId, n.row])
    expect(col1).toEqual([
      ['incubate_samples', 0],
      ['fill_reagent_plate', 1],
      ['fill_buffer_plate', 2],
    ])
  })

  test('one edge per dependency', () => {
    const { edges } = selectWorkflow(created())
    expect(edges).toHaveLength(8)
    expect(edges).toContainEqual({ from: 'warm_reagent_plate', to: 'combine' })
  })

  test('a dependency on a step the run does not have draws no edge, and no crash', () => {
    const odd: typeof STEPS = STEPS.map(([id, d, deps]) =>
      id === 'read_plate' ? [id, d, ['combine', 'ghost']] : [id, d, deps],
    )
    const wf = selectWorkflow(applySnapshot(createRunState(), snapshot(odd)))
    expect(wf.edges.some((e) => e.from === 'ghost')).toBe(false)
    expect(wf.nodes).toHaveLength(7)
  })

  test('a step with no attempt yet is pending; then its latest attempt says', () => {
    expect(node(created(), 'combine')).toMatchObject({
      status: 'pending',
      attempt: 0,
    })
    const s = fold(upTo(17), created())
    expect(node(s, 'warm_reagent_plate')).toMatchObject({
      status: 'failed',
      attempt: 1,
    })
    expect(node(s, 'fill_sample_plate')).toMatchObject({ status: 'done' })
  })

  test('a step refused because its device is busy is still pending', () => {
    const s = fold(upTo(6), created()) // seq 6: fill_buffer_plate refused
    expect(node(s, 'fill_buffer_plate')).toMatchObject({
      status: 'pending',
      attempt: 0,
    })
    expect(node(s, 'fill_reagent_plate')).toMatchObject({
      status: 'dispatched',
    })
  })

  test('a retry moves the step on to its new attempt', () => {
    const s = fold(RUN, created())
    expect(node(s, 'warm_reagent_plate')).toMatchObject({
      status: 'done',
      attempt: 2,
    })
  })
})

describe('what a failure is holding up', () => {
  test('every step downstream that has not finished, in run order', () => {
    const [f] = selectFailures(fold(upTo(18), created()))
    expect(f!.holdingUp).toEqual(['combine', 'read_plate'])
  })

  test('without a snapshot there is no definition, so nothing is claimed', () => {
    const [f] = selectFailures(fold(upTo(18), createRunState()))
    expect(f!.holdingUp).toEqual([])
  })

  test('history holds nothing up', () => {
    const [f] = selectFailures(fold(RUN, created()))
    expect(f!.holdingUp).toEqual([])
  })
})

describe('the workflow before a run', () => {
  test('laid out from the definition alone, every step pending', () => {
    const wf = workflowFromDefinition(
      STEPS.map(([id, deviceId, deps]) => ({
        id,
        deviceId,
        dependsOn: deps ?? [],
      })),
    )
    expect(wf.nodes.map((n) => [n.stepId, n.column, n.status])).toEqual([
      ['fill_sample_plate', 0, 'pending'],
      ['incubate_samples', 1, 'pending'],
      ['fill_reagent_plate', 1, 'pending'],
      ['fill_buffer_plate', 1, 'pending'],
      ['warm_reagent_plate', 2, 'pending'],
      ['combine', 3, 'pending'],
      ['read_plate', 4, 'pending'],
    ])
    expect(wf.edges).toEqual(selectWorkflow(created()).edges)
  })
})
