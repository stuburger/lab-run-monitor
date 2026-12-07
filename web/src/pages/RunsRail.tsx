// Every run the simulator holds, newest first (decisions.md O22). Choosing one
// opens it the same way a link does (O20): the run goes in the URL.
const DOT: Record<string, string> = {
  created: 'bg-slate-300',
  running: 'bg-sky-400',
  blocked: 'bg-rose-500',
  completed: 'bg-emerald-400',
}

export function RunsRail({
  runs,
  current,
  currentStatus,
  onOpen,
}: {
  runs: { id: string; status: string }[]
  current: string | null
  /** The run on screen: this screen's own status for it (O13), not the server's. */
  currentStatus: string
  onOpen: (id: string) => void
}) {
  return (
    <nav aria-label="Runs" data-testid="runs-rail" className="w-44 shrink-0">
      <h2 className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-500">
        Runs
      </h2>
      {runs.length === 0 ? (
        <p className="text-xs text-slate-500">No runs yet.</p>
      ) : (
        <ul className="space-y-0.5">
          {runs.map((r) => {
            const here = r.id === current
            const status = here ? currentStatus : r.status
            return (
              <li key={r.id}>
                <button
                  data-testid="run-link"
                  data-run={r.id}
                  data-current={here ? 'true' : 'false'}
                  aria-current={here ? 'page' : undefined}
                  onClick={() => onOpen(r.id)}
                  className={`flex w-full items-center gap-2 rounded px-2 py-1 text-left text-sm ${here ? 'bg-slate-900 text-white' : 'text-slate-700 hover:bg-slate-100'}`}
                >
                  <span
                    className={`h-2 w-2 shrink-0 rounded-full ${DOT[status] ?? 'bg-slate-300'}`}
                  />
                  <span className="font-mono">{r.id}</span>
                  <span
                    className={`ml-auto text-xs ${here ? 'text-slate-300' : 'text-slate-500'}`}
                  >
                    {status}
                  </span>
                </button>
              </li>
            )
          })}
        </ul>
      )}
    </nav>
  )
}
