import { useState } from 'react'
import { Sparkles } from 'lucide-react'
import type { Slide } from '@daedalus/core'
import { getLayout } from '@daedalus/core/slides/layouts'
import { Panel } from '../common/panel'
import { Button } from '../ui/button'
import { api } from '../../api/client'
import { useDaedalusStore } from '../../state/taskStore'
import { useDeck } from './useDeck'
import { cn } from '../../lib/utils'

/**
 * Left-column deck outline for the Slide domain: a numbered list that
 * mirrors the filmstrip selection. It reads the same deck hook as the
 * stage, so both surfaces always agree about which slide is open.
 *
 * Outline-first flow: a Standard run stages its outline here as a
 * skeleton deck and waits. While any slide is still a skeleton this
 * panel offers the Buat button — generation (fill → validate →
 * export) starts only from that press, with the color & font settled
 * in the Warna & Font panel.
 */
function previewOf(slide: Slide): string {
  const title = slide.content.title
  if (typeof title === 'string' && title.trim() !== '') return title
  const text = slide.content.text
  if (typeof text === 'string' && text.trim() !== '') return text
  return slide.id
}

export function DeckOutlinePanel() {
  const { deck, loading, error, safeIndex, root, refresh } = useDeck()
  const setSlideIndex = useDaedalusStore((state) => state.setSlideIndex)
  const pendingTemplateId = useDaedalusStore((state) => state.slideOptions.templateId)
  const pendingDesignId = useDaedalusStore((state) => state.slideOptions.designId)
  const bumpWorkspaceRevision = useDaedalusStore((state) => state.bumpWorkspaceRevision)
  const [generating, setGenerating] = useState(false)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [draftTitle, setDraftTitle] = useState('')
  const [editError, setEditError] = useState<string | null>(null)

  const saveTitle = async (slide: Slide): Promise<void> => {
    if (!root) return
    setEditError(null)
    try {
      await api.deckUpdateSlide(root, slide.id, { content: { ...slide.content, title: draftTitle } })
      setEditingId(null)
      refresh()
      bumpWorkspaceRevision()
    } catch (err: unknown) {
      setEditError(err instanceof Error ? err.message : String(err))
    }
  }
  const [generateError, setGenerateError] = useState<string | null>(null)
  const [generateNote, setGenerateNote] = useState<string | null>(null)

  const staged = deck !== null && deck.slides.some((slide) => slide.status === 'skeleton')

  const buat = async (): Promise<void> => {
    if (!root || generating) return
    setGenerating(true)
    setGenerateError(null)
    setGenerateNote(null)
    try {
      const templateId = deck?.theme.templateId ?? pendingTemplateId ?? undefined
      const designId = deck?.theme.designId ?? pendingDesignId ?? undefined
      const result = await api.deckGenerate(root, {
        ...(templateId ? { template_id: templateId } : {}),
        ...(designId ? { design_id: designId } : {}),
      })
      setGenerateNote(result.summary)
      refresh()
      bumpWorkspaceRevision()
    } catch (generateErr: unknown) {
      setGenerateError(generateErr instanceof Error ? generateErr.message : String(generateErr))
    } finally {
      setGenerating(false)
    }
  }

  return (
    <Panel title="Deck outline" data-testid="deck-outline">
      {!deck ? (
        <div className="px-1 py-1">
          <p className="text-xs text-muted">
            {loading ? 'Loading deck…' : 'No deck'}
            {error ? <span className="block opacity-80">{error}</span> : null}
          </p>
          {error && !loading ? (
            <Button size="sm" variant="ghost" onClick={refresh} data-testid="deck-outline-retry" className="mt-1.5">
              Retry
            </Button>
          ) : null}
        </div>
      ) : (
        <>
        <ol className="flex flex-col gap-0.5">
          {deck.slides.map((slide, index) => {
            const active = index === safeIndex
            return (
              <li key={slide.id}>
                {staged && editingId === slide.id ? (
                  <span className="flex items-center gap-1 px-1 py-1">
                    <input
                      data-testid={`deck-outline-edit-${index}`}
                      aria-label={`Edit outline title ${index + 1}`}
                      value={draftTitle}
                      onChange={(event) => setDraftTitle(event.target.value)}
                      onKeyDown={(event) => { if (event.key === 'Enter') void saveTitle(slide) }}
                      className="min-w-0 flex-1 rounded border border-line bg-surface-base px-1.5 py-1 text-xs text-foreground"
                    />
                    <Button size="sm" onClick={() => void saveTitle(slide)} data-testid={`deck-outline-save-${index}`}>Save</Button>
                    <Button size="sm" variant="ghost" onClick={() => setEditingId(null)}>Cancel</Button>
                  </span>
                ) : (
                <span className="flex items-center gap-1">
                <button
                  type="button"
                  data-testid={`deck-outline-item-${index}`}
                  aria-current={active ? 'true' : undefined}
                  onClick={() => setSlideIndex(index)}
                  className={cn(
                    'flex w-full items-baseline gap-2 rounded border px-2 py-1.5 text-left text-xs transition-colors',
                    active ? 'border-primary bg-surface-raised text-foreground' : 'border-transparent text-muted hover:text-foreground',
                  )}
                >
                  <span className={cn('font-bold', active ? 'text-primary' : 'text-muted')}>{index + 1}</span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-foreground">{previewOf(slide)}</span>
                    <span className="block truncate text-xs uppercase tracking-wide opacity-80">
                      {getLayout(slide.layout)?.label ?? slide.layout}
                    </span>
                  </span>
                </button>
                {staged ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    data-testid={`deck-outline-edit-button-${index}`}
                    aria-label={`Edit outline title ${index + 1}`}
                    onClick={() => { setEditingId(slide.id); setDraftTitle(previewOf(slide)) }}
                  >
                    Edit
                  </Button>
                ) : null}
                </span>
                )}
              </li>
            )
          })}
        </ol>
        {staged ? (
          <div className="mt-2 flex flex-col gap-1.5 border-t border-line pt-2">
            <Button size="sm" onClick={() => void buat()} disabled={generating || !root} data-testid="deck-generate" className="w-full">
              <Sparkles />
              {generating ? 'Generating…' : 'Generate'}
            </Button>
            <p className="text-xs text-muted">
              The outline above is still a skeleton — edit any title in place (rejecting a title revises this outline, it does not restart from zero), then press Generate to fill every slide and export .pptx.
            </p>
            {editError ? <p data-testid="deck-outline-edit-error" className="text-xs text-error">{editError}</p> : null}
            {generateNote ? <p data-testid="deck-generate-note" className="text-xs text-muted">{generateNote}</p> : null}
            {generateError ? <p data-testid="deck-generate-error" className="text-xs text-error">{generateError}</p> : null}
          </div>
        ) : null}
        </>
      )}
    </Panel>
  )
}
