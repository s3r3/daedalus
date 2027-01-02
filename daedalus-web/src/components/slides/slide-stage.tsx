import { useCallback, useEffect, useRef, useState, type ChangeEvent } from 'react'
import { ChevronDown, ChevronLeft, ChevronRight, FileDown, Pencil, Presentation, RefreshCw } from 'lucide-react'
import type { BlockPosition, Slide } from '@daedalus/core'
import { getLayout } from '@daedalus/core/slides/layouts'
import { Button } from '../ui/button'
import { Badge } from '../ui/badge'
import { api, type BuiltinTemplateInfo, type DeckExportResult, type DeckPreviewStatus, type PptTemplateInfo, type PptTemplatePageInfo } from '../../api/client'
import { useDaedalusStore } from '../../state/taskStore'
import { useDeck } from './useDeck'
import { SlideRenderer } from './slide-renderer'
import { SlideEditor } from './slide-editor'

/**
 * Slide canvas (domain Slide): the deck rendered on a 16:9 stage with a
 * filmstrip underneath. The deck itself lives in the workspace
 * (`deck/deck.json`) and is produced through chat like any other artifact;
 * the Edit toggle opens the in-canvas editor and Export runs core's
 * native PPTX exporter — the canvas is a working surface, not a preview.
 */
/** The deck's design source, named for the export picker: built-in name, imported id, or null (Warna & Font only). */
function deckDesignName(deck: NonNullable<ReturnType<typeof useDeck>['deck']>, builtins: BuiltinTemplateInfo[]): string | null {
  if (deck.theme.customTemplateId) return `imported: ${deck.theme.customTemplateId}`
  if (deck.theme.designId) return builtins.find((template) => template.id === deck.theme.designId)?.name ?? deck.theme.designId
  return null
}

