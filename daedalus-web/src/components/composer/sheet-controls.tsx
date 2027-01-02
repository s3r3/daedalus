import { FileSpreadsheet, X } from 'lucide-react'
import { useDaedalusStore } from '../../state/taskStore'
import { useAnalysis } from '../sheets/useAnalysis'
import type { AnalysisDataset } from '../../api/client'
import { cn } from '../../lib/utils'

function datasetLabel(dataset: AnalysisDataset): string {
  if (dataset.kind === 'workbook') return 'current workbook'
  return dataset.name ?? (dataset.kind === 'csv' ? 'CSV file' : 'XLSX file')
}

/**
 * Spreadsheet composer controls: the Susun|Analis mode is an explicit
 * switch here (never an ask_user question) — Slide's Standard|Smart
 * picker is the model. Susun keeps the existing flow (blueprint
 * staged in the Blueprint panel, built with Buat). In Analis mode the
 * dataset is picked without a second upload button: a CSV/XLSX file
 * attached through the chat's own upload control gets a "Jadikan
 * dataset" action (read client-side, sent inline to
 * /sheets/analyze/plan, never uploaded as a file first), or the
 * current workbook — and "Buat rencana" stages the analysis plan in
 * the Blueprint panel for review before "Jalankan analisis" runs it.
 * Ask/Manual/Auto/Plan do not exist in this domain — this row
 * replaces the mode picker.
 */
export function SheetComposerControls() {
  const sheetOptions = useDaedalusStore((state) => state.sheetOptions)
  const setSheetOptions = useDaedalusStore((state) => state.setSheetOptions)
  const goal = useDaedalusStore((state) => state.composer.goal)
  const root = useDaedalusStore((state) => state.workspace.root)
  const dataset = useDaedalusStore((state) => state.analysisDataset)
  const setAnalysisDataset = useDaedalusStore((state) => state.setAnalysisDataset)
  const clearAnalysis = useDaedalusStore((state) => state.clearAnalysis)
  const { planAnalysis, planning, planError } = useAnalysis()

  const analis = sheetOptions.mode === 'analis'

  const switchMode = (mode: 'susun' | 'analis'): void => {
    setSheetOptions({ mode })
  }

  const useCurrentWorkbook = (): void => {
    if (!root) return
    setAnalysisDataset({ kind: 'workbook', key: root })
  }

  const createPlan = (): void => {
    void planAnalysis(goal, dataset)
  }

  return (
    <>
      <span
        className="inline-flex items-center rounded border border-primary px-1.5 py-0.5 text-xs font-semibold uppercase tracking-wide text-primary"
        data-testid="sheet-mode-badge"
      >
        Spreadsheet
      </span>
      <div className="flex overflow-hidden rounded border border-line" role="group" aria-label="spreadsheet mode">
        {(['susun', 'analis'] as const).map((mode) => (
          <button
            key={mode}
            type="button"
            data-testid={`sheet-mode-${mode}`}
            aria-pressed={sheetOptions.mode === mode}
            onClick={() => switchMode(mode)}
            className={cn(
              'px-2 py-1 text-xs capitalize',
              sheetOptions.mode === mode ? 'bg-primary text-white' : 'bg-surface text-muted hover:text-foreground',
            )}
            title={mode === 'susun' ? 'Build a workbook: the blueprint is staged first, then built with Build' : 'Answer a business question from data: the plan is staged first, run after review'}
          >
            {mode === 'susun' ? 'build' : 'analyst'}
          </button>
        ))}
      </div>
      {analis ? (
        <>
          <button
            type="button"
            data-testid="sheet-dataset-workbook"
            onClick={useCurrentWorkbook}
            disabled={!root}
            title={root ? 'Use the workbook open in this workspace' : 'No workspace yet'}
            className="inline-flex items-center gap-1 rounded border border-line bg-surface px-1.5 py-0.5 text-xs text-foreground hover:border-primary disabled:opacity-50"
          >
            <FileSpreadsheet className="size-3" aria-hidden />
            Use current workbook
          </button>
          {dataset ? (
            <span className="inline-flex items-center gap-1 rounded border border-line bg-surface px-1.5 py-0.5 text-xs" data-testid="sheet-dataset-chip">
              <FileSpreadsheet className="size-3 text-muted" aria-hidden />
              Dataset: <span className="font-medium">{datasetLabel(dataset)}</span>
              <button
                type="button"
                aria-label="Remove dataset"
                data-testid="sheet-dataset-remove"
                onClick={() => {
                  setAnalysisDataset(null)
                  clearAnalysis()
                }}
                className="text-muted hover:text-foreground"
              >
                <X className="size-3" aria-hidden />
              </button>
            </span>
          ) : null}
          <button
            type="button"
            data-testid="sheet-plan-create"
            onClick={createPlan}
            disabled={!dataset || goal.trim().length === 0 || planning}
            title="Draft an analysis plan from the question + dataset — reviewed in the Blueprint panel before it runs"
            className="rounded border border-primary bg-primary/10 px-2 py-0.5 text-xs font-semibold text-primary hover:bg-primary/20 disabled:opacity-50"
          >
            {planning ? 'Drafting plan…' : 'Create analysis plan'}
          </button>
          {planError ? (
            <span className="text-xs text-red-300" data-testid="sheet-plan-error">Could not draft the plan: {planError}</span>
          ) : null}
          <span className="text-xs text-muted">
            Write the business question below — upload a CSV/XLSX file with the chat upload button and press “Make dataset”
            on it, or use the current workbook — then Create plan. The plan is reviewed in the Blueprint panel before
            it runs. Enter also creates the plan.
          </span>
        </>
      ) : (
        <span className="text-xs text-muted" data-testid="sheet-composer-note">
          Spreadsheet: the blueprint is staged in the Blueprint panel first — press Build to build it. Ask/Manual/Auto/Plan belong to Coding only.
        </span>
      )}
    </>
  )
}
