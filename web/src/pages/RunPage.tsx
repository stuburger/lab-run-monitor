// Provided. Wires the socket and the snapshot into your run state, and renders
// what the selectors report. It holds no run logic of its own.
import { useCallback, useEffect, useRef, useState } from 'react'
import { Banner } from '../components/Banner'
import { Timeline } from '../pages/Timeline'
import { EventLog } from '../pages/EventLog'
import { SCENARIOS } from '../lib/scenarios'
import {
  HttpError,
  createRun,
  fetchSnapshot,
  fetchWorkflow,
  listRuns,
  retryStep,
  startRun,
} from '../lib/api'
import { RunsRail } from '../pages/RunsRail'
import { Workflow } from '../pages/Workflow'
import { Failures, failureKey } from '../pages/Failures'
import type { RetryUi } from '../pages/Failures'
import { connect } from '../lib/socket'
import type { SocketHandle } from '../lib/socket'
import {
  applyMessage,
  applyResync,
  applyRetryRequested,
  applySnapshot,
  applyTransport,
  createRunState,
  isGapFrame,
  selectAxisEnd,
  selectBeingUpdated,
  selectConnection,
  selectFailures,
  selectResyncDue,
  selectResumeFrom,
  selectRunStatus,
  selectTracks,
  selectWorkflow,
  workflowFromDefinition,
} from '../lib/runState'
import type { FailureView, RunState, StepDefinition } from '../lib/runState'

