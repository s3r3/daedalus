import { useEffect, useState } from 'react'
import { Database } from 'lucide-react'
import { Panel } from '../common/panel'
import { api } from '../../api/client'
import { useWorkbook } from './useWorkbook'

/**
 * Panel Data: what the workbook is made of right now — per-sheet size
 * (rows × cols, formula vs literal counts) and whether the Go sidecar
 * is available for native chart/pivot injection at export. Read-only
 * by design; edits happen on the grid. (The Verify verdict lives in
 * the Laporan panel; sources live in the Blueprint panel — this panel
 * renders neither twice.)
 */
export function SheetDataPanel() {
  const { workbook, root } = useWorkbook()
  const [sidecar, setSidecar] = useState<{ available: boolean; version: string | null } | null>(null)

  useEffect(() => {
    let cancelled = false
    api
      .workbookSidecar()
      .then((probe) => {
        if (!cancelled) setSidecar({ available: probe.available, version: probe.version })
      })
      .catch(() => {
        if (!cancelled) setSidecar({ available: false, version: null })
      })
    return () => {
      cancelled = true
    }
  }, [root])

  if (!workbook) {
    return (
      <Panel title="Data" data-testid="sheet-data">
        <p className="px-1 py-1 text-xs text-muted">No workbook in this workspace yet.</p>
      </Panel>
    )
  }

  return (
    <Panel title="Data" data-testid="sheet-data">
      <div className="flex flex-col gap-2 px-1 py-1">
        <p className="flex items-center gap-1 text-xs text-muted">
          <Database className="size-3" aria-hidden />
          workbook/workbook.json · stage: {workbook.stage}
        </p>
        <ul className="flex flex-col gap-1" data-testid="sheet-data-sheets">
          {workbook.sheets.map((sheet) => {
            const refs = Object.keys(sheet.cells)
            let maxRow = 0
            let maxCol = 0
            let formulas = 0
            for (const [ref, cell] of Object.entries(sheet.cells)) {
              const match = /^([A-Z]+)([0-9]+)$/.exec(ref)
              if (match) {
                maxRow = Math.max(maxRow, Number(match[2]))
                let col = 0
                for (const ch of match[1] ?? '') col = col * 26 + (ch.charCodeAt(0) - 64)
                maxCol = Math.max(maxCol, col)
              }
              if (cell.f) formulas += 1
            }
            void refs
            return (
              <li key={sheet.id} className="flex items-baseline justify-between rounded border border-line bg-surface px-2 py-1 text-xs">
                <span className="mr-1 font-semibold text-foreground">{sheet.name}</span>
                <span className="text-muted">
                  {maxRow} rows × {maxCol} columns · {formulas} formulas · {Object.keys(sheet.cells).length - formulas} values
                </span>
              </li>
            )
          })}
        </ul>
        <p className="text-xs text-muted" data-testid="sheet-data-sidecar">
          {sidecar === null
            ? 'Go sidecar: checking…'
            : sidecar.available
              ? `Go sidecar: available${sidecar.version ? ` (${sidecar.version})` : ''} — native charts/pivots are injected on export.`
              : 'Go sidecar: not detected — export continues without native charts/pivots (recorded honestly in the export file + formula summary).'}
        </p>
      </div>
    </Panel>
  )
}
