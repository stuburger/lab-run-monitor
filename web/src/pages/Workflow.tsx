// The run's workflow, drawn above the timeline (decisions.md O19): the
// definition of what is running. Columns left to right by dependency, edges
// from each step to the steps that wait on it, each step coloured by its
// latest attempt. Hovering a step lights up its bars; hovering a bar lights up
// its step.
import type { Workflow as WorkflowShape, WorkflowNode } from '../lib/runState'
import { lightsStep } from '../lib/highlight'
import { barTone } from './Timeline'

const W = 172
const H = 46
const COL_GAP = 40
const ROW_GAP = 10

const STATUS_WORD: Record<WorkflowNode['status'], string> = {
  pending: 'pending',
  dispatched: 'dispatched',
  running: 'running',
  done: 'done',
  failed: 'failed',
}

export function Workflow({
  workflow,
  highlight,
  onHover,
}: {
  workflow: WorkflowShape
  highlight: string | null
  onHover: (key: string | null) => void
}) {
  const { nodes, edges } = workflow
  if (nodes.length === 0) return null
  const columns = Math.max(...nodes.map((n) => n.column)) + 1
  const rows = Math.max(...nodes.map((n) => n.row)) + 1
  const width = columns * W + (columns - 1) * COL_GAP
  const height = rows * H + (rows - 1) * ROW_GAP
  const at = new Map(
    nodes.map((n) => [
      n.stepId,
      { x: n.column * (W + COL_GAP), y: n.row * (H + ROW_GAP) },
    ]),
  )

  return (
    <section
      data-testid="workflow"
      aria-label="Workflow"
      className="overflow-x-auto"
    >
      <div className="relative" style={{ width, height }}>
        <svg
          className="absolute inset-0"
          width={width}
          height={height}
          aria-hidden="true"
        >
          {edges.map(({ from, to }) => {
            const a = at.get(from)!
            const b = at.get(to)!
            const x1 = a.x + W
            const y1 = a.y + H / 2
            const x2 = b.x
            const y2 = b.y + H / 2
            const mid = (x1 + x2) / 2
            const lit = lightsStep(highlight, from) || lightsStep(highlight, to)
            return (
              <path
                key={`${from}>${to}`}
                d={`M${x1},${y1} C${mid},${y1} ${mid},${y2} ${x2},${y2}`}
                fill="none"
                stroke={lit ? '#f59e0b' : '#cbd5e1'}
                strokeWidth={lit ? 2 : 1.5}
              />
            )
          })}
        </svg>
        {nodes.map((n) => {
          const p = at.get(n.stepId)!
          const lit = lightsStep(highlight, n.stepId)
          return (
            <div
              key={n.stepId}
              data-testid="workflow-step"
              data-step={n.stepId}
              data-status={n.status}
              data-highlighted={lit ? 'true' : 'false'}
              onMouseEnter={() => onHover(n.stepId)}
              onMouseLeave={() => onHover(null)}
              title={`${n.stepId} on ${n.deviceId}: ${STATUS_WORD[n.status]}${n.attempt > 1 ? `, attempt ${n.attempt}` : ''}`}
              className={`absolute flex cursor-default items-center gap-2 rounded border bg-white px-2 text-xs ${n.status === 'failed' ? 'border-rose-400' : 'border-slate-300'} ${lit ? 'ring-2 ring-amber-500' : ''}`}
              style={{ left: p.x, top: p.y, width: W, height: H }}
            >
              <span
                className={`h-3 w-3 shrink-0 rounded-sm ${n.status === 'pending' ? 'border border-dashed border-slate-400 bg-white' : barTone(n.status)}`}
              />
              <span className="min-w-0">
                <span className="block truncate font-mono text-slate-900">
                  {n.stepId}
                  {n.attempt > 1 ? ` #${n.attempt}` : ''}
                </span>
                <span className="block truncate text-slate-500">
                  {n.deviceId}
                  <span className="sr-only"> · {STATUS_WORD[n.status]}</span>
                </span>
              </span>
            </div>
          )
        })}
      </div>
    </section>
  )
}
