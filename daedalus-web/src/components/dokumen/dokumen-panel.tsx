import { useEffect, useState } from 'react'
import { FilePlus2, Play, Plus, Save, Trash2 } from 'lucide-react'
import type { DocumentState, FieldDef, SavedSchema } from '@daedalus/core'
import { Panel } from '../common/panel'
import { Button } from '../ui/button'
import { api } from '../../api/client'
import { useDaedalusStore } from '../../state/taskStore'
import { useDokumen } from './useDokumen'
import { cn } from '../../lib/utils'

const FIELD_TYPES = ['string', 'number', 'money', 'date', 'email', 'boolean'] as const

/**
 * The Dokumen left panel: ONE panel whose top swaps with the composer
 * sub-mode — Panel Skema (Ekstrak) vs Outline (Susun) — over Panel
 * Sumber. Review is staged here, never in a chat question card: the
 * schema/outline waits in this panel, and extraction/writing starts
 * only from the Ekstrak/Susun button (POST /dokumen/release).
 */
export function DokumenPanel() {
  const { document, loading, error, root, refresh } = useDokumen()
  const subMode = useDaedalusStore((state) => state.dokumenOptions.subMode)

  return (
    <>
      {subMode === 'ekstrak' ? (
        <SchemaPanel document={document} loading={loading} error={error} root={root} refresh={refresh} />
      ) : (
        <OutlinePanel document={document} loading={loading} error={error} root={root} refresh={refresh} />
      )}
      <SourcesPanel document={document} root={root} refresh={refresh} />
    </>
  )
}

function useRelease(root: string, refresh: () => void) {
  const [releasing, setReleasing] = useState(false)
  const [note, setNote] = useState<string | null>(null)
  const release = async (): Promise<void> => {
    if (!root || releasing) return
    setReleasing(true)
    setNote(null)
    try {
      const result = await api.dokumenRelease(root)
      setNote(
        result.released
          ? 'Released — the task is running; results appear on the canvas.'
          : result.applied === 'schema-approved'
            ? 'Schema approved. Send a prompt to start extraction.'
            : result.applied === 'style'
              ? `Restyle applied: ${(result.path ?? '').split('/').pop()}`
              : 'Released.',
      )
      refresh()
    } catch (err) {
      setNote(err instanceof Error ? err.message : String(err))
    } finally {
      setReleasing(false)
    }
  }
  return { releasing, note, release }
}