export function SlideStage() {
  const { deck, loading, error, refresh, slide, slideCount, safeIndex, root } = useDeck()
  const setSlideIndex = useDaedalusStore((state) => state.setSlideIndex)
  const bumpWorkspaceRevision = useDaedalusStore((state) => state.bumpWorkspaceRevision)
  const [editing, setEditing] = useState(false)
  // Edit (canvas, approximated, fully interactive) vs Pratinjau Asli
  // (the render engine's own raster of the exported .pptx — faithful,
  // not editable). The preview renders on demand, never per edit.
  const [view, setView] = useState<'edit' | 'preview'>('edit')
  const [preview, setPreview] = useState<DeckPreviewStatus | null>(null)
  const [previewFetchError, setPreviewFetchError] = useState<string | null>(null)
  const [previewBusy, setPreviewBusy] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [exported, setExported] = useState<DeckExportResult | null>(null)
  const [exportError, setExportError] = useState<string | null>(null)

  const go = (index: number): void => setSlideIndex(Math.min(Math.max(0, index), Math.max(0, slideCount - 1)))

  const refreshPreview = useCallback(async (): Promise<void> => {
    if (!root) return
    try {
      setPreview(await api.deckPreview(root))
      setPreviewFetchError(null)
    } catch (fetchError: unknown) {
      setPreviewFetchError(fetchError instanceof Error ? fetchError.message : String(fetchError))
    }
  }, [root])

  // Entering Pratinjau Asli (or a deck change while it is open)
  // re-reads the render status; the render itself only starts from the
  // button, so plain editing never triggers the renderer.
  const deckSignature = deck ? `${deck.id}:${deck.slides.length}:${deck.title}` : ''
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- effect fetches external data; the loader sets loading/reset state before its first await
    if (view === 'preview' && root && deck) void refreshPreview()
  }, [view, root, deckSignature, refreshPreview, deck])

  // While the engine renders, poll the status until it settles.
  useEffect(() => {
    if (view !== 'preview' || preview?.status !== 'rendering') return
    const timer = setInterval(() => void refreshPreview(), 1200)
    return () => clearInterval(timer)
  }, [view, preview?.status, refreshPreview])

  // The engine the server selected for this machine, named in the
  // preview copy (null before detection / when unavailable).
  const previewEngineLabel =
    preview?.engine === 'powerpoint' ? 'PowerPoint' : preview?.engine === 'libreoffice' ? 'LibreOffice' : 'LibreOffice or PowerPoint'

  const renderPreview = async (): Promise<void> => {
    if (!root) return
    setPreviewBusy(true)
    try {
      setPreview(await api.deckPreviewRender(root))
      setPreviewFetchError(null)
    } catch (renderError: unknown) {
      setPreviewFetchError(renderError instanceof Error ? renderError.message : String(renderError))
    } finally {
      setPreviewBusy(false)
    }
  }

  // Imported PPT templates of this workspace: a templateRef slide's page
  // design (background + slots) comes from here, resolved per slide.
  const [pptTemplates, setPptTemplates] = useState<PptTemplateInfo[]>([])
  const [builtinTemplates, setBuiltinTemplates] = useState<BuiltinTemplateInfo[]>([])
  const [exportMenuOpen, setExportMenuOpen] = useState(false)
  const customTemplateId = deck?.theme.customTemplateId
  useEffect(() => {
    let cancelled = false
    api
      .builtinTemplates()
      .then(({ templates }) => {
        if (!cancelled) setBuiltinTemplates(templates)
      })
      .catch(() => {
        if (!cancelled) setBuiltinTemplates([])
      })
    return () => {
      cancelled = true
    }
  }, [])
  useEffect(() => {
    if (!root) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- reset of local UI state when the input identity changes; deriving it would require remounting this stateful subtree via key
      setPptTemplates([])
      return
    }
    let cancelled = false
    api
      .pptTemplates(root)
      .then(({ templates }) => {
        if (!cancelled) setPptTemplates(templates)
      })
      .catch(() => {
        if (!cancelled) setPptTemplates([])
      })
    return () => {
      cancelled = true
    }
  }, [root, customTemplateId])

  const templateSlideFor = (entry: Slide): { page: PptTemplatePageInfo; assetSrc: (file: string) => string } | undefined => {
    if (!entry.templateRef || !root) return undefined
    const ref = entry.templateRef
    const page = pptTemplates.find((template) => template.id === ref.templateId)?.pages?.[ref.page]
    if (!page) return undefined
    return { page, assetSrc: (file: string) => api.pptTemplateAssetUrl(root, ref.templateId, file) }
  }

  const onDeckChanged = (): void => {
    refresh()
    bumpWorkspaceRevision()
  }

  const [dragError, setDragError] = useState<string | null>(null)

  // A finished canvas drag persists the slide's whole position map
  // through the same core-gated update endpoint as form edits; the deck
  // refresh then re-renders from disk, so what the user sees after the
  // drop is exactly what was stored (and what the exporter will draw).
  const persistPositions = async (slideId: string, positions: Record<string, BlockPosition>): Promise<void> => {
    if (!root) return
    setDragError(null)
    try {
      await api.deckUpdateSlide(root, slideId, { positions })
      onDeckChanged()
    } catch (dragErr: unknown) {
      setDragError(`Positions not saved: ${dragErr instanceof Error ? dragErr.message : String(dragErr)}`)
    }
  }

  // Clickable image placeholders (Edit mode): a placeholder click opens
  // the file picker; the picked file is saved under deck/assets/ by the
  // deck-scoped upload endpoint, then the slide's content references
  // the stored name through the same validateDeck-gated update endpoint
  // as every other edit — so the canvas, a reload, and the PPTX export
  // all show the real image, and an invalid reference can never land.
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const pendingImageBlock = useRef<string | null>(null)
  const [uploadingImage, setUploadingImage] = useState(false)
  const [uploadError, setUploadError] = useState<string | null>(null)

  const resolveImageSrc = root ? (name: string): string | undefined => (name ? api.deckAssetUrl(root, name) : undefined) : undefined

  const handleImagePick = (blockKey: string): void => {
    pendingImageBlock.current = blockKey
    fileInputRef.current?.click()
  }

  const onImageFileChosen = async (event: ChangeEvent<HTMLInputElement>): Promise<void> => {
    const file = event.target.files?.[0]
    event.target.value = ''
    const blockKey = pendingImageBlock.current
    pendingImageBlock.current = null
    if (!file || !root || !slide || !blockKey) return
    setUploadingImage(true)
    setUploadError(null)
    try {
      const uploaded = await api.deckUploadAsset(root, file)
      const content: Record<string, unknown> = {}
      if (slide.templateRef) {
        // Template slide: the picked image is recorded under its slot
        // key in the same slots map the words live in (strings for both
        // kinds); the server merge keeps every other slot untouched.
        const currentSlots =
          slide.content.slots && typeof slide.content.slots === 'object' && !Array.isArray(slide.content.slots)
            ? (slide.content.slots as Record<string, unknown>)
            : {}
        content.slots = { ...currentSlots, [blockKey]: uploaded.name }
      } else if (slide.layout === 'mosaic') {
        const tileIndex = Number(/^tile-(\d+)$/.exec(blockKey)?.[1] ?? -1)
        const tiles = Array.isArray(slide.content.tiles) ? [...(slide.content.tiles as Array<Record<string, unknown>>)] : []
        if (tileIndex < 0 || tileIndex >= tiles.length) throw new Error(`Blok gambar tidak dikenal: ${blockKey}`)
        tiles[tileIndex] = { ...tiles[tileIndex], image: uploaded.name }
        content.tiles = tiles
      } else {
        content.image = uploaded.name
      }
      await api.deckUpdateSlide(root, slide.id, { content })
      onDeckChanged()
    } catch (uploadErr: unknown) {
      setUploadError(`Upload gambar gagal: ${uploadErr instanceof Error ? uploadErr.message : String(uploadErr)}`)
    } finally {
      setUploadingImage(false)
    }
  }

  const exportDeck = async (choice?: { design_id?: string; custom_template_id?: string }): Promise<void> => {
    if (!root) return
    setExportMenuOpen(false)
    setExporting(true)
    setExportError(null)
    try {
      const result = choice ? await api.deckExport(root, choice) : await api.deckExport(root)
      setExported(result)
      bumpWorkspaceRevision()
    } catch (exportErr: unknown) {
      setExportError(exportErr instanceof Error ? exportErr.message : String(exportErr))
    } finally {
      setExporting(false)
    }
  }

  const exportPdf = async (): Promise<void> => {
    if (!root) return
    setExportMenuOpen(false)
    setExporting(true)
    setExportError(null)
    try {
      const result = await api.deckExportPdf(root)
      setExported(result)
      bumpWorkspaceRevision()
    } catch (exportErr: unknown) {
      setExportError(exportErr instanceof Error ? exportErr.message : String(exportErr))
    } finally {
      setExporting(false)
    }
  }

  return (
    <div data-testid="slide-stage" className={`flex h-full min-h-0 flex-col gap-2 p-3 ${editing ? 'overflow-y-auto' : 'overflow-hidden'}`}>
      <div className="flex flex-wrap items-center gap-2">
        <Presentation className="size-4 text-primary" aria-hidden />
        <strong className="min-w-0 truncate text-xs">{deck ? deck.title : 'Slide'}</strong>
        {deck && slide ? <Badge tone="neutral">{getLayout(slide.layout)?.label ?? slide.layout}</Badge> : null}
        <span className="text-xs text-muted">deck/deck.json</span>
        <div className="ml-auto flex items-center gap-1.5">
          <Button
            variant="outline"
            size="icon"
            onClick={() => go(safeIndex - 1)}
            disabled={!deck || safeIndex <= 0}
            aria-label="previous slide"
            data-testid="slide-prev"
          >
            <ChevronLeft />
          </Button>
          <span data-testid="slide-counter" className="min-w-12 text-center text-xs text-muted">
            {deck ? `${safeIndex + 1} / ${slideCount}` : '0 / 0'}
          </span>
          <Button
            variant="outline"
            size="icon"
            onClick={() => go(safeIndex + 1)}
            disabled={!deck || safeIndex >= slideCount - 1}
            aria-label="next slide"
            data-testid="slide-next"
          >
            <ChevronRight />
          </Button>
          <Button variant="outline" size="sm" onClick={refresh} aria-label="reload deck" data-testid="slide-refresh">
            <RefreshCw className={loading ? 'animate-spin' : undefined} />
            Refresh
          </Button>
          <div className="flex items-center rounded-md border border-line p-0.5" role="group" aria-label="slide view mode">
            <Button
              variant={view === 'edit' ? 'default' : 'ghost'}
              size="sm"
              className="border-transparent"
              onClick={() => setView('edit')}
              disabled={!deck}
              aria-pressed={view === 'edit'}
              data-testid="slide-view-edit"
            >
              Edit
            </Button>
            <Button
              variant={view === 'preview' ? 'default' : 'ghost'}
              size="sm"
              className="border-transparent"
              onClick={() => setView('preview')}
              disabled={!deck}
              aria-pressed={view === 'preview'}
              data-testid="slide-view-preview"
            >
              True preview
            </Button>
          </div>
          {view === 'edit' ? (
            <Button
              variant={editing ? 'default' : 'outline'}
              size="sm"
              onClick={() => setEditing((value) => !value)}
              disabled={!deck || !slide}
              aria-pressed={editing}
              data-testid="slide-edit-toggle"
            >
              <Pencil />
              Edit
            </Button>
          ) : null}
          <div className="relative flex items-center">
            <Button size="sm" onClick={() => void exportDeck()} disabled={!deck || exporting} data-testid="slide-export">
              <FileDown />
              {exporting ? ' exporting…' : ' Export .pptx'}
            </Button>
            <Button
              size="sm"
              variant="outline"
              onClick={() => setExportMenuOpen((value) => !value)}
              disabled={!deck || exporting}
              aria-haspopup="menu"
              aria-expanded={exportMenuOpen}
              aria-label="export with another template"
              data-testid="slide-export-menu"
              className="ml-1 px-1.5"
            >
              <ChevronDown />
            </Button>
            {exportMenuOpen && deck ? (
              <div
                role="menu"
                data-testid="slide-export-menu-list"
                className="absolute right-0 top-full z-20 mt-1 w-72 rounded-md border border-line bg-surface p-1.5 shadow-xl"
              >
                <p className="px-1.5 pb-1 text-xs font-medium uppercase tracking-wide text-muted">Export with template</p>
                <button
                  type="button"
                  role="menuitem"
                  className="block w-full rounded px-1.5 py-1 text-left text-xs text-foreground hover:bg-surface-raised"
                  data-testid="slide-export-as-deck"
                  onClick={() => void exportDeck()}
                >
                  As deck{deckDesignName(deck, builtinTemplates) ? ` (${deckDesignName(deck, builtinTemplates)})` : ''}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="block w-full rounded px-1.5 py-1 text-left text-xs text-foreground hover:bg-surface-raised"
                  data-testid="slide-export-pdf"
                  onClick={() => void exportPdf()}
                >
                  Export PDF
                </button>
                <p className="px-1.5 pb-0.5 pt-1.5 text-xs font-medium uppercase tracking-wide text-muted">Built-in templates</p>
                {builtinTemplates.map((template) => (
                  <button
                    key={template.id}
                    type="button"
                    role="menuitem"
                    className="block w-full rounded px-1.5 py-1 text-left text-xs text-foreground hover:bg-surface-raised"
                    data-testid={`slide-export-builtin-${template.id}`}
                    onClick={() => void exportDeck({ design_id: template.id })}
                  >
                    {template.name}
                    {deck.theme.designId === template.id ? ' · in use' : ''}
                  </button>
                ))}
                {pptTemplates.length > 0 ? (
                  <>
                    <p className="px-1.5 pb-0.5 pt-1.5 text-xs font-medium uppercase tracking-wide text-muted">Imported templates</p>
                    {pptTemplates.map((template) => (
                      <button
                        key={template.id}
                        type="button"
                        role="menuitem"
                        className="block w-full rounded px-1.5 py-1 text-left text-xs text-foreground hover:bg-surface-raised"
                        data-testid={`slide-export-ppt-${template.id}`}
                        onClick={() => void exportDeck({ custom_template_id: template.id })}
                      >
                        {template.name}
                        {deck.theme.customTemplateId === template.id ? ' · in use' : ''}
                        {template.hasSource === false ? ' · legacy version (approximate export)' : ''}
                      </button>
                    ))}
                  </>
                ) : null}
                <p className="px-1.5 pt-1.5 text-xs leading-snug text-muted">
                  Built-in templates change color, font, &amp; ornaments (layout and content stay); imported templates pour words into
                  the .pptx file's original pages.
                </p>
              </div>
            ) : null}
          </div>
        </div>
      </div>

      {exported ? (
        <p data-testid="slide-exported" className="text-xs text-muted">
          Exported: {exported.path.split('/').pop()} ({Math.max(1, Math.round(exported.bytes / 1024))} KB, {exported.slides} slide) —{' '}
          <a className="text-primary underline" href={api.deckDownloadUrl(exported.root, exported.path)} download>
            {exported.path.toLowerCase().endsWith('.pdf') ? 'download .pdf' : 'download .pptx'}
          </a>
          {exported.note ? <span className="block">{exported.note}</span> : null}
        </p>
      ) : null}
      {exportError ? <p className="text-xs text-error">{exportError}</p> : null}
      {dragError ? (
        <p data-testid="slide-drag-error" className="text-xs text-error">
          {dragError}
        </p>
      ) : null}
      {uploadingImage ? <p className="text-xs text-muted">Uploading image…</p> : null}
      {uploadError ? (
        <p data-testid="slide-upload-error" className="text-xs text-error">
          {uploadError}
        </p>
      ) : null}
      <input
        ref={fileInputRef}
        type="file"
        accept="image/png,image/jpeg,image/gif,image/webp"
        className="hidden"
        data-testid="slide-image-input"
        aria-label="upload image for placeholder"
        onChange={(event) => void onImageFileChosen(event)}
      />

      {!root ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-1 px-3 py-6 text-center text-muted">
          <p className="text-xs">Open a workspace first…</p>
          <p className="max-w-[44ch] text-xs opacity-80">The deck is read from deck/deck.json in the active workspace.</p>
        </div>
      ) : !deck ? (
        <div data-testid="slide-empty" className="flex flex-1 flex-col items-center justify-center gap-1.5 px-3 py-6 text-center text-muted">
          <p className="text-xs text-foreground">No deck (deck/deck.json) in this workspace yet — ask the agent to create one via the chat.</p>
          {error ? <p className="max-w-[52ch] text-xs opacity-80">{error}</p> : null}
          {loading ? <p className="text-xs">Loading deck…</p> : null}
        </div>
      ) : slide ? (
        <>
          {view === 'preview' ? (
            <div data-testid="slide-true-preview" className="flex min-h-0 flex-1 flex-col gap-2">
              {previewFetchError ? <p className="text-xs text-error">True preview failed to load: {previewFetchError}</p> : null}
              {!preview ? (
                <div className="flex flex-1 items-center justify-center text-xs text-muted">Checking preview…</div>
              ) : preview.status === 'unavailable' ? (
                <div
                  data-testid="slide-preview-unavailable"
                  className="flex flex-1 flex-col items-center justify-center gap-1.5 px-3 py-6 text-center text-muted"
                >
                  <p className="text-xs text-foreground">True preview needs LibreOffice or PowerPoint installed on this machine.</p>
                  <p className="max-w-[56ch] text-xs opacity-80">
                    Faithful pages are rendered by LibreOffice (soffice) and pdftoppm, or — on Windows — Microsoft PowerPoint. Without
                    one of them this feature stops here — the Edit canvas and .pptx export keep working as usual.
                  </p>
                </div>
              ) : preview.status === 'rendering' ? (
                <div data-testid="slide-preview-rendering" className="flex flex-1 flex-col items-center justify-center gap-2 text-muted">
                  <RefreshCw className="animate-spin" aria-hidden />
                  <p className="text-xs">Rendering pages with {previewEngineLabel}…</p>
                </div>
              ) : preview.status === 'ready' && preview.pageUrls && preview.pageUrls.length > 0 ? (
                <>
                  <div className="flex min-h-0 flex-1 items-center justify-center" data-testid="slide-preview-stage">
                    <img
                      data-testid="slide-preview-image"
                      src={preview.pageUrls[Math.min(safeIndex, preview.pageUrls.length - 1)]}
                      alt={`True preview page ${Math.min(safeIndex, preview.pageUrls.length - 1) + 1}`}
                      className="max-h-full max-w-full rounded-md border border-line object-contain"
                    />
                  </div>
                  <div className="flex shrink-0 gap-2 overflow-x-auto pb-1" data-testid="slide-preview-filmstrip" aria-label="true preview filmstrip">
                    {preview.pageUrls.map((pageUrl, index) => {
                      const active = index === Math.min(safeIndex, preview.pageUrls!.length - 1)
                      return (
                        <button
                          key={pageUrl}
                          type="button"
                          data-testid={`slide-preview-thumb-${index}`}
                          aria-label={`preview page ${index + 1}`}
                          aria-current={active ? 'true' : undefined}
                          onClick={() => go(index)}
                          className={`w-32 shrink-0 overflow-hidden rounded-md border text-left ${active ? 'border-primary' : 'border-line hover:border-primary'}`}
                          style={active ? { boxShadow: '0 0 0 1px var(--daedalus-primary)' } : undefined}
                        >
                          <img src={pageUrl} alt="" className="block aspect-video w-full object-cover" />
                          <span className="block truncate px-1.5 py-1 text-xs text-muted">{index + 1} · faithful render</span>
                        </button>
                      )
                    })}
                  </div>
                </>
              ) : (
                <div
                  data-testid="slide-preview-status"
                  className="flex flex-1 flex-col items-center justify-center gap-1.5 px-3 py-6 text-center text-muted"
                >
                  <p className="max-w-[56ch] text-xs text-foreground">
                    {preview.status === 'stale'
                      ? 'The deck changed since the last preview render — refresh to see the latest faithful state.'
                      : preview.status === 'error'
                        ? `Preview render failed${preview.error ? `: ${preview.error}` : '.'}`
                        : 'No preview yet for this deck state.'}
                  </p>
                </div>
              )}
              <div className="flex shrink-0 flex-wrap items-center gap-2">
                <p className="min-w-0 flex-1 text-xs leading-snug text-muted" data-testid="slide-preview-caption">
                  True preview: pages rendered by {previewEngineLabel} from the exported .pptx of the current deck — exactly what
                  PowerPoint/LibreOffice shows, not a canvas image. Editing stays in Edit mode.
                </p>
                {preview?.status !== 'unavailable' ? (
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => void renderPreview()}
                    disabled={previewBusy || !preview || preview.status === 'rendering'}
                    data-testid="slide-preview-render"
                  >
                    {previewBusy || preview?.status === 'rendering'
                      ? 'Rendering…'
                      : preview?.status === 'ready'
                        ? 'Refresh preview'
                        : 'Create preview'}
                  </Button>
                ) : null}
              </div>
            </div>
          ) : (
            <>
          <div
            data-testid="slide-preview"
            className={`flex items-center justify-center [container-type:size] ${editing ? 'min-h-48 shrink-0' : 'min-h-0 flex-1'}`}
          >
            <div className="aspect-video w-[min(1100px,100%,177.78cqh)] overflow-hidden rounded-md border border-line [container-type:inline-size]">
              <SlideRenderer
                slide={slide}
                theme={deck.theme}
                slideIndex={safeIndex}
                editable={editing}
                onPositionsChange={(id, positions) => void persistPositions(id, positions)}
                resolveImageSrc={resolveImageSrc}
                onImagePick={handleImagePick}
                templateSlide={templateSlideFor(slide)}
              />
            </div>
          </div>

          <div className="flex shrink-0 gap-2 overflow-x-auto pb-1" data-testid="slide-filmstrip" aria-label="slide filmstrip">
            {deck.slides.map((entry, index) => {
              const active = index === safeIndex
              return (
                <button
                  key={entry.id}
                  type="button"
                  data-testid={`slide-thumb-${index}`}
                  aria-label={`slide ${index + 1}: ${getLayout(entry.layout)?.label ?? entry.layout}`}
                  aria-current={active ? 'true' : undefined}
                  onClick={() => go(index)}
                  className={`w-32 shrink-0 overflow-hidden rounded-md border text-left ${active ? 'border-primary' : 'border-line hover:border-primary'}`}
                  style={active ? { boxShadow: '0 0 0 1px var(--daedalus-primary)' } : undefined}
                >
                  <span className="relative block aspect-video w-full [container-type:inline-size]">
                    <span className="pointer-events-none absolute inset-0">
                      <SlideRenderer slide={entry} theme={deck.theme} resolveImageSrc={resolveImageSrc} templateSlide={templateSlideFor(entry)} slideIndex={index} />
                    </span>
                  </span>
                  <span className="block truncate px-1.5 py-1 text-xs text-muted">
                    {index + 1} · {getLayout(entry.layout)?.label ?? entry.layout}
                  </span>
                </button>
              )
            })}
          </div>

          {editing && root ? <SlideEditor root={root} deck={deck} slide={slide} index={safeIndex} onChanged={onDeckChanged} /> : null}
            </>
          )}
        </>
      ) : (
        <div className="flex flex-1 items-center justify-center text-xs text-muted">The deck has no slides.</div>
      )}
    </div>
  )
}
