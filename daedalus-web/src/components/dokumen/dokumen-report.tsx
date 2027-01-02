import { useState } from 'react'
import { Download, FileDown } from 'lucide-react'
import { Panel } from '../common/panel'
import { Button } from '../ui/button'
import { api } from '../../api/client'
import { useDokumen, decisionClass, decisionLabel } from './useDokumen'
import { useDaedalusStore } from '../../state/taskStore'
import { cn } from '../../lib/utils'

/**
 * Panel Laporan (right column): the deterministic verdict per record,
 * what the export gate holds back and why, and the export buttons.
 * Nothing here is model prose — every number is counted from
 * document.json, and held-back records are named, never silently mixed
 * into an export (design honesty rule 10c).
 */
export function DokumenReportPanel() {
  const { document, root, refresh } = useDokumen()
  const setDokumenFocus = useDaedalusStore((state) => state.setDokumenFocus)
  const [busy, setBusy] = useState<string | null>(null)
  const [note, setNote] = useState<string | null>(null)

  const doc = document
  const records = doc?.records ?? []
  const autoClear = records.filter((r) => r.decision === 'auto-clear').length
  const flagged = records.filter((r) => r.decision === 'flag')
  const escalated = records.filter((r) => r.decision === 'escalate')
  const verified = records.filter(
    (r) => r.decision === 'auto-clear' || Object.values(r.fields).every((f) => f.status === 'auto' || f.status === 'corrected'),
  ).length
  const heldBack = records.length - verified

  const run = async (label: string, fn: () => Promise<{ result: { recordCount: number; heldBack: number; path: string } }>): Promise<void> => {
    if (busy) return
    setBusy(label)
    setNote(null)
    try {
      const { result } = await fn()
      setNote(`${label}: ${result.recordCount} exported${result.heldBack > 0 ? `, ${result.heldBack} held back` : ''} → ${result.path.split('/').pop()} (downloading)`)
      // The export file also downloads to the browser, not only into
      // the workspace (UAT A2). Anchor click on the attachment URL.
      const a = globalThis.document.createElement('a')
      a.href = api.dokumenExportDownloadUrl(root, result.path)
      a.download = result.path.split('/').pop() ?? 'export'
      globalThis.document.body.appendChild(a)
      a.click()
      a.remove()
      refresh()
    } catch (err) {
      setNote(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(null)
    }
  }

  return (
    <Panel title="Report panel" data-testid="dokumen-report-panel">
      {!doc ? (
        <p className="px-1 py-1 text-xs text-muted">No document yet — extraction decision reports appear here.</p>
      ) : doc.kind === 'extract' ? (
        <div className="flex flex-col gap-2 px-1 py-1">
          <div className="grid grid-cols-3 gap-1 text-center" data-testid="dokumen-decision-counts">
            <div className="rounded border border-emerald-500/40 bg-emerald-500/10 px-1 py-1">
              <p className="text-sm font-bold">{autoClear}</p>
              <p className="text-[9px] uppercase">auto-clear</p>
            </div>
            <div className="rounded border border-amber-500/40 bg-amber-500/10 px-1 py-1">
              <p className="text-sm font-bold">{flagged.length}</p>
              <p className="text-[9px] uppercase">flagged</p>
            </div>
            <div className="rounded border border-rose-500/40 bg-rose-500/10 px-1 py-1">
              <p className="text-sm font-bold">{escalated.length}</p>
              <p className="text-[9px] uppercase">escalated</p>
            </div>
          </div>
          <p className="text-xs text-muted">
            {verified} of {records.length} records verified
            {heldBack > 0 ? ` — ${heldBack} held back from export until reviewed/corrected on the canvas.` : ' — all ready to export.'}
          </p>
          {[...flagged, ...escalated].length > 0 ? (
            <ul className="flex flex-col gap-1" data-testid="dokumen-held-list">
              {[...flagged, ...escalated].map((record) => {
                const reasons = [
                  ...record.checks.filter((c) => !c.passed).map((c) => c.detail),
                  ...Object.entries(record.fields)
                    .filter(([, f]) => f.status === 'flagged' || f.status === 'escalated')
                    .map(([name, f]) => `${name}: ${f.note ?? f.status}`),
                ]
                const focusField =
                  Object.entries(record.fields).find(([, f]) => f.status === 'flagged' || f.status === 'escalated')?.[0] ??
                  Object.keys(record.fields)[0]
                return (
                  <li key={record.id}>
                    <button
                      type="button"
                      data-testid={`dokumen-held-${record.id}`}
                      className="w-full rounded border border-line bg-surface px-1.5 py-1 text-left text-xs transition-colors hover:border-primary"
                      title="Click to focus the problem cell on the canvas"
                      onClick={() => {
                        if (!focusField) return
                        setDokumenFocus({
                          recordId: record.id,
                          field: focusField,
                          sourceId: record.sourceId,
                          page: record.page ?? 1,
                        })
                        try {
                          // Best-effort: scroll is unavailable in some
                          // environments (e.g. jsdom); the focus state
                          // above is what the canvas actually reacts to.
                          globalThis.document
                            .querySelector(`[data-testid="dokumen-cell-${record.id}-${focusField}"]`)
                            ?.scrollIntoView({ behavior: 'smooth', block: 'center' })
                        } catch {
                          /* ignore */
                        }
                      }}
                    >
                      <span className={cn('mr-1 inline-block rounded border px-1 py-0.5 text-[9px] font-semibold uppercase', decisionClass(record.decision))}>
                        {decisionLabel(record.decision)}
                      </span>
                      <span className="font-medium">{doc.sources.find((s) => s.id === record.sourceId)?.filename ?? record.sourceId}</span>
                      {reasons.slice(0, 2).map((reason, i) => (
                        <span key={i} className="block text-muted">{reason}</span>
                      ))}
                    </button>
                  </li>
                )
              })}
            </ul>
          ) : null}
          <div className="flex flex-wrap gap-1.5">
            {(['json', 'csv', 'xlsx'] as const).map((format) => (
              <Button key={format} size="sm" variant="ghost" disabled={busy !== null || records.length === 0} onClick={() => void run(`Export ${format.toUpperCase()}`, () => api.dokumenExportData(root, format))} data-testid={`dokumen-export-${format}`}>
                <Download className="size-3.5" aria-hidden /> {format.toUpperCase()}
              </Button>
            ))}
          </div>
          {doc.schema?.approved && records.length === 0 && doc.sources.some((s) => s.status === 'parsed') ? (
            <p className="rounded border border-amber-500/40 bg-amber-500/10 px-2 py-1 text-xs" data-testid="dokumen-extract-empty-warning" role="alert">
              Warning: extraction finished with 0 records. Nothing was extracted — check the sources and schema, or switch to Compose if you meant to write a document.
            </p>
          ) : null}
          <ExportHistory document={doc} root={root} />
          {note ? <p className="text-xs text-muted">{note}</p> : null}
        </div>
      ) : (
        <div className="flex flex-col gap-2 px-1 py-1">
          <p className="text-xs text-muted">
            {doc.sections.filter((s) => s.status === 'drafted').length} sections written
            {doc.sections.some((s) => s.status === 'critic-flagged') ? `, ${doc.sections.filter((s) => s.status === 'critic-flagged').length} critic-flagged (review before export)` : ''}
            {Object.keys(doc.citations).length > 0 ? `, ${Object.keys(doc.citations).length} citations recorded` : ''}.
          </p>
          <div className="flex flex-wrap gap-1.5">
            <Button size="sm" variant="ghost" disabled={busy !== null || doc.sections.length === 0} onClick={() => void run('Export DOCX', () => api.dokumenExportDocument(root, 'docx'))} data-testid="dokumen-export-docx">
              <FileDown className="size-3.5" aria-hidden /> DOCX
            </Button>
            <Button size="sm" variant="ghost" disabled={busy !== null || doc.sections.length === 0} onClick={() => void run('Export PDF', () => api.dokumenExportDocument(root, 'pdf'))} data-testid="dokumen-export-pdf">
              <FileDown className="size-3.5" aria-hidden /> PDF
            </Button>
          </div>
          <ExportHistory document={doc} root={root} />
          {note ? <p className="text-xs text-muted">{note}</p> : null}
        </div>
      )}
    </Panel>
  )
}

function ExportHistory({ document, root }: { document: NonNullable<ReturnType<typeof useDokumen>['document']>; root: string }) {
  if (document.exports.length === 0) return null
  return (
    <div>
      <p className="mb-1 text-xs font-semibold uppercase tracking-wider text-muted">Export history</p>
      <ul className="flex flex-col gap-0.5" data-testid="dokumen-export-history">
        {[...document.exports].reverse().slice(0, 6).map((exp, i) => (
          <li key={i} className="truncate text-xs text-muted">
            <span className="font-mono uppercase">{exp.format}</span> — {exp.recordCount} records{exp.heldBack > 0 ? `, ${exp.heldBack} held back` : ''} ·{' '}
            <a className="font-mono text-primary underline" href={api.dokumenExportDownloadUrl(root, exp.path)} download data-testid="dokumen-export-download-link">
              {exp.path.split('/').pop()}
            </a>
          </li>
        ))}
      </ul>
    </div>
  )
}
