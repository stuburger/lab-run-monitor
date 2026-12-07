// The debug view's event log (decisions.md O17): every event in RunState, in
// seq order, as it reached the browser. Hovering a line highlights the bar of
// its attempt, and hovering a bar highlights its lines. Gap frames carry no
// seq, so they are listed above the log.
import { lightsAttempt } from '../lib/highlight'
import type { RunState } from '../lib/runState'
import {
  selectConnection,
  selectEvents,
  selectResumeFrom,
} from '../lib/runState'
import type { LabEvent } from '../lib/types'

/** The attempt an event belongs to, as `step#attempt`; null for run events. */
export function attemptKey(e: LabEvent): string | null {
  return e.step_id && e.attempt ? `${e.step_id}#${e.attempt}` : null
}

export function EventLog({
  state,
  t0,
  highlight,
  onHover,
}: {
  state: RunState
  /** Epoch ms of the first start, so times read like the timeline's axis. */
  t0: number | null
  highlight: string | null
  onHover: (key: string | null) => void
}) {
  const events = selectEvents(state)
  const conn = selectConnection(state)
  const time = (at: string) =>
    t0 === null
      ? at.slice(11, 23)
      : `${((Date.parse(at) - t0) / 1000).toFixed(3)}s`

  return (
    <section
      data-testid="event-log"
      className="rounded border border-slate-200 bg-white p-3 text-xs"
    >
      <h2 className="mb-2 font-semibold text-slate-700">
        Debug: events in run state
      </h2>
      <dl className="mb-2 flex flex-wrap gap-x-5 gap-y-1 text-slate-600">
        <div>
          <dt className="inline">connection </dt>
          <dd className="inline font-mono">{conn.status}</dd>
        </div>
        <div>
          <dt className="inline">transport </dt>
          <dd className="inline font-mono">{state.transport}</dd>
        </div>
        <div>
          <dt className="inline">resume from </dt>
          <dd className="inline font-mono">{selectResumeFrom(state)}</dd>
        </div>
        <div>
          <dt className="inline">highest seq seen </dt>
          <dd className="inline font-mono">{state.maxSeen}</dd>
        </div>
        <div>
          <dt className="inline">events held </dt>
          <dd className="inline font-mono">{events.length}</dd>
        </div>
      </dl>
      {state.gaps.map((g, i) => (
        <div
          key={i}
          data-testid="gap-line"
          className="mb-1 rounded bg-rose-50 px-2 py-0.5 font-mono text-rose-900"
        >
          gap frame: asked from {g.from}, earliest held {g.earliest}
        </div>
      ))}
      <ol
        className="max-h-72 overflow-auto font-mono leading-5"
        onMouseLeave={() => onHover(null)}
      >
        {events.map((e) => {
          const k = attemptKey(e)
          const lit =
            k !== null &&
            lightsAttempt(highlight, e.step_id ?? '', e.attempt ?? 0)
          return (
            <li
              key={e.seq}
              data-testid="event-line"
              data-seq={e.seq}
              data-k={k ?? ''}
              data-highlighted={lit ? 'true' : 'false'}
              onMouseEnter={() => onHover(k)}
              className={`grid grid-cols-[3rem_6rem_9rem_12rem_1fr] gap-2 rounded px-1 ${lit ? 'bg-amber-100' : ''} ${e.type === 'step.failed' ? 'text-rose-700' : e.type.startsWith('run.') ? 'text-slate-500' : ''}`}
            >
              <span className="text-right text-slate-400">{e.seq}</span>
              <span>{time(e.at)}</span>
              <span>{e.type}</span>
              <span>{k ?? ''}</span>
              <span className="truncate">
                {e.device_id ?? ''}
                {e.error ? `  ${e.error.code}` : ''}
              </span>
            </li>
          )
        })}
      </ol>
    </section>
  )
}