function SchemaPanel({ document, loading, error, root, refresh }: { document: DocumentState | null; loading: boolean; error: string | null; root: string; refresh: () => void }) {
  const [fields, setFields] = useState<FieldDef[]>([])
  const [target, setTarget] = useState<string>('per_doc')
  const [saving, setSaving] = useState(false)
  const [saveNote, setSaveNote] = useState<string | null>(null)
  const [templates, setTemplates] = useState<SavedSchema[]>([])
  const { releasing, note, release } = useRelease(root, refresh)

  const hasSchema = Boolean(document?.schema)

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- sync of an editable local draft from the incoming prop/store value; the draft must stay locally mutable between syncs
    setFields(document?.schema?.fields ?? [])
    setTarget(document?.schema?.extractionTarget ?? 'per_doc')
  }, [document?.schema])

  useEffect(() => {
    // Templates are only listed when there is a schema being edited —
    // the picker lives inside the schema editor, so no schema means
    // no fetch.
    if (!root || !hasSchema) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- reset of local UI state when the input identity changes; deriving it would require remounting this stateful subtree via key
      setTemplates([])
      return
    }
    api
      .dokumenSchemaTemplates(root)
      .then(({ templates: list }) => setTemplates(list))
      .catch(() => setTemplates([]))
  }, [root, hasSchema])

  const applyTemplate = (docType: string): void => {
    const found = templates.find((t) => t.docType === docType)
    if (!found) return
    setFields(found.schema.fields)
    setTarget(found.schema.extractionTarget)
    setSaveNote(`Template "${found.docType}" loaded into the editor — press Save to use it.`)
  }

  const staged = Boolean(document?.schema && !document.schema.approved)

  const save = async (saveTemplate: boolean): Promise<void> => {
    if (!root || saving) return
    setSaving(true)
    setSaveNote(null)
    try {
      await api.dokumenSchema(root, { fields, extractionTarget: target }, saveTemplate)
      setSaveNote(saveTemplate ? 'Schema saved and kept as a template for this document type.' : 'Schema saved.')
      refresh()
    } catch (err) {
      setSaveNote(err instanceof Error ? err.message : String(err))
    } finally {
      setSaving(false)
    }
  }

  const patchField = (index: number, patch: Partial<FieldDef>): void => {
    setFields((current) => current.map((f, i) => (i === index ? { ...f, ...patch } : f)))
  }

  return (
    <Panel title="Schema panel" data-testid="dokumen-schema-panel">
      {!document?.schema ? (
        <p className="px-1 py-1 text-xs text-muted" data-testid="dokumen-schema-empty">
          {loading ? 'Loading…' : 'No schema yet. Attach sources (PDF/DOCX/EML), then send the extraction goal — a proposed schema appears here for approval before any data is read.'}
          {error ? <span className="block opacity-80">{error}</span> : null}
        </p>
      ) : (
        <div className="flex flex-col gap-2 px-1 py-1">
          {staged ? (
            <p className="rounded border border-amber-500/40 bg-amber-500/10 px-2 py-1 text-xs" data-testid="dokumen-schema-staged">
              Proposed schema awaiting approval — review, edit, then press <strong>Extract</strong>.
            </p>
          ) : (
            <p className="text-xs text-muted">Schema approved. Saved edits apply to the next extraction.</p>
          )}
          <div className="flex flex-col gap-1" data-testid="dokumen-schema-fields">
            {fields.map((field, index) => (
              <div key={index} className="flex items-center gap-1">
                <input
                  aria-label={`field name ${index + 1}`}
                  className="h-6 min-w-0 flex-1 rounded border border-line bg-surface px-1.5 font-mono text-xs"
                  value={field.name}
                  onChange={(e) => patchField(index, { name: e.target.value })}
                />
                <select
                  aria-label={`field type ${field.name}`}
                  className="h-6 rounded border border-line bg-surface px-1 text-xs"
                  value={field.type}
                  onChange={(e) => patchField(index, { type: e.target.value as FieldDef['type'] })}
                >
                  {FIELD_TYPES.map((t) => (
                    <option key={t} value={t}>{t}</option>
                  ))}
                </select>
                <label className="flex items-center gap-0.5 text-xs text-muted" title="required">
                  <input type="checkbox" checked={Boolean(field.required)} onChange={(e) => patchField(index, { required: e.target.checked })} />
                  required
                </label>
                <button type="button" aria-label={`delete field ${field.name}`} className="text-muted hover:text-foreground" onClick={() => setFields((c) => c.filter((_, i) => i !== index))}>
                  <Trash2 className="size-3.5" aria-hidden />
                </button>
              </div>
            ))}
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button size="sm" variant="ghost" onClick={() => setFields((c) => [...c, { name: `field_${c.length + 1}`, type: 'string' }])}>
              <Plus className="size-3.5" aria-hidden /> Field
            </Button>
            {templates.length > 0 ? (
              <select
                aria-label="use a saved template"
                data-testid="dokumen-schema-template-picker"
                className="h-6 max-w-40 rounded border border-line bg-surface px-1 text-xs"
                defaultValue=""
                onChange={(e) => {
                  if (e.target.value) applyTemplate(e.target.value)
                  e.target.value = ''
                }}
                title="Load a schema previously saved as a template for this document type"
              >
                <option value="">Saved templates…</option>
                {templates.map((t) => (
                  <option key={t.docType} value={t.docType}>
                    {t.docType} ({t.schema.fields.length} fields)
                  </option>
                ))}
              </select>
            ) : null}
            <select aria-label="extraction target" className="h-6 rounded border border-line bg-surface px-1 text-xs" value={target} onChange={(e) => setTarget(e.target.value)}>
              <option value="per_doc">per document</option>
              <option value="per_page">per page</option>
              <option value="per_row">per row</option>
            </select>
            <Button size="sm" variant="ghost" onClick={() => void save(false)} disabled={saving} data-testid="dokumen-schema-save">
              <Save className="size-3.5" aria-hidden /> Save
            </Button>
            <Button size="sm" variant="ghost" onClick={() => void save(true)} disabled={saving} title="Save as a template for this document type">
              Template
            </Button>
          </div>
          {staged ? (
            <Button size="sm" onClick={() => void release()} disabled={releasing} data-testid="dokumen-extract-release" className="w-full">
              <Play className="size-3.5" aria-hidden /> {releasing ? 'Releasing…' : 'Extract'}
            </Button>
          ) : null}
          {saveNote ? <p className="text-xs text-muted">{saveNote}</p> : null}
          {note ? <p className="text-xs text-muted">{note}</p> : null}
        </div>
      )}
    </Panel>
  )
}

