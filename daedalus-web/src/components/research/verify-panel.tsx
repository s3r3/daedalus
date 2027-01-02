import { useDaedalusStore } from '../../state/taskStore'

/**
 * Kanan — Verifikasi. Hasil verify gate deterministik: klaim lolos /
 * di-drop, plus konflik sumber yang beda pendapat dimunculkan eksplisit
 * (bukan dikubur di laporan).
 */
export function ResearchVerifyPanel() {
  const report = useDaedalusStore((state) => state.researchReport)
  if (!report) return null
  const v = report.verification

  return (
    <section
      className="rounded-md border border-line bg-surface p-2"
      data-testid="research-verify-panel"
      aria-label="Verification"
    >
      <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-muted">Verification</h3>
      <p className="mb-1 text-xs" data-testid="research-verify-summary">
        <span className={v.gatePassed ? 'text-green-400' : 'text-red-400'}>
          {v.gatePassed ? 'PASSED' : 'FAILED'}
        </span>
        {' — '}{v.claimsVerified} verified claims
        {v.claimsDropped > 0 ? `, ${v.claimsDropped} dropped (low, no valid source)` : null}
      </p>
      <p className="mb-1 text-xs text-muted" data-testid="research-verify-budget">
        Budget: {report.budget.queriesUsed} queries · {report.budget.sourcesFetched} sources fetched
      </p>
      {report.conflicts.length > 0 ? (
        <div data-testid="research-verify-conflicts">
          <p className="mb-1 text-xs font-medium uppercase text-muted">Source conflicts</p>
          {report.conflicts.map((c, i) => (
            <div key={i} className="mb-1 rounded border border-yellow-500/40 bg-yellow-500/5 p-1.5 text-xs">
              <p className="font-medium">{c.topic}</p>
              <ul className="mt-0.5 list-disc pl-4">
                {c.positions.map((p, j) => (
                  <li key={j}><span className="text-muted">[{p.sourceId}]</span> {p.stance}</li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      ) : (
        <p className="text-xs text-muted">No conflicts between sources.</p>
      )}
    </section>
  )
}
