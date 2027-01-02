import { useDaedalusStore } from '../../state/taskStore'
import { useResearch } from './useResearch'
import { cn } from '../../lib/utils'

const STAGE_LABEL: Record<string, string> = {
  execute: 'Searching',
  evidence: 'Collecting evidence',
  verify: 'Verifying claims',
  synthesize: 'Writing the report',
  gate: 'Verify gate',
  compile: 'Compiling',
}

/**
 * Panel kiri — Rencana Riset. Rencana yang di-stage di-review di sini
 * (sub-pertanyaan + strategi sumber + budget); tombol "Jalankan riset"
 * adalah satu-satunya confirmation gate. Saat run berjalan, panel ini
 * menampilkan progres live per stage + meter budget.
 */
export function ResearchPlanPanel() {
  const plan = useDaedalusStore((state) => state.researchPlan)
  const running = useDaedalusStore((state) => state.researchRunning)
  const progress = useDaedalusStore((state) => state.researchProgress)
  const report = useDaedalusStore((state) => state.researchReport)
  const runError = useDaedalusStore((state) => state.researchRunError)
  const { runResearch } = useResearch()

  const lastEvent = progress.length > 0 ? progress[progress.length - 1] : null

  return (
    <section
      className="rounded-md border border-line bg-surface p-2"
      data-testid="research-plan-panel"
      aria-label="Research plan"
    >
      <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-muted">Research plan</h3>
      {!plan && !running && !report ? (
        <p className="text-xs text-muted" data-testid="research-plan-empty">
          No plan yet. Write the research question in the composer, then press "Create research plan" — the plan is
          reviewed here before it runs.
        </p>
      ) : null}
      {plan ? (
        <div data-testid="research-plan-staged">
          <p className="mb-1 text-xs font-medium">{plan.question}</p>
          <ol className="mb-1 list-decimal pl-4 text-xs">
            {plan.subQuestions.map((sq) => (
              <li key={sq.id} className="mb-0.5" data-testid="research-plan-subquestion">
                {sq.text}
                {sq.rationale ? <span className="text-muted"> — {sq.rationale}</span> : null}
              </li>
            ))}
          </ol>
          <p className="mb-1 text-xs text-muted">Source strategy: {plan.sourceStrategy}</p>
          <p className="mb-2 text-xs text-muted" data-testid="research-plan-budget">
            Budget: max {plan.budget.maxQueries} queries · {plan.budget.maxSources} sources
          </p>
          <button
            type="button"
            data-testid="research-run"
            onClick={() => void runResearch()}
            disabled={running}
            className={cn(
              'rounded border border-primary bg-primary px-3 py-1 text-[12px] font-semibold text-white hover:opacity-90 disabled:opacity-50',
            )}
          >
            {running ? 'Research running…' : 'Run research'}
          </button>
        </div>
      ) : null}
      {running || progress.length > 0 ? (
        <div className="mt-2" data-testid="research-progress">
          <p className="text-xs uppercase tracking-wide text-muted">Progress</p>
          {lastEvent ? (
            <p className="text-xs" data-testid="research-progress-latest">
              <span className="font-medium">{STAGE_LABEL[lastEvent.stage] ?? lastEvent.stage}</span>
              {' — '}{lastEvent.detail}
            </p>
          ) : (
            <p className="text-xs text-muted">Preparing…</p>
          )}
          {progress.length > 1 ? (
            <p className="text-xs text-muted">{progress.length} events</p>
          ) : null}
        </div>
      ) : null}
      {runError ? (
        <p className="mt-2 text-xs text-red-300" data-testid="research-run-error">{runError}</p>
      ) : null}
      {report && !running ? (
        <p className="mt-2 text-xs text-muted" data-testid="research-report-meta">
          Report done: {report.claims.length} verified claims · {report.sources.length} sources ·
          {' '}{report.verification.claimsDropped} claims dropped
        </p>
      ) : null}
    </section>
  )
}
