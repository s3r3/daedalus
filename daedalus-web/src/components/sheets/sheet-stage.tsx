import { useCallback, useEffect, useMemo, useState } from 'react'
import { ArrowDownAZ, Download, Plus, RefreshCw, ShieldCheck } from 'lucide-react'
import type { SheetSpec, WorkbookSpec } from '@daedalus/core'
import { displayValue, evaluateWorkbook, type WorkbookEvaluation } from '@daedalus/core/sheets/evaluator'
import { formatCellRef, indexToCol, parseCellRef, tileRefs } from '@daedalus/core/sheets/refs'
import { Button } from '../ui/button'
import { api, type WorkbookPreviewStatus } from '../../api/client'
import { useDaedalusStore } from '../../state/taskStore'
import { useWorkbook } from './useWorkbook'
import { cn } from '../../lib/utils'

const MAX_GRID_ROWS = 200
const MAX_GRID_COLS = 26

/**
 * Kanvas Grid: the center canvas of Agentic Spreadsheet. Sheet tabs, a
 * formula bar, and direct cell editing over workbook.json — formula
 * cells display the core evaluator's computed value (never a frozen
 * copy the user could mistake for the formula), and every commit goes
 * through the server's validated workbook save, so an invalid edit is
 * refused instead of landing. The exported .xlsx is the artifact;
 * this grid is the working surface, not a pixel-perfect Excel render.
 */
