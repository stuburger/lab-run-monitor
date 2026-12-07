// The failure surface (decisions.md O15, O16). One card per failure a person
// can act on, above the timeline; failures that were retried are history,
// one muted line each. Everything here comes from selectFailures; what the
// retry request is doing right now comes from RunPage.
import { useEffect, useState } from 'react'
import type { FailureView } from '../lib/runState'

/** What the retry button's request is doing, for one failed attempt. */
export type RetryUi =
  | { phase: 'sending' }
  | { phase: 'sent'; at: number }
  | { phase: 'refused'; message: string }
  | { phase: 'unsent' }

/** How long the screen waits for the dispatch before saying so (O15). */
export const DISPATCH_WAIT_MS = 10_000

export const failureKey = (f: { stepId: string; attempt: number }) =>
  `${f.stepId}#${f.attempt}`

export function Failures({
  failures,
  now,
  selected,
  retryUi,
  onRetry,
}: {
  failures: FailureView[]
  now: number
  selected: string | null
  retryUi: ReadonlyMap<string, RetryUi>
  onRetry: (f: FailureView) => void
}) {
  if (failures.length === 0) return null
  const open = failures.filter((f) => !f.superseded)
  const history = failures.filter((f) => f.superseded)
  return (
    <section
      data-testid="failures-panel"
      aria-label="Failures"
      className="space-y-2"
    >
      {open.map((f) => (
        <FailureCard
          key={failureKey(f)}
          f={f}
          now={now}
          selected={selected === failureKey(f)}
          ui={retryUi.get(failureKey(f))}
          onRetry={onRetry}
        />
      ))}
      {history.length > 0 && (
        <ul className="space-y-0.5 text-xs text-slate-500">
          {history.map((f) => (
            <li
              key={failureKey(f)}
              data-testid="failure-history"
              data-step={f.stepId}
              data-attempt={f.attempt}
              data-selected={selected === failureKey(f) ? 'true' : 'false'}
              className={
                selected === failureKey(f) ? 'rounded bg-amber-50 px-1' : 'px-1'
              }
            >
              <span className="font-mono">{f.stepId}</span> attempt {f.attempt}{' '}
              failed: <span className="font-mono">{f.code}</span> · retried,
              attempt {f.latest.attempt} {STATUS_WORD[f.latest.status]}
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

const STATUS_WORD: Record<FailureView['latest']['status'], string> = {
  dispatched: 'waiting to start',
  running: 'running',
  done: 'done',
  failed: 'failed',
}

function FailureCard({
  f,
  now,
  selected,
  ui,
  onRetry,
}: {
  f: FailureView
  now: number
  selected: boolean
  ui: RetryUi | undefined
  onRetry: (f: FailureView) => void
}) {
  const [copied, setCopied] = useState(false)
  const k = failureKey(f)
  // A red bar was clicked: bring its card into view.
  useEffect(() => {
    if (selected)
      document
        .querySelector(
          `[data-testid="failure-card"][data-key="${CSS.escape(k)}"]`,
        )
        ?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
  }, [selected, k])

  const sending = ui?.phase === 'sending'
  const waiting = f.action === 'retry-requested'
  const slow = waiting && ui?.phase === 'sent' && now - ui.at > DISPATCH_WAIT_MS

  const copyReport = async () => {
    const report = {
      step: f.stepId,
      attempt: f.attempt,
      instrument: f.deviceId,
      failed_at:
        f.failedAt === null ? null : new Date(f.failedAt).toISOString(),
      code: f.code,
      detail: f.detail,
      context: f.context,
    }
    try {
      await navigator.clipboard.writeText(JSON.stringify(report, null, 2))
      setCopied(true)
    } catch {
      setCopied(false)
    }
  }

  return (
    <article
      data-testid="failure-card"
      data-key={k}
      data-step={f.stepId}
      data-attempt={f.attempt}
      data-action={f.action}
      data-selected={selected ? 'true' : 'false'}
      className={`rounded border bg-white p-3 text-sm ${selected ? 'border-rose-500 ring-2 ring-rose-200' : 'border-rose-300'}`}
    >
      <header className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <span className="font-semibold text-rose-800">
          {f.stepId}
          {f.attempt > 1 ? ` #${f.attempt}` : ''} failed
        </span>
        <span className="text-slate-600">{f.deviceId}</span>
        {f.failedAt !== null && (
          <span className="text-slate-500">
            at {new Date(f.failedAt).toLocaleTimeString()} (
            {ago(now - f.failedAt)})
          </span>
        )}
        <code
          data-testid="failure-code"
          className="ml-auto rounded bg-rose-50 px-1.5 text-xs text-rose-900"
        >
          {f.code}
        </code>
      </header>

      <p data-testid="failure-detail" className="mt-1 text-base text-slate-900">
        {f.detail}
      </p>

      {f.holdingUp.length > 0 && (
        <p data-testid="holding-up" className="mt-1 text-slate-700">
          Holding up:{' '}
          {f.holdingUp.map((id, i) => (
            <span key={id}>
              {i > 0 && ', '}
              <span className="font-mono">{id}</span>
            </span>
          ))}
        </p>
      )}

      {Object.keys(f.context).length > 0 && (
        <table className="mt-2 text-xs">
          <tbody>
            {Object.entries(f.context).map(([key, value]) => (
              <tr key={key} data-testid="context-row" data-key={key}>
                <th
                  scope="row"
                  className="pr-4 text-left font-mono font-normal text-slate-500"
                >
                  {key}
                </th>
                <td className="font-mono text-slate-800">
                  {typeof value === 'object' && value !== null
                    ? JSON.stringify(value)
                    : String(value)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      <footer className="mt-3 flex flex-wrap items-center gap-3">
        {f.retryable ? (
          <>
            <button
              data-testid="retry-button"
              disabled={sending || waiting}
              onClick={() => onRetry(f)}
              className="rounded bg-slate-900 px-3 py-1.5 text-sm text-white disabled:opacity-50"
            >
              {sending ? 'Requesting…' : `Retry ${f.stepId}`}
            </button>
            <span
              data-testid="retry-status"
              role="status"
              className="text-slate-600"
            >
              {waiting &&
                !slow &&
                `Retry requested: waiting for attempt ${f.nextAttempt} to start.`}
              {slow &&
                `The server accepted the retry; this screen has not seen attempt ${f.nextAttempt} start.`}
              {!waiting && ui?.phase === 'refused' && ui.message}
              {!waiting &&
                ui?.phase === 'unsent' &&
                'Retry not sent: the simulator could not be reached. Try again.'}
            </span>
          </>
        ) : (
          <>
            <span className="text-slate-700">
              Retrying will fail the same way. This needs someone at{' '}
              {f.deviceId}.
            </span>
            <button
              data-testid="copy-report"
              onClick={() => void copyReport()}
              className="rounded border border-slate-300 px-3 py-1.5 text-sm text-slate-800"
            >
              {copied ? 'Copied' : 'Copy fault report'}
            </button>
          </>
        )}
      </footer>
    </article>
  )
}

function ago(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  return s < 60 ? `${s}s ago` : `${Math.floor(s / 60)} min ago`
}
