// Provided. One lane per device, one bar per attempt. It renders exactly what
// selectTracks returns and knows nothing else.
//
// A bar with no end is still running: it is drawn to the current time and
// marked, rather than given an end the instrument has not reported.
//
// Changed (decisions.md O11): while the screen is not being updated, a running
// bar keeps growing, but the part after `knownUntil` is washed out. The
// instrument may have finished in that time; the screen cannot know.
import { ticks, timeScale } from '../lib/scale'
import { lightsAttempt } from '../lib/highlight'
import type { Track } from '../lib/runState'
import { DEVICES } from '../lib/types'

const LANE_H = 44
const LABEL_W = 160
const WIDTH = 900

export function Timeline({
  tracks,
  now,
  t0,
  knownUntil = null,
  axisEnd = null,
  highlight = null,
  onHover,
  onSelect,
}: {
  tracks: Track[]
  now: number
  t0: number | null
  /** Epoch ms the screen stopped being updated; null while it is. */
  knownUntil?: number | null
  /** Epoch ms where the axis stops; null to follow `now` (decisions.md O18). */
  axisEnd?: number | null
  /** `step#attempt`, or a step id for all its attempts (O17, O19). */
  highlight?: string | null
  /** Called with the hovered bar's `step#attempt`, or null on leave. */
  onHover?: (key: string | null) => void
  /** Called with a clicked bar's `step#attempt` (O16: select its failure). */
  onSelect?: (key: string) => void
}) {
  const origin = t0 ?? now
  // O18: nothing open, nothing moving: the axis stops at the last end.
  const right = axisEnd ?? now
  const x = timeScale(origin, right, WIDTH)
  const byDevice = new Map(tracks.map((t) => [t.deviceId, t]))

  return (
    <div data-testid="timeline" className="overflow-x-auto">
      <div style={{ width: WIDTH + LABEL_W }}>
        <div className="flex border-b border-slate-300">
          <div className="shrink-0" style={{ width: LABEL_W }} />
          <div className="relative h-5" style={{ width: WIDTH }}>
            {/* No step has started: no time has passed on this run, so no
                axis. Without this, origin and right are both `now` and
                the ticks of a moving 1 s window flicker 0s/1s (O18). */}
            {t0 !== null &&
              ticks(origin, right).map((t) => (
                <span
                  key={t}
                  data-testid="tick"
                  className="absolute top-0 -translate-x-1/2 text-[10px] text-slate-400 tabular-nums"
                  style={{ left: x(t) }}
                >
                  {Math.round((t - origin) / 1000)}s
                </span>
              ))}
          </div>
        </div>
        {DEVICES.map((device) => {
          const track = byDevice.get(device)
          return (
            <div
              key={device}
              data-testid="lane"
              data-device={device}
              className="flex items-center border-b border-slate-200"
            >
              <div
                className="shrink-0 pr-2 text-xs text-slate-600"
                style={{ width: LABEL_W }}
              >
                {device}
              </div>
              <div
                className="relative overflow-hidden"
                style={{ width: WIDTH, height: LANE_H }}
              >
                {(track?.attempts ?? []).map((a) => {
                  const start = a.startedAt ?? a.endedAt
                  if (start === null) return null
                  // A lost end (F9 #1): drawn to the latest it can have
                  // ended, the next attempt's start, never to now.
                  const end =
                    a.endedAt ?? (a.endLost ? (a.endBy ?? start) : now)
                  const left = x(start)
                  const width = Math.max(Math.min(x(end), WIDTH) - left, 3)
                  return (
                    <div
                      key={`${a.stepId}#${a.attempt}`}
                      data-testid="bar"
                      data-step={a.stepId}
                      data-attempt={a.attempt}
                      data-device={a.deviceId}
                      data-status={a.status}
                      data-refused={a.refused ? 'true' : 'false'}
                      data-start={String(start)}
                      data-end={a.endedAt === null ? '' : String(a.endedAt)}
                      data-highlighted={
                        lightsAttempt(highlight, a.stepId, a.attempt)
                          ? 'true'
                          : 'false'
                      }
                      onMouseEnter={
                        onHover && (() => onHover(`${a.stepId}#${a.attempt}`))
                      }
                      onMouseLeave={onHover && (() => onHover(null))}
                      onClick={
                        onSelect && (() => onSelect(`${a.stepId}#${a.attempt}`))
                      }
                      data-end-lost={a.endLost ? 'true' : 'false'}
                      title={`${a.stepId} (attempt ${a.attempt}) — ${a.status}${a.endLost ? '; when it ended was lost in a gap' : ''}`}
                      className={`absolute top-2 h-7 rounded text-[10px] leading-7 px-1 overflow-hidden whitespace-nowrap ${barTone(a.status)}${lightsAttempt(highlight, a.stepId, a.attempt) ? ' ring-2 ring-amber-500 z-10' : ''}`}
                      style={{ left, width }}
                    >
                      {a.stepId}
                      {a.attempt > 1 ? ` #${a.attempt}` : ''}
                      {a.endLost && (
                        <div
                          data-testid="end-lost"
                          className="absolute inset-0 bg-white/60"
                        />
                      )}
                      {a.endedAt === null &&
                        !a.endLost &&
                        knownUntil !== null &&
                        knownUntil < now && (
                          <div
                            data-testid="unknown-since"
                            title="Not being updated: this may have ended"
                            className="absolute inset-y-0 right-0 bg-white/60"
                            style={{
                              left: Math.max(x(knownUntil) - left, 0),
                            }}
                          />
                        )}
                    </div>
                  )
                })}
              </div>
            </div>
          )
        })}
      </div>
      <TimelineKey />
    </div>
  )
}

const KEY: { status: string; label: string }[] = [
  { status: 'dispatched', label: 'dispatched, not started' },
  { status: 'running', label: 'running' },
  { status: 'done', label: 'done' },
  { status: 'failed', label: 'failed' },
]

/** What each bar colour means. Swatches use barTone, so they match the bars. */
function TimelineKey() {
  return (
    <div
      data-testid="timeline-key"
      className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-slate-600"
    >
      <span className="flex items-center gap-1.5">
        <span className="inline-block h-3 w-6 rounded-sm border border-dashed border-slate-400 bg-white" />
        pending (workflow only)
      </span>
      {KEY.map(({ status, label }) => (
        <span key={status} className="flex items-center gap-1.5">
          <span
            data-testid="key-swatch"
            data-status={status}
            className={`inline-block h-3 w-6 rounded-sm ${barTone(status)}`}
          />
          {label}
        </span>
      ))}
      <span className="flex items-center gap-1.5">
        <span className="relative inline-block h-3 w-6 overflow-hidden rounded-sm bg-sky-300">
          <span className="absolute inset-y-0 right-0 w-1/2 bg-white/60" />
        </span>
        washed out: not being updated, may have ended
      </span>
    </div>
  )
}

export function barTone(status: string): string {
  switch (status) {
    case 'running':
      return 'bg-sky-300 text-sky-950 [background-image:repeating-linear-gradient(45deg,transparent,transparent_5px,rgba(255,255,255,.45)_5px,rgba(255,255,255,.45)_10px)]'
    case 'done':
      return 'bg-emerald-300 text-emerald-950'
    case 'failed':
      return 'bg-rose-400 text-rose-950'
    default:
      return 'bg-slate-300 text-slate-800'
  }
}