function OutlinePanel({ document, loading, error, root, refresh }: { document: DocumentState | null; loading: boolean; error: string | null; root: string; refresh: () => void }) {
  const { releasing, note, release } = useRelease(root, refresh)
  const [drafts, setDrafts] = useState<Array<{ id: string; title: string; points: string }>>([])
  const [saving, setSaving] = useState(false)
  const [continuing, setContinuing] = useState(false)
  const [continueNote, setContinueNote] = useState<string | null>(null)

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- sync of an editable local draft from the incoming prop/store value; the draft must stay locally mutable between syncs
    setDrafts((document?.sections ?? []).map((s) => ({ id: s.id, title: s.title, points: s.thesisPoints.join('\n') })))
  }, [document?.sections])

  const staged = Boolean(document && document.sections.length > 0 && document.sections.every((s) => s.status === 'staged'))
  const unwrittenCount = document?.sections.filter((s) => s.status === 'staged').length ?? 0
  // Resume (Lanjutkan): a run stopped mid-write leaves staged sections
  // next to written ones. The Susun button only shows for a
  // fully-staged outline, so in this interrupted state the panel offers
  // Lanjutkan instead — a fresh susun task whose engine skips the
  // already-written sections and writes only the remaining ones.
  const resumable = unwrittenCount > 0 && !staged

  const continueWriting = async (): Promise<void> => {
    if (!root || continuing) return
    setContinuing(true)
    setContinueNote(null)
    try {
      const store = useDaedalusStore.getState()
      const goal = 'Continue writing the sections that are not written yet (already-written sections are not rewritten).'
      const created = await api.createTask({
        goal,
        repo_path: root,
        domain: 'dokumen',
        auto_approve: store.composer.autoApprove,
        mode: store.composer.mode,
        // thinking level lives in server Settings now (3-layer restructure),
        // not on the task payload.
        ...(store.composer.model ? { model: store.composer.model } : {}),
        dokumen: { sub_mode: 'susun' },
        ...(store.conversation && store.conversation.root === root ? { conversation_id: store.conversation.id } : {}),
      })
      store.setTask(created.id, goal)
      setContinueNote('Continuation task created — unwritten sections are being written; written sections are untouched.')
      refresh()
    } catch (err) {
      setContinueNote(err instanceof Error ? err.message : String(err))
    } finally {
      setContinuing(false)
    }
  }

  const save = async (): Promise<void> => {
    if (!root || saving) return
    setSaving(true)
    try {
      await api.dokumenOutline(root, drafts.map((d) => ({ id: d.id, title: d.title, thesisPoints: d.points.split('\n').map((x) => x.trim()).filter(Boolean) })))
      refresh()
    } finally {
      setSaving(false)
    }
  }

  return (
    <Panel title="Outline" data-testid="dokumen-outline-panel">
      {!document || document.sections.length === 0 ? (
        <p className="px-1 py-1 text-xs text-muted" data-testid="dokumen-outline-empty">
          {loading ? 'Loading…' : 'No outline yet. Write the document topic/goal in the composer — an outline is proposed here for approval before writing.'}
          {error ? <span className="block opacity-80">{error}</span> : null}
        </p>
      ) : (
        <div className="flex flex-col gap-2 px-1 py-1">
          {staged ? (
            <p className="rounded border border-amber-500/40 bg-amber-500/10 px-2 py-1 text-xs" data-testid="dokumen-outline-staged">
              Outline awaiting approval — edit titles/points, then press <strong>Compose</strong>.
            </p>
          ) : resumable ? (
            <p className="rounded border border-sky-500/40 bg-sky-500/10 px-2 py-1 text-xs" data-testid="dokumen-outline-resumable">
              Writing stopped — {unwrittenCount} sections are still outline-only. Press <strong>Continue</strong> to write the rest; written sections are not rewritten.
            </p>
          ) : null}
          <ol className="flex flex-col gap-2" data-testid="dokumen-outline-list">
            {drafts.map((section, index) => {
              const status = document.sections.find((s) => s.id === section.id)?.status
              return (
                <li key={section.id} className="rounded border border-line bg-surface p-1.5">
                  <div className="flex items-center gap-1.5">
                    <span className="text-xs font-semibold text-muted">{index + 1}.</span>
                    <input
                      aria-label={`section title ${index + 1}`}
                      className="h-6 min-w-0 flex-1 rounded border border-line bg-surface-base px-1.5 text-xs font-medium"
                      value={section.title}
                      onChange={(e) => setDrafts((c) => c.map((d) => (d.id === section.id ? { ...d, title: e.target.value } : d)))}
                    />
                    {status ? (
                      <span className={cn('rounded border px-1 py-0.5 text-[9px] font-semibold uppercase', status === 'drafted' ? 'border-emerald-500/40 text-emerald-500' : status === 'critic-flagged' ? 'border-rose-500/40 text-rose-500' : 'border-line text-muted')}>
                        {status === 'drafted' ? 'written' : status === 'critic-flagged' ? 'critic-flagged' : 'outline'}
                      </span>
                    ) : null}
                  </div>
                  <textarea
                    aria-label={`section points ${index + 1}`}
                    className="mt-1 w-full rounded border border-line bg-surface-base px-1.5 py-1 text-xs"
                    rows={2}
                    value={section.points}
                    onChange={(e) => setDrafts((c) => c.map((d) => (d.id === section.id ? { ...d, points: e.target.value } : d)))}
                    placeholder="One point per line"
                  />
                </li>
              )
            })}
          </ol>
          <div className="flex gap-1.5">
            <Button size="sm" variant="ghost" onClick={() => void save()} disabled={saving}>
              <Save className="size-3.5" aria-hidden /> Save
            </Button>
            {staged ? (
              <Button size="sm" onClick={() => void release()} disabled={releasing} data-testid="dokumen-compose-release" className="flex-1">
                <Play className="size-3.5" aria-hidden /> {releasing ? 'Releasing…' : 'Compose'}
              </Button>
            ) : resumable ? (
              <Button
                size="sm"
                onClick={() => void continueWriting()}
                disabled={continuing}
                data-testid="dokumen-outline-continue"
                className="flex-1"
                title="Writes only sections still in outline status; written sections are untouched"
              >
                <Play className="size-3.5" aria-hidden /> {continuing ? 'Starting…' : 'Continue'}
              </Button>
            ) : null}
          </div>
          {continueNote ? <p className="text-xs text-muted">{continueNote}</p> : null}
          {note ? <p className="text-xs text-muted">{note}</p> : null}
        </div>
      )}
    </Panel>
  )
}

