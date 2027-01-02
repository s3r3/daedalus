import { useCallback, useEffect, useRef, useState } from 'react'
import { Check, Trash2, Upload } from 'lucide-react'
import { Panel } from '../common/panel'
import { api, type PptTemplateInfo, type PptTemplatePageInfo } from '../../api/client'
import { useDaedalusStore } from '../../state/taskStore'
import { useDeck } from './useDeck'
import { cn } from '../../lib/utils'

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Mirrors core MAX_PPTX_TEMPLATE_BYTES — the panel refuses oversize files before spending an upload on them. */
const MAX_PPT_TEMPLATE_BYTES = 100 * 1024 * 1024

function formatMb(bytes: number): string {
  return (bytes / (1024 * 1024)).toFixed(1).replace('.', ',')
}

const PAGE_KIND_LABEL: Record<PptTemplatePageInfo['kind'], string> = {
  cover: 'cover',
  toc: 'contents',
  section: 'divider',
  content: 'content',
  closing: 'closing',
}

/** "6 halaman: sampul · daftar isi · pemisah · isi ×2 · penutup" — what designs one click will pour words into. */
function pageSummary(template: PptTemplateInfo): string | null {
  if (!template.pages || template.pages.length === 0) return null
  const counts = new Map<PptTemplatePageInfo['kind'], number>()
  for (const page of template.pages) counts.set(page.kind, (counts.get(page.kind) ?? 0) + 1)
  const parts = (Object.keys(PAGE_KIND_LABEL) as Array<PptTemplatePageInfo['kind']>)
    .filter((kind) => counts.has(kind))
    .map((kind) => {
      const count = counts.get(kind)!
      return count > 1 ? `${PAGE_KIND_LABEL[kind]} ×${count}` : PAGE_KIND_LABEL[kind]
    })
  return `${template.pages.length} pages: ${parts.join(' · ')}`
}

/**
 * "Template impor" panel (Slide domain, under the Warna & Font panel):
 * a downloaded .pptx is uploaded once and its design is extracted by
 * core into a reusable template stored in this workspace — the theme
 * skin (palette, fonts, master background) AND the file's parsed slide
 * designs (pages). Clicking one selects it: generation then pours the
 * outline into those page designs and only the words change — font,
 * color, and layout all come from the template. Templates imported
 * before page parsing existed carry no pages and keep the v1 skin
 * behavior (palette/fonts over the 50 Daedalus layouts). Templates
 * imported before the kept-source (v3) export existed have pages but
 * no source file (`hasSource: false`): exports approximate their
 * design and the export result says so — the card badges them
 * "versi lama" rather than letting the gap stay silent, and uploading
 * the same file again upgrades the record in place. The bundled
 * five stay the default: importing never changes a deck until a
 * template is clicked.
 */
