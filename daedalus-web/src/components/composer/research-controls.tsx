import { Telescope } from 'lucide-react'
import { useDaedalusStore } from '../../state/taskStore'
import { useResearch } from '../research/useResearch'
import { cn } from '../../lib/utils'

/**
 * Research composer controls: domain Research mengganti mode picker
 * dengan satu alur — tulis pertanyaan riset, "Buat rencana riset"
 * men-stage rencana di panel kiri untuk review, dan "Jalankan riset"
 * di panel kiri adalah satu-satunya confirmation gate. Ask/Manual/
 * Auto/Plan tidak ada di domain ini.
 */
export function ResearchComposerControls() {
  const goal = useDaedalusStore((state) => state.composer.goal)
  const plan = useDaedalusStore((state) => state.researchPlan)
  const { planResearch, planning, planError } = useResearch()

  const createPlan = (): void => {
    void planResearch(goal)
  }

  return (
    <>
      <span
        className="inline-flex items-center rounded border border-primary px-1.5 py-0.5 text-xs font-semibold uppercase tracking-wide text-primary"
        data-testid="research-mode-badge"
      >
        <Telescope className="mr-1 size-3" aria-hidden />
        Research
      </span>
      <button
        type="button"
        data-testid="research-plan-create"
        onClick={createPlan}
        disabled={goal.trim().length === 0 || planning}
        title="Draft a research plan from the question — reviewed in the left panel before it runs"
        className={cn(
          'rounded border border-primary bg-primary/10 px-2 py-0.5 text-xs font-semibold text-primary hover:bg-primary/20 disabled:opacity-50',
        )}
      >
        {planning ? 'Drafting plan…' : 'Create research plan'}
      </button>
      {plan ? (
        <span className="inline-flex items-center gap-1 rounded border border-line bg-surface px-1.5 py-0.5 text-xs" data-testid="research-plan-chip">
          Plan: <span className="font-medium">{plan.subQuestions.length} sub-questions</span>
        </span>
      ) : null}
      {planError ? (
        <span className="text-xs text-red-300" data-testid="research-plan-error">Could not draft the plan: {planError}</span>
      ) : null}
      <span className="text-xs text-muted">
        Write the research question below, then Create plan — the plan is reviewed in the left panel and run with
        "Run research". Enter also creates the plan.
      </span>
    </>
  )
}