function SourcesPanel({ document, root, refresh }: { document: DocumentState | null; root: string; refresh: () => void }) {
  const [path, setPath] = useState('')
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState<string | null>(null)

  const attach = async (): Promise<void> => {
    const rel = path.trim()
    if (!rel || !root || busy) return
    setBusy(true)
    setNote(null)
    try {
      await api.dokumenSources(root, [rel])
      setPath('')
      setNote('Source attached and parsed.')
      refresh()
    } catch (err) {
      setNote(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Panel title="Sources panel" data-testid="dokumen-sources-panel">
      <div className="flex flex-col gap-1.5 px-1 py-1">
        {document && document.sources.length > 0 ? (
          <ul className="flex flex-col gap-1" data-testid="dokumen-sources-list">
            {document.sources.map((source) => (
              <li key={source.id} className="flex items-center gap-1.5 rounded border border-line bg-surface px-1.5 py-1 text-xs">
                <FilePlus2 className="size-3.5 shrink-0 text-muted" aria-hidden />
                <span className="min-w-0 flex-1 truncate font-medium" title={source.filename}>{source.filename}</span>
                <span className="text-xs text-muted">{source.pages > 0 ? `${source.pages} pp.` : '—'}</span>
                <span
                  className={cn(
                    'rounded border px-1 py-0.5 text-[9px] font-semibold uppercase',
                    source.status === 'parsed' ? 'border-emerald-500/40 text-emerald-500' : source.status === 'failed' ? 'border-rose-500/40 text-rose-500' : 'border-line text-muted',
                  )}
                >
                  {source.status === 'parsed' ? 'parsed' : source.status === 'failed' ? 'failed' : source.status}
                </span>
                {source.docType ? <span className="text-xs text-muted">{source.docType}</span> : null}
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-xs text-muted">No sources yet. Attach a file from the Workspace panel below, or type its path:</p>
        )}
        <div className="flex gap-1">
          <input
            aria-label="source file path"
            className="h-6 min-w-0 flex-1 rounded border border-line bg-surface px-1.5 font-mono text-xs"
            placeholder="files/invoice.pdf"
            value={path}
            onChange={(e) => setPath(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void attach()
            }}
          />
          <Button size="sm" variant="ghost" onClick={() => void attach()} disabled={busy || !path.trim()}>
            Attach
          </Button>
        </div>
        {note ? <p className="text-xs text-muted">{note}</p> : null}
      </div>
    </Panel>
  )
}