export function SlidePptTemplatesPanel() {
  const { deck, root } = useDeck()
  const bumpWorkspaceRevision = useDaedalusStore((state) => state.bumpWorkspaceRevision)
  const setSlideOptions = useDaedalusStore((state) => state.setSlideOptions)
  const pendingCustomId = useDaedalusStore((state) => state.slideOptions.customTemplateId)
  const [templates, setTemplates] = useState<PptTemplateInfo[]>([])
  const [error, setError] = useState<string | null>(null)
  const [note, setNote] = useState<string | null>(null)
  const [uploading, setUploading] = useState(false)
  const [busyId, setBusyId] = useState<string | null>(null)
  const fileRef = useRef<HTMLInputElement | null>(null)

  const load = useCallback(async (): Promise<void> => {
    if (!root) {
      setTemplates([])
      return
    }
    try {
      const { templates: list } = await api.pptTemplates(root)
      setTemplates(list)
    } catch (loadError: unknown) {
      setError(messageOf(loadError))
    }
  }, [root])

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- effect fetches external data; the loader sets loading/reset state before its first await
    void load()
  }, [load])

  const onUpload = async (file: File | undefined): Promise<void> => {
    if (!file || !root) return
    if (file.size > MAX_PPT_TEMPLATE_BYTES) {
      setNote(null)
      setError(`File is ${formatMb(file.size)} MB — over the ${Math.round(MAX_PPT_TEMPLATE_BYTES / (1024 * 1024))} MB limit`)
      if (fileRef.current) fileRef.current.value = ''
      return
    }
    setUploading(true)
    setError(null)
    setNote(null)
    try {
      const { template } = await api.pptTemplateUpload(root, file)
      await load()
      const pages = template.pages?.length ?? 0
      setNote(
        pages > 0
          ? `Template "${template.name}" saved (${pages} page designs read) — click to use it.`
          : `Template "${template.name}" saved — click to apply it to the deck.`,
      )
    } catch (uploadError: unknown) {
      setError(messageOf(uploadError))
    } finally {
      setUploading(false)
      if (fileRef.current) fileRef.current.value = ''
    }
  }

  const apply = async (template: PptTemplateInfo): Promise<void> => {
    setError(null)
    setNote(null)
    // One design source at a time: this pick retires any bundled pending
    // pick, and rides the next task when no deck is open yet.
    setSlideOptions({ customTemplateId: template.id, templateId: null })
    if (!deck || !root) {
      setNote(
        template.pages && template.pages.length > 0
          ? `Template "${template.name}" selected for the next deck — write the prompt: font, color, and page layouts come from the template; the AI only changes the words.`
          : `Template "${template.name}" selected for the next deck — its palette and fonts are used; re-import the file so its page designs are read too.`,
      )
      return
    }
    setBusyId(template.id)
    try {
      await api.deckTheme(root, { custom_template_id: template.id })
      bumpWorkspaceRevision()
    } catch (applyError: unknown) {
      setError(messageOf(applyError))
    } finally {
      setBusyId(null)
    }
  }

  const remove = async (template: PptTemplateInfo): Promise<void> => {
    if (!root) return
    setBusyId(template.id)
    setError(null)
    setNote(null)
    try {
      await api.pptTemplateDelete(root, template.id)
      if (pendingCustomId === template.id) setSlideOptions({ customTemplateId: null })
      await load()
      setNote(`Template "${template.name}" deleted. Decks already using its design are unchanged.`)
    } catch (deleteError: unknown) {
      setError(messageOf(deleteError))
    } finally {
      setBusyId(null)
    }
  }

  const activeId = deck?.theme.customTemplateId ?? pendingCustomId

  return (
    <Panel
      title="Imported templates"
      data-testid="slide-ppt-templates"
      action={
        <>
          <input
            ref={fileRef}
            type="file"
            accept=".pptx,application/vnd.openxmlformats-officedocument.presentationml.presentation"
            className="hidden"
            data-testid="slide-ppt-template-file"
            onChange={(event) => void onUpload(event.target.files?.[0])}
          />
          <button
            type="button"
            data-testid="slide-ppt-template-upload"
            disabled={!root || uploading}
            onClick={() => fileRef.current?.click()}
            className="flex items-center gap-1 rounded border border-line px-1.5 py-0.5 text-xs text-muted transition-colors hover:border-primary hover:text-foreground disabled:opacity-50"
          >
            <Upload className="size-3" aria-hidden />
            {uploading ? 'Uploading…' : 'Upload .pptx'}
          </button>
        </>
      }
    >
      {error ? <p className="px-1 py-1 text-xs text-muted">{error}</p> : null}
      {note ? (
        <p className="px-1 py-1 text-xs text-muted" data-testid="slide-ppt-template-note">
          {note}
        </p>
      ) : null}
      {templates.length === 0 && !error ? (
        <p className="px-1 py-1 text-xs text-muted">
          No imported templates yet. Upload a .pptx file — its page designs (cover, content, closing) become the template: the next generation pours words into that design.
        </p>
      ) : null}
      <div className="flex flex-col gap-1.5">
        {templates.map((template) => {
          const active = template.id === activeId
          return (
            <div
              key={template.id}
              className={cn(
                'flex w-full items-start gap-2 rounded border px-2 py-1.5 text-left transition-colors',
                active ? 'border-primary bg-surface-raised' : 'border-line hover:border-primary',
              )}
            >
              <button
                type="button"
                data-testid={`slide-ppt-template-${template.id}`}
                aria-pressed={active}
                disabled={busyId !== null}
                onClick={() => void apply(template)}
                className="flex min-w-0 flex-1 items-start gap-2 text-left"
              >
                {template.backgroundImageFile && root ? (
                  <img
                    src={api.pptTemplateBackgroundUrl(root, template.id)}
                    alt=""
                    aria-hidden
                    className="mt-0.5 size-6 shrink-0 rounded border border-line object-cover"
                  />
                ) : (
                  <span className="mt-0.5 flex shrink-0 gap-1" aria-hidden>
                    {[template.theme.background, template.theme.accent, template.theme.text].map((color, i) => (
                      <span key={i} className="size-3 rounded-full border border-line" style={{ backgroundColor: color ?? 'transparent' }} />
                    ))}
                  </span>
                )}
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-1 text-xs font-medium text-foreground">
                    <span className="truncate">{template.name}</span>
                    {active ? <Check className="size-3 shrink-0 text-primary" aria-hidden /> : null}
                  </span>
                  <span className="block truncate text-xs text-muted">
                    {template.theme.headingFont ?? 'Arial'} / {template.theme.bodyFont ?? 'Arial'}
                    {template.slideSize ? ` · ${template.slideSize.label}` : ''}
                    {template.backgroundImageFile ? ' · image background' : ''}
                  </span>
                  {pageSummary(template) ? (
                    <span className="block text-xs text-muted" data-testid={`slide-ppt-template-pages-${template.id}`}>
                      {pageSummary(template)}
                    </span>
                  ) : (
                    <span className="block text-xs text-muted">Re-import to use its page designs</span>
                  )}
                  {template.pages && template.pages.length > 0 && template.hasSource === false ? (
                    <span className="block text-xs font-medium text-warning" data-testid={`slide-ppt-template-legacy-${template.id}`}>
                      legacy version — re-import for the full design
                    </span>
                  ) : null}
                </span>
              </button>
              <button
                type="button"
                data-testid={`slide-ppt-template-delete-${template.id}`}
                aria-label={`Delete template ${template.name}`}
                disabled={busyId !== null}
                onClick={() => void remove(template)}
                className="mt-0.5 shrink-0 rounded p-0.5 text-muted transition-colors hover:text-foreground disabled:opacity-50"
              >
                <Trash2 className="size-3.5" aria-hidden />
              </button>
            </div>
          )
        })}
      </div>
      <p className="px-1 pt-1.5 text-xs text-muted">
        Using a PPT template: font, color, and page layouts follow the template — the AI only changes the words. Image slots are not filled by AI: click an image placeholder on the canvas (Edit mode) to replace it. The exported .pptx keeps every template design element (vector shapes, charts, tables) exactly as authored; the canvas view is only an approximation. Templates marked “legacy version” export with an approximate redraw — re-import the same .pptx so its design elements stay intact. Built-in templates and Color &amp; Font above remain options without importing.
      </p>
    </Panel>
  )
}
