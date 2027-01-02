import { useState } from 'react'
import { FileText, X } from 'lucide-react'
import { useDaedalusStore } from '../../state/taskStore'
import { cn } from '../../lib/utils'

/**
 * Dokumen composer controls: the Ekstrak|Susun sub-mode is an explicit
 * switch here (never an ask_user question), picked sources ride along
 * as chips, and a DOCX picked for re-layout in the workspace panel
 * shows as the Tata Ulang target. Ask/Manual/Auto/Plan do not exist in
 * this domain — this row replaces the mode picker, like Slide's.
 */
export function DokumenComposerControls() {
  const dokumenOptions = useDaedalusStore((state) => state.dokumenOptions)
  const setDokumenOptions = useDaedalusStore((state) => state.setDokumenOptions)
  const [tataUlangHint, setTataUlangHint] = useState(false)

  const removeSource = (path: string): void => {
    setDokumenOptions({ sources: dokumenOptions.sources.filter((s) => s !== path) })
  }

  const pickTataUlangTarget = (): void => {
    if (dokumenOptions.docxPath) return
    setTataUlangHint(true)
    document.querySelector('[data-testid="dokumen-workspace"]')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
  }

  return (
    <>
      <span
        className="inline-flex items-center rounded border border-primary px-1.5 py-0.5 text-xs font-semibold uppercase tracking-wide text-primary"
        data-testid="dokumen-mode-badge"
      >
        Document
      </span>
      <div className="flex overflow-hidden rounded border border-line" role="group" aria-label="document sub-mode">
        {(['ekstrak', 'susun'] as const).map((subMode) => (
          <button
            key={subMode}
            type="button"
            data-testid={`dokumen-submode-${subMode}`}
            aria-pressed={dokumenOptions.subMode === subMode}
            onClick={() => {
              setDokumenOptions({ subMode })
              setTataUlangHint(false)
            }}
            className={cn(
              'px-2 py-0.5 text-xs font-semibold capitalize transition-colors',
              dokumenOptions.subMode === subMode ? 'bg-primary text-on-primary' : 'text-muted hover:text-foreground',
            )}
          >
            {subMode === 'ekstrak' ? 'extract' : 'compose'}
          </button>
        ))}
        <button
          type="button"
          data-testid="dokumen-submode-tata-ulang"
          aria-pressed={dokumenOptions.docxPath !== null}
          onClick={pickTataUlangTarget}
          title={dokumenOptions.docxPath ? `Restyle target: ${dokumenOptions.docxPath.split('/').pop()}` : 'Pick a .docx file from the Workspace panel as the restyle target'}
          className={cn(
            'px-2 py-0.5 text-xs font-semibold capitalize transition-colors',
            dokumenOptions.docxPath !== null ? 'bg-primary text-on-primary' : 'text-muted hover:text-foreground',
          )}
        >
          restyle
        </button>
      </div>
      {tataUlangHint && !dokumenOptions.docxPath ? (
        <span className="text-xs text-muted" data-testid="dokumen-tata-ulang-hint">
          Pick a .docx file in the Workspace panel, press its <strong>Restyle</strong> button, then write the instructions here.
        </span>
      ) : null}
      {dokumenOptions.docxPath ? (
        <span className="inline-flex items-center gap-1 rounded border border-line bg-surface px-1.5 py-0.5 text-xs" data-testid="dokumen-docx-target">
          <FileText className="size-3" aria-hidden />
          Restyle: <span className="font-medium">{dokumenOptions.docxPath}</span>
          <button type="button" aria-label="Cancel restyle" onClick={() => setDokumenOptions({ docxPath: null })} className="text-muted hover:text-foreground">
            <X className="size-3" aria-hidden />
          </button>
        </span>
      ) : null}
      {dokumenOptions.sources.map((path) => (
        <span key={path} className="inline-flex items-center gap-1 rounded border border-line bg-surface px-1.5 py-0.5 text-xs" data-testid="dokumen-source-chip">
          <FileText className="size-3" aria-hidden />
          {path.split('/').pop()}
          <button type="button" aria-label={`Remove ${path.split('/').pop()}`} onClick={() => removeSource(path)} className="text-muted hover:text-foreground">
            <X className="size-3" aria-hidden />
          </button>
        </span>
      ))}
      <span className="text-xs text-muted">
        {dokumenOptions.subMode === 'ekstrak'
          ? 'Pick files from the Workspace panel, then write the goal — a schema is proposed first, extraction starts from the Extract button in the Schema panel.'
          : dokumenOptions.docxPath
            ? 'Write the restyle instructions (margins, font, spacing) — changes are proposed first, applied from the Apply button.'
            : 'Write the document topic/goal — an outline is proposed first, writing starts from the Compose button in the Outline panel.'}
      </span>
    </>
  )
}