export function SheetStage() {
  const { workbook, loading, error, refresh, root } = useWorkbook()
  const bumpWorkspaceRevision = useDaedalusStore((state) => state.bumpWorkspaceRevision)
  const setComposer = useDaedalusStore((state) => state.setComposer)
  const [activeSheet, setActiveSheet] = useState(0)
  const [selected, setSelected] = useState<{ col: number; row: number }>({ col: 0, row: 0 })
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState<string | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)
  const [dashView, setDashView] = useState<'canvas' | 'grid'>('canvas')
  // Edit (grid, live, fully interactive) vs Pratinjau (the render
  // engine's own raster of the exported .xlsx — faithful, not
  // editable). The preview renders on demand, never per edit.
  const [view, setView] = useState<'edit' | 'preview'>('edit')
  const [preview, setPreview] = useState<WorkbookPreviewStatus | null>(null)
  const [previewFetchError, setPreviewFetchError] = useState<string | null>(null)
  const [previewBusy, setPreviewBusy] = useState(false)
  const [previewPage, setPreviewPage] = useState(0)

  const refreshPreview = useCallback(async (): Promise<void> => {
    if (!root) return
    try {
      setPreview(await api.workbookPreview(root))
      setPreviewFetchError(null)
    } catch (fetchError: unknown) {
      setPreviewFetchError(fetchError instanceof Error ? fetchError.message : String(fetchError))
    }
  }, [root])

  const renderPreview = async (): Promise<void> => {
    if (!root) return
    setPreviewBusy(true)
    try {
      setPreview(await api.workbookPreviewRender(root))
      setPreviewFetchError(null)
    } catch (renderError: unknown) {
      setPreviewFetchError(renderError instanceof Error ? renderError.message : String(renderError))
    } finally {
      setPreviewBusy(false)
    }
  }

  // Cheap signature of the workbook state — the server is the stale
  // authority (it hashes workbook.json); this only tells the web when
  // to re-ask while Pratinjau is open.
  const workbookSignature = useMemo(() => {
    if (!workbook) return ''
    const raw = JSON.stringify(workbook)
    let h = 0x811c9dc5
    for (let i = 0; i < raw.length; i += 1) {
      h ^= raw.charCodeAt(i)
      h = Math.imul(h, 0x01000193)
    }
    return `${raw.length}:${(h >>> 0).toString(16)}`
  }, [workbook])

  // Entering Pratinjau (and any workbook change while it is open)
  // re-asks the server: a cache hit answers ready, a changed workbook
  // answers stale.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- effect fetches external data; the loader sets loading/reset state before its first await
    if (view === 'preview' && workbook) void refreshPreview()
  // eslint-disable-next-line react-hooks/exhaustive-deps -- workbookSignature is the content hash of workbook; depending on workbook identity would refetch on every new object with identical content
  }, [view, workbookSignature, refreshPreview])

  // While the engine renders, poll until it settles.
  useEffect(() => {
    if (view !== 'preview' || preview?.status !== 'rendering') return
    const timer = setInterval(() => void refreshPreview(), 1200)
    return () => clearInterval(timer)
  }, [view, preview?.status, refreshPreview])

  // A fresh render identity selects its first page again.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- reset of local UI state when the input identity changes; deriving it would require remounting this stateful subtree via key
    setPreviewPage(0)
  }, [preview?.key])

  const sheet = workbook?.sheets[Math.min(activeSheet, Math.max(0, (workbook?.sheets.length ?? 1) - 1))]
  const evaluation = useMemo(() => (workbook ? evaluateWorkbook(workbook) : null), [workbook])

  const selectedRef = formatCellRef(selected.col, selected.row)
  const selectedCell = sheet?.cells[selectedRef]

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- sync of an editable local draft from the incoming prop/store value; the draft must stay locally mutable between syncs
    setDraft(selectedCell?.f ?? (selectedCell?.v === undefined ? '' : String(selectedCell.v)))
  // eslint-disable-next-line react-hooks/exhaustive-deps -- draft sync is keyed by selection identity (selectedRef/sheet/workbook); depending on cell value would clobber in-progress typing when the cell updates
  }, [selectedRef, sheet?.name, workbook])

  if (!workbook) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 p-6 text-center" data-testid="sheet-stage-empty">
        <p className="text-sm font-semibold text-foreground">No workbook yet</p>
        <p className="max-w-md text-xs text-muted">
          {loading
            ? 'Loading workbook…'
            : error
              ? `Could not read the workbook: ${error}`
              : 'Ask for a spreadsheet in the chat — its blueprint is staged in the Blueprint panel, then press Build. Or open an .xlsx/.csv file from the Workspace panel on the left.'}
        </p>
      </div>
    )
  }

  const bounds = (() => {
    let maxRow = 8
    let maxCol = 6
    if (sheet) {
      for (const ref of Object.keys(sheet.cells)) {
        const parsed = parseCellRef(ref)
        if (!parsed) continue
        maxRow = Math.max(maxRow, parsed.row + 1)
        maxCol = Math.max(maxCol, parsed.col + 1)
      }
    }
    return { rows: Math.min(maxRow + 1, MAX_GRID_ROWS), cols: Math.min(maxCol + 1, MAX_GRID_COLS), truncated: maxRow + 1 > MAX_GRID_ROWS || maxCol + 1 > MAX_GRID_COLS }
  })()

  const commit = async (raw: string): Promise<void> => {
    if (!root || !workbook || !sheet || busy) return
    const next: WorkbookSpec = JSON.parse(JSON.stringify(workbook)) as WorkbookSpec
    const target = next.sheets.find((s) => s.id === sheet.id)
    if (!target) return
    const text = raw.trim()
    const existing = target.cells[selectedRef]
    const keepFmt = existing?.fmt ? { fmt: existing.fmt } : {}
    if (text === '') {
      delete target.cells[selectedRef]
    } else if (text.startsWith('=')) {
      target.cells[selectedRef] = { ...keepFmt, f: text }
    } else {
      // Numbers (incl. id-ID "1.234,5" and trailing %) become numbers;
      // everything else stays the literal string the user typed.
      let numeric: number | null = null
      if (/^-?[0-9][0-9.,]*%?$/.test(text)) {
        const pct = text.endsWith('%')
        const body = pct ? text.slice(0, -1) : text
        const normalized = /,/.test(body) && /\./.test(body) && body.lastIndexOf(',') > body.lastIndexOf('.')
          ? body.replace(/\./g, '').replace(',', '.')
          : body.replace(/,/g, '')
        const parsed = Number(normalized)
        if (Number.isFinite(parsed)) numeric = pct ? parsed / 100 : parsed
      }
      if (numeric !== null) {
        target.cells[selectedRef] = { ...keepFmt, v: numeric, ...(text.endsWith('%') && !existing?.fmt ? { fmt: '0.0%' } : {}) }
      } else {
        target.cells[selectedRef] = { ...keepFmt, v: text }
      }
    }
    setBusy(true)
    setActionError(null)
    try {
      await api.workbookSave(root, next)
      setNote(`${selectedRef} saved — export again to update the .xlsx file.`)
      refresh()
      bumpWorkspaceRevision()
    } catch (saveError: unknown) {
      setActionError(saveError instanceof Error ? saveError.message : String(saveError))
    } finally {
      setBusy(false)
    }
  }

  const addRowOrCol = async (kind: 'row' | 'col'): Promise<void> => {
    if (!root || !workbook || !sheet || busy) return
    const next: WorkbookSpec = JSON.parse(JSON.stringify(workbook)) as WorkbookSpec
    const target = next.sheets.find((s) => s.id === sheet.id)
    if (!target) return
    if (kind === 'row') {
      target.cells[formatCellRef(0, bounds.rows - 1)] = { v: '' }
    } else {
      target.cells[formatCellRef(bounds.cols - 1, 0)] = { v: '' }
    }
    setBusy(true)
    try {
      await api.workbookSave(root, next)
      refresh()
      bumpWorkspaceRevision()
    } catch (saveError: unknown) {
      setActionError(saveError instanceof Error ? saveError.message : String(saveError))
    } finally {
      setBusy(false)
    }
  }

  const sortBySelectedColumn = async (): Promise<void> => {
    if (!root || !workbook || !sheet || busy) return
    const next: WorkbookSpec = JSON.parse(JSON.stringify(workbook)) as WorkbookSpec
    const target = next.sheets.find((s) => s.id === sheet.id)
    if (!target) return
    const byCol = selected.col
    const rowCount = bounds.rows
    const rowCells: Array<Map<number, (typeof target.cells)[string]>> = []
    for (let r = 1; r < rowCount; r += 1) {
      const cells = new Map<number, (typeof target.cells)[string]>()
      for (let c = 0; c < bounds.cols; c += 1) {
        const cell = target.cells[formatCellRef(c, r)]
        if (cell) cells.set(c, cell)
      }
      if (cells.size > 0) rowCells.push(cells)
    }
    const keyOf = (cells: Map<number, (typeof target.cells)[string]>): string => {
      const cell = cells.get(byCol)
      if (!cell) return ''
      return cell.f ?? (cell.v === undefined ? '' : String(cell.v))
    }
    rowCells.sort((a, b) => keyOf(a).localeCompare(keyOf(b), undefined, { numeric: true }))
    for (let r = 1; r < rowCount; r += 1) {
      for (let c = 0; c < bounds.cols; c += 1) delete target.cells[formatCellRef(c, r)]
    }
    rowCells.forEach((cells, i) => {
      for (const [c, cell] of cells) target.cells[formatCellRef(c, i + 1)] = cell
    })
    setBusy(true)
    try {
      await api.workbookSave(root, next)
      setNote(`Sheet ${target.name} sorted by column ${indexToCol(byCol)}. Formulas moved as-is — run an audit/verify via the chat to make sure references stay correct.`)
      refresh()
      bumpWorkspaceRevision()
    } catch (saveError: unknown) {
      setActionError(saveError instanceof Error ? saveError.message : String(saveError))
    } finally {
      setBusy(false)
    }
  }

  const doExport = async (format: 'xlsx' | 'csv'): Promise<void> => {
    if (!root || busy) return
    setBusy(true)
    setActionError(null)
    try {
      const result = await api.workbookExport(root, format === 'csv' ? { format, sheet: sheet?.name } : { format })
      const first = result.records[0]
      setNote(first ? `Export: workbook/${first.path.split('/').pop()} (${first.via}${first.note ? ` — ${first.note}` : ''})` : 'Export done.')
      refresh()
      bumpWorkspaceRevision()
    } catch (exportError: unknown) {
      setActionError(exportError instanceof Error ? exportError.message : String(exportError))
    } finally {
      setBusy(false)
    }
  }

  /**
   * Verify on demand: the deterministic gate (export + core evaluator
   * + LibreOffice recalc arm when present), run without a model call.
   * The verdict lands on workbook.verify — the Laporan panel is its
   * home — and the workbook is refreshed so the UI reflects it.
   */
  const doVerify = async (): Promise<void> => {
    if (!root || busy) return
    setBusy(true)
    setActionError(null)
    try {
      const result = await api.workbookVerify(root)
      setNote(`Verify: ${result.verify.summary}`)
      refresh()
      bumpWorkspaceRevision()
    } catch (verifyError: unknown) {
      setActionError(verifyError instanceof Error ? verifyError.message : String(verifyError))
    } finally {
      setBusy(false)
    }
  }

  /**
   * "Jelaskan formula": drops a question about the selected cell's
   * formula into the chat composer — formula plus the values of the
   * cells it references — so the user reviews and sends it. Chat-
   * routed, no engine change.
   */
  const explainFormula = (): void => {
    const formula = selectedCell?.f
    if (!formula || !workbook || !evaluation) return
    const currentSheetName = sheet?.name ?? ''
    const refs: Array<{ sheetName: string; ref: string }> = []
    const seen = new Set<string>()
    const push = (sheetName: string, ref: string): void => {
      if (!sheetName || !ref) return
      const key = `${sheetName}!${ref}`
      if (seen.has(key)) return
      seen.add(key)
      refs.push({ sheetName, ref })
    }
    for (const match of formula.matchAll(/(?:'([^']+)'|([A-Za-z0-9_]+))!([A-Za-z]{1,3}[0-9]{1,7})/g)) {
      push(match[1] ?? match[2] ?? '', match[3] ?? '')
    }
    for (const match of formula.matchAll(/(?<![A-Za-z0-9_!'$])([A-Za-z]{1,3}[0-9]{1,7})(?![A-Za-z0-9_(])/g)) {
      push(currentSheetName, match[1] ?? '')
    }
    const context = refs.slice(0, 12).map(({ sheetName: targetName, ref }) => {
      const target = workbook.sheets.find((candidate) => candidate.name === targetName)
      const value = target ? displayValue(workbook, evaluation, target, ref) : '—'
      const raw = target?.cells[ref]?.f ? ` (${target.cells[ref]?.f})` : ''
      return `- ${targetName}!${ref} = ${value}${raw}`
    })
    const question = [
      `Explain the formula in ${currentSheetName}!${selectedRef}:`,
      '',
      formula,
      '',
      ...(context.length > 0 ? ['Referenced cell values:', ...context] : []),
    ].join('\n')
    setComposer({ goal: question })
  }

  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="sheet-stage">
      <div className="flex flex-wrap items-center gap-2 border-b border-line px-3 py-2">
        <p className="text-xs font-semibold text-foreground" data-testid="sheet-stage-title">{workbook.title}</p>
        <span className="rounded border border-line px-1.5 py-0.5 text-[9px] uppercase tracking-wide text-muted">
          {workbook.stage === 'blueprint' ? 'blueprint staged' : 'ready'}
        </span>
        <span className="ml-auto flex items-center gap-1.5">
          <Button type="button" size="sm" variant="outline" onClick={() => void doExport('xlsx')} disabled={busy} data-testid="sheet-export-xlsx">
            <Download className="size-3.5" aria-hidden /> Export XLSX
          </Button>
          <Button type="button" size="sm" variant="outline" onClick={() => void doExport('csv')} disabled={busy} data-testid="sheet-export-csv">
            <Download className="size-3.5" aria-hidden /> Export CSV
          </Button>
          <Button type="button" size="sm" variant="outline" onClick={() => void addRowOrCol('row')} disabled={busy} data-testid="sheet-add-row">
            <Plus className="size-3.5" aria-hidden /> Row
          </Button>
          <Button type="button" size="sm" variant="outline" onClick={() => void addRowOrCol('col')} disabled={busy} data-testid="sheet-add-col">
            <Plus className="size-3.5" aria-hidden /> Column
          </Button>
          <Button type="button" size="sm" variant="outline" onClick={() => void sortBySelectedColumn()} disabled={busy} data-testid="sheet-sort">
            <ArrowDownAZ className="size-3.5" aria-hidden /> Sort
          </Button>
          <Button type="button" size="sm" variant="outline" onClick={() => void doVerify()} disabled={busy} data-testid="sheet-verify">
            <ShieldCheck className="size-3.5" aria-hidden /> Verify
          </Button>
          <span className="mx-1 h-5 w-px bg-line" aria-hidden />
          <span className="inline-flex overflow-hidden rounded border border-line" role="group" aria-label="canvas view">
            <button
              type="button"
              data-testid="sheet-view-edit"
              aria-pressed={view === 'edit'}
              onClick={() => setView('edit')}
              className={`px-2.5 py-1 text-xs font-medium ${view === 'edit' ? 'bg-primary text-white' : 'bg-surface text-muted hover:text-foreground'}`}
            >
              Edit
            </button>
            <button
              type="button"
              data-testid="sheet-view-preview"
              aria-pressed={view === 'preview'}
              onClick={() => setView('preview')}
              className={`px-2.5 py-1 text-xs font-medium ${view === 'preview' ? 'bg-primary text-white' : 'bg-surface text-muted hover:text-foreground'}`}
            >
              Preview
            </button>
          </span>
        </span>
      </div>

      {view === 'preview' ? (
        <SheetPreviewPane
          preview={preview}
          fetchError={previewFetchError}
          busy={previewBusy}
          activePage={Math.min(previewPage, Math.max(0, (preview?.pages ?? 1) - 1))}
          onPage={setPreviewPage}
          onRender={() => void renderPreview()}
        />
      ) : (
        <>
      <div className="flex items-end gap-1 overflow-x-auto border-b border-line px-2 pt-1" role="tablist" aria-label="sheet tabs">
        {workbook.sheets.map((candidate, index) => (
          <button
            key={candidate.id}
            type="button"
            role="tab"
            aria-selected={index === Math.min(activeSheet, workbook.sheets.length - 1)}
            data-testid={`sheet-tab-${candidate.name}`}
            onClick={() => {
              setActiveSheet(index)
              setSelected({ col: 0, row: 0 })
            }}
            className={cn(
              'rounded-t border border-b-0 px-2.5 py-1 text-xs font-medium',
              index === Math.min(activeSheet, workbook.sheets.length - 1)
                ? 'border-line bg-surface text-foreground'
                : 'border-transparent text-muted hover:text-foreground',
            )}
            style={candidate.tabColor ? { borderTopColor: candidate.tabColor, borderTopWidth: 2 } : undefined}
          >
            {candidate.name}
          </button>
        ))}
      </div>

      <div className="flex items-center gap-2 border-b border-line bg-surface px-2 py-1.5" data-testid="sheet-formula-bar">
        <span className="min-w-10 rounded border border-line bg-surface-base px-1.5 py-0.5 text-center font-mono text-xs text-foreground" data-testid="sheet-selected-ref">
          {selectedRef}
        </span>
        <span className="font-mono text-xs text-muted">fx</span>
        <input
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') void commit(draft)
          }}
          onBlur={() => {
            if (sheet && draft !== (selectedCell?.f ?? (selectedCell?.v === undefined ? '' : String(selectedCell.v)))) void commit(draft)
          }}
          placeholder={selectedCell?.f ? 'formula…' : 'value or =formula…'}
          data-testid="sheet-formula-input"
          className="h-6 min-w-0 flex-1 rounded border border-line bg-surface-base px-2 font-mono text-xs text-foreground outline-none focus:border-primary"
        />
        {selectedCell?.f ? <span className="text-xs text-emerald-300">formula live</span> : null}
        {selectedCell?.f ? (
          <button
            type="button"
            onClick={explainFormula}
            data-testid="sheet-explain-formula"
            title="Put a question about this formula into the chat"
            className="rounded border border-line px-1.5 py-0.5 text-xs text-muted hover:border-primary hover:text-foreground"
          >
            Explain
          </button>
        ) : null}
      </div>

      {note ? <p className="border-b border-line bg-emerald-500/10 px-3 py-1 text-xs text-emerald-200" data-testid="sheet-stage-note">{note}</p> : null}
      {actionError ? <p className="border-b border-line bg-red-500/10 px-3 py-1 text-xs text-red-200" data-testid="sheet-stage-error">Rejected: {actionError}</p> : null}

      {sheet?.kind === 'dashboard' ? (
        <div className="flex items-center gap-1 border-b border-line px-3 py-1" data-testid="sheet-dash-toggle">
          <span className="mr-1 text-xs uppercase tracking-wider text-muted">Dashboard</span>
          <button
            type="button"
            data-testid="sheet-dash-view-canvas"
            aria-pressed={dashView === 'canvas'}
            onClick={() => setDashView('canvas')}
            className={cn('rounded border px-2 py-0.5 text-xs', dashView === 'canvas' ? 'border-primary text-foreground' : 'border-line text-muted')}
          >
            Canvas
          </button>
          <button
            type="button"
            data-testid="sheet-dash-view-grid"
            aria-pressed={dashView === 'grid'}
            onClick={() => setDashView('grid')}
            className={cn('rounded border px-2 py-0.5 text-xs', dashView === 'grid' ? 'border-primary text-foreground' : 'border-line text-muted')}
          >
            Cell grid
          </button>
        </div>
      ) : null}

      {sheet?.kind === 'dashboard' && dashView === 'canvas' && evaluation ? (
        <DashboardCanvas workbook={workbook} sheet={sheet} evaluation={evaluation} />
      ) : (
      <div className="min-h-0 flex-1 overflow-auto" data-testid="sheet-grid-scroll">
        <table className="border-collapse text-xs" data-testid="sheet-grid">
          <thead>
            <tr>
              <th className="sticky left-0 top-0 z-10 border border-line bg-surface px-1.5 py-1 text-muted" />
              {Array.from({ length: bounds.cols }, (_, c) => (
                <th key={c} className="sticky top-0 z-[5] min-w-24 border border-line bg-surface px-1.5 py-1 font-medium text-muted">
                  {indexToCol(c)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {Array.from({ length: bounds.rows }, (_, r) => (
              <tr key={r}>
                <th className="sticky left-0 border border-line bg-surface px-1.5 py-1 font-medium text-muted">{r + 1}</th>
                {Array.from({ length: bounds.cols }, (_, c) => {
                  const ref = formatCellRef(c, r)
                  const cell = sheet?.cells[ref]
                  const isSelected = selected.col === c && selected.row === r
                  const text = sheet && evaluation ? displayValue(workbook, evaluation, sheet, ref) : ''
                  return (
                    <td
                      key={ref}
                      data-testid={`sheet-cell-${ref}`}
                      data-ref={ref}
                      onClick={() => setSelected({ col: c, row: r })}
                      onDoubleClick={() => {
                        setSelected({ col: c, row: r })
                        document.querySelector<HTMLInputElement>('[data-testid="sheet-formula-input"]')?.focus()
                      }}
                      className={cn(
                        'cursor-cell whitespace-nowrap border border-line px-1.5 py-1',
                        typeof cell?.v === 'number' || cell?.f ? 'text-right font-mono' : '',
                        cell?.f ? 'text-emerald-200' : 'text-foreground',
                        cell?.bold ? 'font-bold' : '',
                        isSelected ? 'bg-primary/20 outline outline-2 outline-primary' : 'hover:bg-surface',
                      )}
                      style={cell?.fill ? { backgroundColor: cell.fill } : undefined}
                    >
                      {cell?.f ? <span className="mr-0.5 text-[9px] text-emerald-400">ƒ</span> : null}
                      {text}
                    </td>
                  )
                })}
              </tr>
            ))}
          </tbody>
        </table>
        {bounds.truncated ? (
          <p className="px-3 py-2 text-xs text-muted">The grid shows a portion ({MAX_GRID_ROWS}×{MAX_GRID_COLS}) — the complete file is in workbook/workbook.json and the exports.</p>
        ) : null}
      </div>
      )}
        </>
      )}
    </div>
  )
}

/**
 * Pratinjau: the exported .xlsx rendered by a real engine into page
 * images. It REPLACES the grid while open (Slide-stage idiom): the
 * raster proves charts, pivots, values and layout exactly as the file
 * carries them, but it is not an editor — editing stays in Edit mode.
 * Honesty rule: no engine draws slicer interactivity into a picture
 * (LibreOffice draws a placeholder shape), so slicer clicks remain an
 * Excel-only proof, stated in the caption.
 */
function SheetPreviewPane({
  preview,
  fetchError,
  busy,
  activePage,
  onPage,
  onRender,
}: {
  preview: WorkbookPreviewStatus | null
  fetchError: string | null
  busy: boolean
  activePage: number
  onPage: (page: number) => void
  onRender: () => void
}) {
  const engineLabel = preview?.engineLabel ?? null
  const pageUrls = preview?.pageUrls ?? []
  const showRenderButton = preview?.status !== 'unavailable'
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2 p-3" data-testid="sheet-preview" data-engine={preview?.engine ?? undefined}>
      <div className="flex flex-wrap items-center gap-2">
        <p className="text-xs font-semibold text-foreground" data-testid="sheet-preview-title">
          {engineLabel ? `Preview · ${engineLabel}` : 'Preview'}
        </p>
        {preview?.status === 'stale' ? (
          <span className="rounded border border-amber-400/50 bg-amber-400/10 px-1.5 py-0.5 text-[9px] uppercase tracking-wide text-amber-200" data-testid="sheet-preview-stale">
            usang — workbook berubah
          </span>
        ) : null}
        <span className="ml-auto" />
        {showRenderButton ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={onRender}
            disabled={busy || preview?.status === 'rendering'}
            data-testid="sheet-preview-render"
          >
            <RefreshCw className={`size-3.5 ${preview?.status === 'rendering' ? 'animate-spin' : ''}`} aria-hidden />
            {preview?.status === 'rendering'
              ? 'Rendering…'
              : preview?.status === 'ready' || preview?.status === 'stale'
                ? 'Refresh preview'
                : 'Create preview'}
          </Button>
        ) : null}
      </div>

      {preview?.status === 'ready' && pageUrls.length > 0 ? (
        <div className="flex min-h-0 flex-1 gap-3">
          <div className="flex w-28 shrink-0 flex-col gap-2 overflow-y-auto pr-1" role="list" aria-label="preview page list">
            {pageUrls.map((url, index) => (
              <button
                key={url}
                type="button"
                data-testid={`sheet-preview-thumb-${index}`}
                aria-pressed={index === activePage}
                onClick={() => onPage(index)}
                className={`overflow-hidden rounded border bg-white ${index === activePage ? 'border-primary outline outline-2 outline-primary' : 'border-line'}`}
              >
                <img src={url} alt={`page ${index + 1}`} loading="lazy" className="block w-full" />
                <span className="block bg-surface px-1 py-0.5 text-[9px] text-muted">page {index + 1}</span>
              </button>
            ))}
          </div>
          <div className="min-w-0 flex-1 overflow-auto rounded border border-line bg-white">
            <img
              src={pageUrls[activePage]}
              alt={`page ${activePage + 1}`}
              className="mx-auto block max-w-full"
              data-testid="sheet-preview-image"
            />
          </div>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 items-center justify-center rounded border border-dashed border-line p-6 text-center">
          {fetchError && !preview ? (
            <p className="max-w-md text-xs text-red-300" data-testid="sheet-preview-error">Could not load preview status: {fetchError}</p>
          ) : !preview ? (
            <p className="text-xs text-muted">Checking preview…</p>
          ) : preview.status === 'unavailable' ? (
            <p className="max-w-md text-xs text-muted" data-testid="sheet-preview-unavailable">
              Preview needs Microsoft Excel (Windows) or LibreOffice installed on this computer — neither was detected,
              so nothing can be rendered. The Edit grid still computes values live.
            </p>
          ) : preview.status === 'rendering' ? (
            <p className="flex items-center gap-2 text-xs text-muted" data-testid="sheet-preview-rendering">
              <RefreshCw className="size-4 animate-spin" aria-hidden /> Rendering pages with {engineLabel ?? 'the engine'}…
            </p>
          ) : preview.status === 'stale' ? (
            <p className="max-w-md text-xs text-muted" data-testid="sheet-preview-stale-note">
              The workbook changed since the last render — stale pages are not shown, to avoid misleading you. Press Refresh preview.
            </p>
          ) : preview.status === 'error' ? (
            <p className="max-w-md text-xs text-red-300" data-testid="sheet-preview-error">
              Render gagal{engineLabel ? ` di ${engineLabel}` : ''}: {preview.error ?? 'tidak diketahui'}. Grid Edit tetap berfungsi.
            </p>
          ) : (
            <p className="max-w-md text-xs text-muted" data-testid="sheet-preview-idle">
              No render yet for this workbook state. Press Create preview — the workbook is exported to .xlsx first, then rendered page by page.
            </p>
          )}
        </div>
      )}

      <p className="text-xs leading-relaxed text-muted" data-testid="sheet-preview-caption">
        {engineLabel
          ? `Preview · ${engineLabel}: the exported .xlsx of the current workbook, rendered page by page — real charts & pivots appear exactly as in the file. Slicers show as placeholders in LibreOffice and cannot be clicked in any image; slicer interactivity is only proven in real Excel. Editing stays in Edit mode.`
          : 'Preview renders the exported .xlsx with the real engine (Excel on Windows, or LibreOffice) — charts & pivots look exactly as in the file. Slicers show as placeholders in LibreOffice and cannot be clicked in any image; their interactivity is only proven in Excel.'}
      </p>
    </div>
  )
}

/**
 * The dashboard sheet as a readable canvas: KPI tiles with values
 * computed live by the core evaluator, chart and slicer placements as
 * honest placeholders. A browser canvas cannot draw Excel's native
 * charts — the rendered chart lives in the exported .xlsx (injected
 * by the Go sidecar); here the placeholder names exactly that, the
 * same honesty rule as Slide's editable canvas vs Pratinjau Asli.
 */
function DashboardCanvas({ workbook, sheet, evaluation }: { workbook: WorkbookSpec; sheet: SheetSpec; evaluation: WorkbookEvaluation }) {
  const tiles = [...(sheet.tiles ?? [])].sort((a, b) => {
    const ra = parseCellRef(a.anchor)
    const rb = parseCellRef(b.anchor)
    if (!ra || !rb) return 0
    return ra.row - rb.row || ra.col - rb.col
  })
  const charts = workbook.sheets.flatMap((owner) => (owner.charts ?? []).filter((c) => (c.sheet ?? owner.name) === sheet.name))
  const slicers = sheet.slicers ?? []
  const pivots = sheet.pivots ?? []
  return (
    <div className="min-h-0 flex-1 overflow-auto p-3" data-testid="sheet-dash-canvas">
      {tiles.length > 0 ? (
        <div className="flex flex-wrap gap-2" data-testid="sheet-dash-tiles">
          {tiles.map((tile) => {
            const refs = tileRefs(tile)
            const value = refs ? displayValue(workbook, evaluation, sheet, refs.valueRef) : '—'
            return (
              <div key={tile.id} className="w-52 overflow-hidden rounded border border-line bg-surface" data-testid={`sheet-tile-${tile.id}`}>
                <p className="px-2 py-1 text-xs font-semibold uppercase tracking-wide text-white" style={{ backgroundColor: tile.accent ?? 'var(--color-primary)' }}>
                  {tile.label}
                </p>
                <p className="px-2 pt-1.5 text-base font-bold text-foreground" data-testid={`sheet-tile-value-${tile.id}`}>{value}</p>
                <p className="truncate px-2 pb-1.5 font-mono text-[9px] text-emerald-300/80">{tile.formula}</p>
              </div>
            )
          })}
        </div>
      ) : (
        <p className="text-xs text-muted">No KPI cards on this dashboard yet — ask via the chat, e.g. “add a total revenue KPI”.</p>
      )}

      {charts.length > 0 ? (
        <div className="mt-3" data-testid="sheet-dash-charts">
          <p className="text-xs font-semibold uppercase tracking-wider text-muted">Chart native ({charts.length})</p>
          <div className="mt-1 flex flex-wrap gap-2">
            {charts.map((chart) => (
              <div key={chart.id} className="flex h-28 flex-col justify-between rounded border border-dashed border-line bg-surface-base p-2" style={{ width: Math.min(chart.width ?? 460, 560) }} data-testid={`sheet-chart-${chart.id}`}>
                <p className="text-xs font-medium text-foreground">{chart.title ?? `Chart ${chart.type}`}</p>
                <p className="font-mono text-[9px] text-muted">{chart.type} · {chart.range} @ {chart.anchor}</p>
                <p className="text-[9px] text-muted">Rendered as a native chart in the exported .xlsx — this canvas is a placeholder, not a chart.</p>
              </div>
            ))}
          </div>
        </div>
      ) : null}

      {slicers.length > 0 ? (
        <div className="mt-3" data-testid="sheet-dash-slicers">
          <p className="text-xs font-semibold uppercase tracking-wider text-muted">Slicer ({slicers.length})</p>
          <div className="mt-1 flex flex-wrap gap-1.5">
            {slicers.map((slicer) => (
              <span key={slicer.id} className="rounded border border-line bg-surface px-2 py-1 text-xs text-foreground" data-testid={`sheet-slicer-${slicer.id}`}>
                {slicer.field}
                <span className="ml-1 text-muted">{slicer.kind === 'timeline' ? 'timeline → date slicer on export' : 'active in the exported file (Excel)'}</span>
              </span>
            ))}
          </div>
        </div>
      ) : null}

      {pivots.length > 0 ? (
        <p className="mt-3 text-xs text-muted" data-testid="sheet-dash-pivots">
          Supporting native pivots: {pivots.map((p) => `${p.rows.join(' × ')} → sheet ${p.target}`).join(' · ')} (refresh when the file opens; no macros).
        </p>
      ) : null}
    </div>
  )
}