export function RunPage() {
  const [state, setState] = useState<RunState>(createRunState)
  // The run is in the URL (?run=r-3), so a reload, a second tab or a link
  // from a colleague lands on the same run (decisions.md O20).
  const [runId, setRunId] = useState<string | null>(() =>
    new URLSearchParams(location.search).get('run'),
  )
  // Opened after it started (a link, a reload, the rail), not started here:
  // the snapshot gives each step's latest attempt, and what came before it
  // is not replayed, so the screen says so (O22).
  const [joined, setJoined] = useState(() =>
    new URLSearchParams(location.search).has('run'),
  )
  // A run in the URL that this simulator does not have (404).
  const [missingRun, setMissingRun] = useState<string | null>(null)
  const [now, setNow] = useState(() => Date.now())
  const stateRef = useRef(state)
  stateRef.current = state
  const socket = useRef<SocketHandle | null>(null)
  // The run on screen, for answers that arrive after an await: one meant for
  // a run the person has since left is dropped (F9 #4).
  const runIdRef = useRef(runId)
  runIdRef.current = runId
  // Why the last "Start a run" did not start one (F9 #7).
  const [startError, setStartError] = useState<string | null>(null)

  // Debug view (decisions.md O17): the event log and the scenario picker.
  // On with ?debug or the header toggle; the toggle is remembered.
  const [debug, setDebug] = useState(() => {
    if (new URLSearchParams(location.search).has('debug')) return true
    try {
      return localStorage.getItem('debug') === '1'
    } catch {
      return false
    }
  })
  const toggleDebug = () =>
    setDebug((d) => {
      try {
        localStorage.setItem('debug', d ? '0' : '1')
      } catch {
        // storage unavailable: the toggle still works for this page
      }
      return !d
    })
  const [scenario, setScenario] = useState('default')
  const [highlight, setHighlight] = useState<string | null>(null)

  // The failure surface (O15, O16): which card a bar click selected, and what
  // each retry request is doing. Keyed by step#attempt, reset per run.
  const [selected, setSelected] = useState<string | null>(null)
  const [retryUi, setRetryUi] = useState<ReadonlyMap<string, RetryUi>>(
    new Map(),
  )
  const setUi = (k: string, ui: RetryUi) =>
    setRetryUi((m) => new Map(m).set(k, ui))

  // When the screen stopped being updated, for the washed-out end of a
  // running bar (decisions.md O11). Kept here: runState has no clock.
  const beingUpdated = selectBeingUpdated(state)
  const [knownUntil, setKnownUntil] = useState<number | null>(null)
  useEffect(() => {
    setKnownUntil((t) => (beingUpdated ? null : (t ?? Date.now())))
  }, [beingUpdated])

  // The workflow a new run will follow, drawn before there is a run (O21).
  const [definition, setDefinition] = useState<StepDefinition[]>([])
  useEffect(() => {
    void fetchWorkflow()
      .then(setDefinition)
      .catch(() => {}) // no definition: the workflow appears with the first snapshot
  }, [])

  // Every run the simulator holds, for the rail (O22). Polled: runs started
  // elsewhere appear, and the others' statuses move on.
  const [runs, setRuns] = useState<{ id: string; status: string }[]>([])
  useEffect(() => {
    const load = () =>
      void listRuns()
        .then(setRuns)
        .catch(() => {}) // keep the last list; the next poll tries again
    load()
    const t = setInterval(load, 2000)
    return () => clearInterval(t)
  }, [runId])

  // The clock a running bar is drawn against.
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 250)
    return () => clearInterval(t)
  }, [])

  useEffect(() => {
    if (!runId) return
    // A new run starts from nothing. Its seqs restart at 1, so keeping the
    // previous run's log would make every new event look like a duplicate.
    stateRef.current = createRunState()
    setState(stateRef.current)
    setSelected(null)
    setRetryUi(new Map())
    const alive = { current: true }
    // A function, not alive.current inline: TS narrows the property to true
    // inside the loop, but the cleanup can flip it during any await.
    const left = () => !alive.current
    void (async () => {
      // Snapshot first, then subscribe from where the snapshot sits
      // (decisions.md O4). Connecting in parallel made the first resume_from
      // 0, which a long run's buffer can no longer serve. A failed fetch is
      // retried: the banner says "connecting" until it succeeds.
      let snap
      for (let wait = 250; alive.current; wait = Math.min(wait * 2, 4000)) {
        try {
          snap = await fetchSnapshot(runId)
          break
        } catch (err) {
          // The person has moved to another run: this answer is not theirs
          // (F9 #5).
          if (left()) return
          // No such run: retrying cannot help. Say so and stop (O20).
          if (err instanceof HttpError && err.status === 404) {
            setMissingRun(runId)
            setRunId(null)
            setRunInUrl(null)
            return
          }
          await new Promise((r) => setTimeout(r, wait))
        }
      }
      if (!alive.current || !snap) return
      // Update the ref now, not on the next render: connect() asks
      // selectResumeFrom synchronously.
      stateRef.current = applySnapshot(stateRef.current, snap)
      setState(stateRef.current)
      socket.current = connect(runId, {
        resumeFrom: () => selectResumeFrom(stateRef.current),
        onMessage: (msg) => {
          setState((s) => applyMessage(s, msg))
          // O10: part of the run cannot be replayed. The snapshot still knows
          // how every step's latest attempt ended, so fetch it to repair the
          // bars whose end fell in the gap. The status stays 'gap': attempts
          // replaced inside the gap are not in the snapshot.
          if (isGapFrame(msg)) {
            void fetchSnapshot(runId)
              .then((fresh) => {
                if (alive.current) setState((s) => applySnapshot(s, fresh))
              })
              .catch(() => {}) // the gap banner already says the record is incomplete
          }
        },
        onOpen: () => setState((s) => applyTransport(s, 'open')),
        onClose: () => setState((s) => applyTransport(s, 'closed')),
      })
    })()
    return () => {
      alive.current = false
      socket.current?.close()
      socket.current = null
    }
  }, [runId])

  // O5: a seq has been missing while HOLE_AFTER later ones arrived. Drop the
  // socket so it reconnects from just below the hole: the buffer replays the
  // missing seq, or the server sends a gap frame. Once per missing seq, so a
  // seq the network keeps losing cannot make the socket cycle forever; the
  // guard lives in run state, so a new run starts without it.
  const due = selectResyncDue(state)
  useEffect(() => {
    if (due === null) return
    setState((s) => applyResync(s, due))
    socket.current?.reconnect()
  }, [due])

  const onStart = useCallback(async () => {
    // Outside debug, the simulator's FAIL_STEP decides, as before (P7).
    const failStep = debug
      ? SCENARIOS.find((s) => s.id === scenario)?.failStep
      : undefined
    let id: string
    try {
      id = await createRun(failStep)
    } catch (err) {
      setStartError(
        err instanceof HttpError
          ? `Could not start a run: the simulator answered ${err.status}.`
          : 'Could not start a run: the simulator could not be reached.',
      )
      return
    }
    setStartError(null)
    openRun(id, true)
    await startRun(id)
  }, [debug, scenario])

  // O15: nothing confirms a retry except the stream. A 202 marks the step
  // "retry requested" until step.dispatched for next_attempt arrives; a
  // refusal shows the endpoint's message; no answer at all, "not sent".
  const onRetry = async (f: FailureView) => {
    if (!runId) return
    const sentFor = runId
    const k = failureKey(f)
    setUi(k, { phase: 'sending' })
    try {
      const res = await retryStep(sentFor, f.stepId, f.attempt)
      // Answered after the person switched runs: it belongs to the run it
      // was sent for, not to the one on screen (F9 #4).
      if (runIdRef.current !== sentFor) return
      if (res.ok) {
        setState((s) => applyRetryRequested(s, f.stepId, res.nextAttempt))
        setUi(k, { phase: 'sent', at: Date.now() })
      } else {
        setUi(k, { phase: 'refused', message: res.message })
      }
    } catch {
      if (runIdRef.current === sentFor) setUi(k, { phase: 'unsent' })
    }
  }

  // Open a run from the rail or a new start: the same path as a link (O20).
  function openRun(id: string, startedHere = false) {
    setJoined(!startedHere)
    setMissingRun(null)
    setRunInUrl(id)
    setRunId(id)
  }

  const runWorkflow = selectWorkflow(state)
  const workflow =
    runWorkflow.nodes.length > 0
      ? runWorkflow
      : workflowFromDefinition(definition)

  const tracks = selectTracks(state)
  const t0 = tracks
    .flatMap((t) => t.attempts.map((a) => a.startedAt))
    .filter((v): v is number => v !== null)
    .reduce<number | null>(
      (min, v) => (min === null || v < min ? v : min),
      null,
    )

  return (
    <div className="mx-auto flex max-w-[1360px] gap-6 p-6 font-sans">
      <RunsRail
        runs={runs}
        current={runId}
        currentStatus={selectRunStatus(state)}
        onOpen={(id) => openRun(id)}
      />
      <main className="min-w-0 flex-1 space-y-4">
        <header className="flex items-center gap-3">
          <h1 className="text-lg font-semibold">Lab run monitor</h1>
          <span data-testid="run-status" className="text-sm text-slate-600">
            {runId
              ? `${runId} — ${selectRunStatus(state)}`
              : missingRun
                ? `no run ${missingRun} on this simulator`
                : 'no run'}
          </span>
          <button
            data-testid="debug-toggle"
            aria-pressed={debug}
            onClick={toggleDebug}
            className={`ml-auto rounded border px-2 py-1 text-xs ${debug ? 'border-amber-500 bg-amber-50 text-amber-900' : 'border-slate-300 text-slate-600'}`}
          >
            Debug
          </button>
          {debug && (
            <select
              data-testid="scenario"
              aria-label="Run to start"
              value={scenario}
              onChange={(e) => setScenario(e.target.value)}
              className="rounded border border-slate-300 px-2 py-1 text-sm"
            >
              {SCENARIOS.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.label}
                </option>
              ))}
            </select>
          )}
          <button
            data-testid="start-run"
            onClick={onStart}
            className="rounded bg-slate-900 px-3 py-1.5 text-sm text-white"
          >
            Start a run
          </button>
        </header>

        {runId && joined && (
          <p data-testid="joined-note" className="text-xs text-slate-500">
            Opened after it started: this shows the latest attempt of each step.
            A failure that was retried before you opened it is not listed.
          </p>
        )}

        {startError && (
          <p
            data-testid="start-error"
            role="alert"
            className="rounded border border-rose-300 bg-rose-50 px-3 py-2 text-sm text-rose-900"
          >
            {startError}
          </p>
        )}

        {/* No run, nothing to be connected to (decisions.md O14). */}
        {runId && <Banner connection={selectConnection(state)} />}

        <Failures
          failures={selectFailures(state)}
          now={now}
          selected={selected}
          retryUi={retryUi}
          onRetry={(f) => void onRetry(f)}
        />

        <Workflow
          workflow={workflow}
          highlight={highlight}
          onHover={setHighlight}
        />

        <Timeline
          tracks={tracks}
          now={now}
          t0={t0}
          knownUntil={knownUntil}
          axisEnd={selectAxisEnd(state)}
          highlight={highlight}
          onHover={setHighlight}
          onSelect={setSelected}
        />

        {debug && (
          <EventLog
            state={state}
            t0={t0}
            highlight={highlight}
            onHover={setHighlight}
          />
        )}
      </main>
    </div>
  )
}

/** Put the run in the URL, or take it out, keeping every other parameter. */
function setRunInUrl(id: string | null) {
  const url = new URL(location.href)
  if (id === null) url.searchParams.delete('run')
  else url.searchParams.set('run', id)
  history.replaceState(null, '', url)
}
