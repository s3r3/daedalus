import type { AgentMode, Attachment, DocumentState, Event, FinalReport, PermissionKey, SavedSchema, ThinkingLevel, ToolRules } from '@s3r3/core'
import type {
  Conversation,
  FileChange,
  TaskCheckpoint,
  ProviderInput,
  ProviderConfigPublic,
  ProviderModel,
  ProviderPreset,
  ProviderPublic,
  ProviderTestResult,
  ReviewResponse,
  SessionState,
  SettingsResponse,
  ExtensionStatus,
  TaskAttachmentsResponse,
  TaskSnapshot,
  TaskSummary,
  UpdateSettingsInput,
  UploadResponse,
  WorkspaceEntry,
  WorkspaceFile,
  WorkspaceGitStatus,
  WorkspaceFiles,
  WorkspacePins,
  WorkspacePlans,
  WorkspaceRoot,
  WorkspaceTreeNode,
  TerminalSession,
} from './types'

/**
 * Thin REST client for the gateway. The web interface executes nothing: every
 * call is a command or a read against the server, which drives Daedalus Core.
 */

const BASE = (import.meta.env.VITE_DAEDALUS_API ?? '').replace(/\/$/, '')

/**
 * Daemon auth token (Fase 1.1). The user never types it: when the server
 * serves the built UI it injects `window.__DAEDALUS_TOKEN__` into index.html;
 * in dev mode (Vite) the first 401 triggers one fetch of the origin-gated
 * `GET /auth/bootstrap` (which also sets the HttpOnly cookie used by
 * browser-loaded GET resources), then the request is retried once. The token
 * rotates every daemon restart, so a 401 always means "fetch a fresh one".
 */
let cachedToken: string | undefined =
  typeof window !== 'undefined'
    ? (window as unknown as { __DAEDALUS_TOKEN__?: string }).__DAEDALUS_TOKEN__
    : undefined
let bootstrapPromise: Promise<string | undefined> | undefined

export async function getDaemonToken(forceRefresh = false): Promise<string | undefined> {
  if (cachedToken && !forceRefresh) return cachedToken
  bootstrapPromise ??= (async () => {
    try {
      const response = await fetch(`${BASE}/auth/bootstrap`, { credentials: 'include' })
      if (!response.ok) return undefined
      const body = (await response.json()) as { token?: unknown }
      if (typeof body.token === 'string' && body.token) cachedToken = body.token
      return cachedToken
    } catch {
      return undefined
    } finally {
      bootstrapPromise = undefined
    }
  })()
  return bootstrapPromise
}

/** Authorization header for direct fetches outside `request()` (PDF bytes, HEAD probes). */
export async function daemonAuthHeaders(): Promise<Record<string, string>> {
  const token = await getDaemonToken()
  return token ? { authorization: `Bearer ${token}` } : {}
}

/** Append the cached token to a direct-URL GET (download/preview/img) when known. */
function withToken(url: string): string {
  if (!cachedToken) return url
  return `${url}${url.includes('?') ? '&' : '?'}token=${encodeURIComponent(cachedToken)}`
}

export class ApiError extends Error {
  readonly status: number
  /** Parsed error body when the server sent JSON (e.g. the issues of a 422 verify_failed). */
  readonly data: unknown
  constructor(status: number, message: string, data?: unknown) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.data = data
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const isFormData = typeof FormData !== 'undefined' && init?.body instanceof FormData
  const doFetch = (token: string | undefined) =>
    fetch(`${BASE}${path}`, {
      ...init,
      headers: {
        ...(isFormData ? {} : { 'content-type': 'application/json' }),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(init?.headers ?? {}),
      },
    })
  let response = await doFetch(cachedToken)
  if (response.status === 401) {
    // Token missing/rotated (daemon restarted): bootstrap once and retry.
    const token = await getDaemonToken(true)
    if (token) response = await doFetch(token)
  }
  if (!response.ok) {
    let message = `${response.status} ${response.statusText}`
    let data: unknown
    try {
      const body = (await response.json()) as { error?: string; message?: string }
      data = body
      // Prefer the server's human sentence when it sends one (e.g. the
      // task-ended question answer); machine error tokens are a last
      // resort, never what the user should read.
      if (body.message) message = body.message
      else if (body.error) message = body.error
    } catch {
      /* keep the status text */
    }
    throw new ApiError(response.status, message, data)
  }
  return (await response.json()) as T
}

function query(params: Record<string, string | number | undefined>): string {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== '') search.set(key, String(value))
  }
  const text = search.toString()
  return text.length > 0 ? `?${text}` : ''
}

export type CreateTaskInput = {
  goal: string
  repo_path: string
  /** Domain produk aktif saat submit ('coding'|'slide'|'dokumen'|'spreadsheet'|'research'); server meneruskannya ke core agar task berjalan dengan engine domain tersebut. */
  domain?: 'coding' | 'slide' | 'dokumen' | 'spreadsheet' | 'research'
  auto_approve?: boolean
  constraints?: string[]
  done_criteria?: string[]
  mode?: AgentMode
  provider_id?: string
  /** One-shot model for this task: the composer's taskModel override, else the session model. */
  model?: string
  /** Per-task token budget (positive int); core ends the run budget_exhausted when it is spent. */
  token_budget?: number
  /** Per-task tool approval rules: allow → skip approval, ask → force it, deny → hard deny. */
  tool_rules?: ToolRules
  attachments?: Attachment[]
  isolation?: 'worktree'
  /** Follow up on a plan drafted by this earlier task; core injects its steps as a constraint. */
  plan_task_id?: string
  /** Chat conversation this submit belongs to; the server records the turns and feeds back the history. */
  conversation_id?: string
  /** Skill names explicitly invoked for this task (composer `/skill <name>`); the server validates them and core force-loads their bodies. */
  skills?: string[]
  /** Slide composer parameters (Agentic Slide v2); only sent in the slide domain, validated by the server. */
  slide?: { generation?: 'smart' | 'standard'; slide_count?: number; language?: string; template_id?: string; design_id?: string; custom_template_id?: string }
  /** Dokumen composer parameters; only sent in the dokumen domain, validated by the server. */
  dokumen?: { sub_mode: 'ekstrak' | 'susun'; sources?: string[]; docx_path?: string }
}

/** One bundled slide template (design direction) from GET /slides/templates. */
export type SlideTemplateInfo = {
  id: string
  name: string
  description: string
  theme: { accent?: string; dark?: boolean; background?: string; surface?: string; text?: string; muted?: string; headingFont?: string; bodyFont?: string; templateId?: string }
}

/** One slot of a parsed PPT template page (fractions of the slide box). */
export type PptTemplateSlotInfo =
  | {
      key: string
      kind: 'text'
      rect: { x: number; y: number; w: number; h: number }
      sampleText: string
      fontSizePt: number
      bold: boolean
      color?: string
      fontFamily?: string
      align?: 'left' | 'center' | 'right'
      lineCount: number
      maxChars: number
    }
  | { key: string; kind: 'image'; rect: { x: number; y: number; w: number; h: number }; imageFile?: string }

/**
 * One decorative (non-slot) shape of a template page, drawn on the canvas
 * behind the slots for preview honesty (v3). Preset geometry reduces to a
 * colored div; an image draws the template's extracted picture. Freeform
 * paths are not carried — the exported .pptx still contains them, because
 * it clones the template's original slide instead of redrawing it.
 */
/** Gradient paint of a decor shape, resolved from the template's gradFill. */
export type PptTemplateGradientInfo = {
  kind: 'linear' | 'radial'
  angleDeg: number
  stops: { pos: number; color: string; alpha?: number }[]
}

export type PptTemplateDecorShapeInfo =
  | { type: 'shape'; rect: { x: number; y: number; w: number; h: number }; fill: string; geom: 'rect' | 'roundRect' | 'ellipse'; gradient?: PptTemplateGradientInfo }
  | { type: 'image'; rect: { x: number; y: number; w: number; h: number }; imageFile: string }
  | { type: 'path'; rect: { x: number; y: number; w: number; h: number }; fill: string; d: string; box: { w: number; h: number }; gradient?: PptTemplateGradientInfo }
  | { type: 'frame'; rect: { x: number; y: number; w: number; h: number } }

/** One parsed slide design of an imported PPT template. */
export type PptTemplatePageInfo = {
  kind: 'cover' | 'toc' | 'section' | 'content' | 'closing'
  background?: { color?: string; imageFile?: string }
  slots: PptTemplateSlotInfo[]
  /** Decorative shapes in paint order (v3); absent on older templates. */
  shapes?: PptTemplateDecorShapeInfo[]
}

/** One imported PPT template (design extracted from an uploaded .pptx), from GET /slides/ppt-templates. */
export type PptTemplateInfo = {
  id: string
  name: string
  sourceFile: string
  createdAt: string
  theme: { accent?: string; dark?: boolean; background?: string; surface?: string; text?: string; muted?: string; headingFont?: string; bodyFont?: string; series?: string[] }
  slideSize?: { cx: number; cy: number; label: string }
  backgroundImageFile?: string
  /** Parsed slide designs (v2); absent on templates imported before page parsing existed. */
  pages?: PptTemplatePageInfo[]
  /** Whether the kept source .pptx is on disk (v3 clone-fidelity availability), derived by the server from the store. False on pre-v3 imports: exports approximate the design (and say so); re-uploading the same file upgrades the record in place. */
  hasSource?: boolean
}

/**
 * One built-in design template ("Template bawaan") from GET
 * /slides/builtin-templates: name, vibe, base skin, token theme,
 * per-kind preferred layout ids, the decorative furniture spec and
 * typography — the same registry core, the canvas, and the exporter
 * resolve, so card previews draw real slides.
 */
export type BuiltinTemplateInfo = {
  id: string
  name: string
  description: string
  skinId: string
  theme: { accent?: string; dark?: boolean; background?: string; surface?: string; text?: string; muted?: string; headingFont?: string; bodyFont?: string; templateId?: string; designId?: string; series?: string[] }
  design: Record<'cover' | 'toc' | 'section' | 'content' | 'visual' | 'chart' | 'closing', string[]>
  furniture: {
    elements: Array<{ shape: string; anchor: string; dx?: number; dy?: number; w?: number; h?: number; color: string; opacity?: number; kinds?: string[] }>
    pageChip?: { anchor: 'top-right' | 'bottom-right' | 'bottom-left' | 'top-left'; style: 'circle' | 'square' } | null
    titleTreatment: 'bar' | 'underline'
  }
  typography: { titleScale: number; headingTransform?: 'none' | 'uppercase' }
}

export type GitCheckpointInfo = { id: string; taskId: string; ref: string; commit: string; created_at: string; label?: string }

export type DeckExportResult = { root: string; path: string; bytes: number; slides: number; note?: string }

/** One entry of the new-chat deck archive (<root>/.daedalus/deck-archive/<name>/). */
export type DeckArchiveInfo = { name: string; title: string; slides: number; archivedAt: string }
/** A deck image asset saved through POST /slides/deck/asset (deck/assets/). */
export type DeckAssetUploadResult = { root: string; name: string; path: string; size: number }

/**
 * Pratinjau Asli status: the exported .pptx rendered by a local
 * engine into per-page images, cached under a hash of the deck
 * state. Engines: LibreOffice (soffice/pdftoppm) anywhere, or
 * Microsoft PowerPoint (COM) on Windows — server-selected, named in
 * `engine`. `unavailable` means neither is installed; `stale` means
 * the deck changed since the cached render.
 */
export type DeckPreviewStatus = {
  root: string
  available: boolean
  status: 'unavailable' | 'idle' | 'rendering' | 'ready' | 'stale' | 'error'
  engine: 'libreoffice' | 'powerpoint' | null
  key: string | null
  pages: number
  pageUrls?: string[]
  error?: string
  renderedAt?: string
}

/**
 * Pratinjau status: the exported .xlsx rendered by a real engine into
 * per-page images, cached under a hash of workbook.json. Engines:
 * Microsoft Excel (Windows, COM) first, LibreOffice anywhere as the
 * fallback — server-selected and named in `engine`/`engineLabel`.
 * `unavailable` means neither is installed; `stale` means the
 * workbook changed since the cached render. The raster proves charts,
 * pivots, values and layout — never slicer interactivity.
 */
export type WorkbookPreviewStatus = {
  root: string
  available: boolean
  status: 'unavailable' | 'idle' | 'rendering' | 'ready' | 'stale' | 'error'
  engine: 'excel' | 'libreoffice' | null
  engineLabel: string | null
  key: string | null
  pages: number
  pageUrls?: string[]
  error?: string
  renderedAt?: string
}

/**
 * Mode Analis dataset for POST /sheets/analyze/plan. Sent inline in the
 * request body: CSV as text, XLSX as base64, or the current workbook by
 * workspace key. The web never uploads the dataset as a file first.
 */
export type AnalysisDataset =
  | { kind: 'csv'; text: string; name?: string }
  | { kind: 'xlsx'; base64: string; name?: string }
  | { kind: 'workbook'; key: string }

/** One metric the planner proposes: label plus formula template (the engine fills placeholders, never the model). */
export type AnalysisMetric = {
  id: string
  label: string
  formulaTemplate: string
  format?: string
}

/** A chart the planner proposes (fields beyond type/title are chart-kind-specific; the web renders them as text). */
export type AnalysisChart = {
  type: string
  title?: string
  [key: string]: unknown
}

/**
 * The staged analysis plan (POST /sheets/analyze/plan): what the
 * engine intends to compute, reviewed in the Blueprint panel before
 * "Jalankan analisis" releases the run. A spec, never numbers.
 */
export type AnalysisPlan = {
  question: string
  metrics: AnalysisMetric[]
  groupBys: string[]
  comparisons: string[]
  charts: AnalysisChart[]
  /** Mirrors the core contract: the server sends {name, value} objects, never bare strings. */
  assumptions: Array<{ name: string; value: string | number | boolean }>
  steps: string[]
}

/** Verdict of POST /sheets/analyze/plan. */
export type AnalysisPlanResult = {
  planId: string
  plan: AnalysisPlan
  /** Deterministic profiler output that grounded the planner (opaque to the web). */
  profiles: unknown
  complexity: string | null
}

/** Agentic Research: a staged research plan (the single confirmation gate's state). */
export type ResearchPlanResult = {
  planId: string
  plan: ResearchPlanSpec
  question: string
}

export type ResearchPlanSpec = {
  planId: string
  question: string
  language: 'id' | 'en'
  subQuestions: Array<{ id: string; text: string; rationale?: string }>
  sourceStrategy: string
  budget: { maxQueries: number; maxSources: number }
  createdAt: string
}

export type ResearchCredibility = {
  tier: string
  verified: boolean
  detail?: string
}

export type ResearchSourceView = {
  id: string
  url: string
  title: string
  authors?: string[]
  year?: number
  doi?: string
  fetchedAt: string
  credibility: ResearchCredibility
}

export type ResearchClaimView = {
  id: string
  text: string
  sourceIds: string[]
  excerpts: string[]
  confidence: 'high' | 'moderate' | 'low'
  status: string
}

export type ResearchReportView = {
  reportId: string
  question: string
  language: 'id' | 'en'
  sections: Array<{ id: string; title: string; claimIds: string[] }>
  claims: ResearchClaimView[]
  sources: ResearchSourceView[]
  conflicts: Array<{ topic: string; positions: Array<{ sourceId: string; stance: string }> }>
  limitations: string[]
  summary: string
  bibliography: { apa: string[]; ieee: string[] }
  budget: { queriesUsed: number; sourcesFetched: number }
  verification: { claimsVerified: number; claimsDropped: number; gatePassed: boolean }
}

export type ResearchProgressEvent = {
  stage: string
  detail: string
  at: number
}

/** Konten satu sumber riset untuk preview inline (embed browser / mode baca). */
export type ResearchSourceContent = {
  url: string
  title: string
  text: string
  cached: boolean
  isPdf: boolean
  frameable: boolean
}

/** One verified finding: prose plus the cell refs backing every number in it. */
export type InsightFinding = {
  text: string
  refs: string[]
}

/**
 * The insight report (POST /sheets/analyze/run): narrated only around
 * numbers that passed the verify gate, each carrying its cell ref.
 */
export type InsightReport = {
  question: string
  findings: InsightFinding[]
  recommendations: string[]
  verifiedAt: string
  verifySummary: string
}

/** The verify gate's verdict on an analysis run (only this path lets numbers into the report). */
export type AnalysisVerify = {
  ok: boolean
  summary: string
  errors: Array<{ sheet?: string; cell?: string; message: string; [key: string]: unknown }>
  warnings: Array<{ sheet?: string; cell?: string; message: string; [key: string]: unknown }>
}

/** Verdict of POST /sheets/analyze/run. */
export type AnalysisRunResult = {
  verify: AnalysisVerify
  report: InsightReport
  exported?: unknown
}

/** Verdict of POST /slides/deck/reset (Slide new chat's deck reset). */
export type DeckResetResult = {
  root: string
  /** Workspace-relative archive path (`.daedalus/deck-archive/<timestamp>`) of the deck moved aside, null when there was no deck. */
  archived: string | null
  /** True when a staged outline run was settled to make room for the fresh start. */
  staged_abandoned: boolean
}

/** Verdict of POST /slides/deck/generate (the Outline panel's Buat button). */
export type DeckGenerateResult = {
  root: string
  task_id?: string
  outcome: 'success' | 'partial' | 'failed'
  summary: string
  exported: { path: string; bytes: number; slides: number } | null
}

export type { DocumentState }

/**
 * Dokumen Pratinjau status: the composed DOCX (kind 'compose', Susun)
 * or the Tata ulang result (kind 'style') rendered by a local engine
 * into per-page images, cached under a hash of the document state.
 * Engines: Microsoft Word (COM) on Windows, else LibreOffice
 * (soffice/pdftoppm) — server-selected, named in `engine`.
 * `unavailable` means neither is installed; `stale` means the
 * document changed since the cached render.
 */
export type DokumenPreviewStatus = {
  root: string
  available: boolean
  status: 'unavailable' | 'idle' | 'rendering' | 'ready' | 'stale' | 'error'
  engine: 'libreoffice' | 'word' | null
  kind: 'compose' | 'style'
  key: string | null
  pages: number
  pageUrls?: string[]
  error?: string
  renderedAt?: string
}

/** Verdict of POST /dokumen/reset (Dokumen new chat's full reset). */
export type DokumenResetResult = {
  root: string
  /** Workspace-relative archive path (`.daedalus/dokumen-archive/<ts>-<slug>`) of the document moved aside, null when there was none. */
  archived: string | null
  staged_abandoned: boolean
}

export type DokumenBlocksResult = {
  root: string
  sourceId: string
  pages: number
  pageSizes: Array<{ width: number; height: number }>
  blocks: Array<{ page: number; text: string; bbox?: [number, number, number, number] }>
}

export type DokumenReleaseResult = {
  root: string
  released: boolean
  applied?: string
  path?: string
  document?: DocumentState
}

export type DokumenExportResult = {
  root: string
  result: { format: string; path: string; recordCount: number; heldBack: number; bytes?: number }
  document: DocumentState
}

/** Base for direct fetches (PDF bytes for the canvas) — same origin in production. */
export function dokumenSourceFileUrl(root: string, sourceId: string): string {
  return withToken(`${BASE}/dokumen/source-file?root=${encodeURIComponent(root)}&sourceId=${encodeURIComponent(sourceId)}`)
}

/** Verdict of POST /sheets/workbook/reset (Spreadsheet new chat's reset). */
export type WorkbookResetResult = {
  root: string
  /** Workspace-relative archive path (`.daedalus/workbook-archive/<timestamp>`), null when there was no workbook. */
  archived: string | null
  /** True when a staged blueprint run was settled for the fresh start. */
  staged_abandoned: boolean
}

/** Verdict of POST /sheets/workbook/generate (the Blueprint panel's Buat button). */
export type WorkbookGenerateResult = {
  root: string
  task_id?: string
  outcome: 'success' | 'partial' | 'failed'
  summary: string
  exported: { path: string; bytes: number; sheets: number } | null
}

export const api = {
  health: () => request<{ status: string; service: string; active_tasks: number }>('/health'),

  /** Kill switch (Fase 4.3): read state / engage-disengage (auth-protected API). */
  killSwitch: () => request<{ engaged: boolean; at?: string; by?: string; reason?: string; active_tasks: number }>('/kill-switch'),
  setKillSwitch: (engaged: boolean) =>
    request<{ engaged: boolean; cancelled_tasks: number }>('/kill-switch', { method: 'POST', body: JSON.stringify({ engaged, reason: 'web top-bar' }) }),

  /** The workspace's active Dokumen document (null = none yet). */
  dokumenDocument: (root: string) =>
    request<{ root: string; document: DocumentState | null }>(`/dokumen/document?root=${encodeURIComponent(root)}`),

  /** Parsed provenance blocks for one source (the canvas source view). */
  dokumenBlocks: (root: string, sourceId: string) =>
    request<DokumenBlocksResult>(`/dokumen/blocks?root=${encodeURIComponent(root)}&sourceId=${encodeURIComponent(sourceId)}`),

  /** Attach workspace files as sources (copied in, hash-deduped, parsed natively at once). */
  dokumenSources: (root: string, paths: string[]) =>
    request<{ root: string; document: DocumentState }>('/dokumen/sources', { method: 'POST', body: JSON.stringify({ root, paths }) }),

  /** Save Panel Skema edits (fields/target); optionally also store as the saved schema for a document kind. */
  dokumenSchema: (root: string, schema: unknown, saveTemplate = false) =>
    request<{ root: string; document: DocumentState }>('/dokumen/schema', { method: 'POST', body: JSON.stringify({ root, schema, save_template: saveTemplate }) }),

  /** Saved per-document-kind schema templates (written by dokumenSchema with saveTemplate=true). */
  dokumenSchemaTemplates: (root: string) =>
    request<{ root: string; templates: SavedSchema[] }>(
      `/dokumen/schema-templates?root=${encodeURIComponent(root)}`,
    ),

  /** The panel release buttons: Ekstrak / Susun / Terapkan. */
  dokumenRelease: (root: string) =>
    request<DokumenReleaseResult>('/dokumen/release', { method: 'POST', body: JSON.stringify({ root }) }),

  /** One field correction from the grid (re-validated deterministically server-side). */
  dokumenField: (root: string, recordId: string, field: string, value: string | number | boolean | null) =>
    request<{ root: string; document: DocumentState; record: DocumentState['records'][number] }>('/dokumen/field', {
      method: 'POST',
      body: JSON.stringify({ root, record_id: recordId, field, value }),
    }),

  /** Save Panel Outline edits (titles + thesis points) before Susun. */
  dokumenOutline: (root: string, sections: Array<{ id: string; title: string; thesisPoints: string[] }>) =>
    request<{ root: string; document: DocumentState }>('/dokumen/outline', { method: 'POST', body: JSON.stringify({ root, sections }) }),

  /** Save a user prose edit on one composed section. */
  dokumenSection: (root: string, id: string, prose: string) =>
    request<{ root: string; document: DocumentState }>('/dokumen/section', { method: 'POST', body: JSON.stringify({ root, id, prose }) }),

  /** Verified-only data export (the gate counts held-back records, never mixes them in). */
  dokumenExportData: (root: string, format: 'json' | 'csv' | 'xlsx') =>
    request<DokumenExportResult>('/dokumen/export-data', { method: 'POST', body: JSON.stringify({ root, format }) }),

  /** Direct download URL for a document export file (Content-Disposition attachment). */
  dokumenExportDownloadUrl: (root: string, path: string) => withToken(`/dokumen/export/download${query({ root, path })}`),

  /** Compose export (DOCX native render; PDF via LibreOffice when present). */
  dokumenExportDocument: (root: string, format: 'docx' | 'pdf') =>
    request<DokumenExportResult>('/dokumen/export-document', { method: 'POST', body: JSON.stringify({ root, format }) }),

  /** Deterministic DOCX style inspection + optional staged-op proposal for an instruction. */
  dokumenStyleInspect: (root: string, path: string, instruction?: string) =>
    request<{ root: string; state: unknown; ops: Array<{ id: string; target: string; before: string; after: string; applied: boolean }> }>('/dokumen/style-inspect', {
      method: 'POST',
      body: JSON.stringify({ root, path, ...(instruction ? { instruction } : {}) }),
    }),

  /** Dokumen new chat: archive the active document aside (never deleted) and settle any staged gate. */
  dokumenReset: (root: string) =>
    request<DokumenResetResult>('/dokumen/reset', { method: 'POST', body: JSON.stringify({ root }) }),

  /** Dokumen Pratinjau: status of the local-engine render of the composed/re-laid-out DOCX. */
  dokumenPreview: (root: string, kind: 'compose' | 'style') =>
    request<DokumenPreviewStatus>(`/dokumen/preview${query({ root, kind })}`),

  /** Dokumen Pratinjau: queue a render of the current document state (returns immediately; poll dokumenPreview). */
  dokumenPreviewRender: (root: string, kind: 'compose' | 'style') =>
    request<DokumenPreviewStatus>('/dokumen/preview', { method: 'POST', body: JSON.stringify({ root, kind }) }),

  /** Cache-busting URL of one rendered preview page (server-provided pageUrls already carry the key). */
  dokumenPreviewPageUrl: (root: string, key: string, page: number) => withToken(`/dokumen/preview/page${query({ root, key, page: String(page) })}`),

  settings: () => request<SettingsResponse>('/settings'),

  updateSettings: (input: UpdateSettingsInput) =>
    request<SettingsResponse>('/settings', { method: 'PUT', body: JSON.stringify(input) }),

  session: () => request<{ session: SessionState }>('/session'),

  /** PUT /session: thinkingLevel is the current setting; `thinking` stays accepted as the deprecated boolean alias. */
  updateSession: (input: { thinkingLevel?: ThinkingLevel; thinking?: boolean; providerId?: string; model?: string } & Record<string, unknown>) =>
    request<{ session: SessionState }>('/session', { method: 'PUT', body: JSON.stringify(input) }),

  setMode: (mode: AgentMode) =>
    request<{ session: SessionState }>('/session/mode', { method: 'POST', body: JSON.stringify({ mode }) }),

  cycleMode: () => request<{ session: SessionState }>('/session/mode', { method: 'POST', body: JSON.stringify({ cycle: true }) }),

  setAutoApprove: (enabled: boolean) =>
    request<{ session: SessionState }>('/session/auto-approve', { method: 'POST', body: JSON.stringify({ enabled }) }),

  providers: () => request<{ providers: ProviderPublic[]; presets: ProviderPreset[]; keyStorage?: { backend: string; warning: string | null } }>('/providers'),

  createProvider: (input: ProviderInput) =>
    request<{ provider: ProviderConfigPublic }>('/providers', { method: 'POST', body: JSON.stringify(input) }),

  updateProvider: (id: string, input: ProviderInput) =>
    request<{ provider: ProviderConfigPublic }>(`/providers/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify(input),
    }),

  deleteProvider: (id: string) => request<{ removed: boolean; id: string }>(`/providers/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  setProviderEnabled: (id: string, enabled: boolean) =>
    request<{ provider: ProviderConfigPublic }>(`/providers/${encodeURIComponent(id)}/enabled`, {
      method: 'POST',
      body: JSON.stringify({ enabled }),
    }),

  testProvider: (id: string) => request<ProviderTestResult>(`/providers/${encodeURIComponent(id)}/test`, { method: 'POST' }),

  models: (providerId?: string) =>
    request<{ models: ProviderModel[]; session: SessionState; count: number }>(`/models${query({ provider_id: providerId })}`),

  listTasks: () => request<{ tasks: TaskSummary[]; count: number }>('/tasks'),

  /** Start a fresh chat conversation for a workspace. */
  createConversation: (root: string) =>
    request<{ conversation: Conversation }>('/conversations', { method: 'POST', body: JSON.stringify({ root }) }),

  /** Load one conversation (turns included) to render/restore the session. */
  getConversation: (root: string, id: string) =>
    request<{ conversation: Conversation }>(`/conversations/${encodeURIComponent(id)}${query({ root })}`),

  /** Conversations for a workspace, newest first — used to restore the latest session. */
  listConversations: (root: string) =>
    request<{ conversations: Conversation[]; count: number; root: string }>(`/conversations${query({ root })}`),

  createTask: (input: CreateTaskInput) =>
    request<{ id: string; goal: string; repo_path: string; created_at: string }>('/tasks', {
      method: 'POST',
      body: JSON.stringify(input),
    }),

  task: (taskId: string) => request<TaskSnapshot>(`/tasks/${encodeURIComponent(taskId)}`),

  taskEvents: (taskId: string) => request<{ events: Event[]; count: number; task: TaskSummary }>(`/tasks/${encodeURIComponent(taskId)}/events`),

  /** Bundled slide templates (design directions) shipped with the install. */
  slideTemplates: () => request<{ templates: SlideTemplateInfo[] }>('/slides/templates'),

  /** Built-in design templates ("Template bawaan") from core's registry. */
  builtinTemplates: () => request<{ templates: BuiltinTemplateInfo[] }>('/slides/builtin-templates'),

  /** The workspace deck via the core-gated slide API (404 when no deck exists). */
  deck: (root: string) => request<{ root: string; deck: import('@s3r3/core').DeckSpec }>(`/slides/deck${query({ root })}`),

  /** Imported PPT templates stored in this workspace (.daedalus/slide-templates/). */
  pptTemplates: (root: string) => request<{ root: string; templates: PptTemplateInfo[] }>(`/slides/ppt-templates${query({ root })}`),

  /** Upload a .pptx to extract its design into a reusable template. */
  pptTemplateUpload: (root: string, file: File) => {
    const form = new FormData()
    form.set('root', root)
    form.set('file', file)
    return request<{ root: string; template: PptTemplateInfo }>('/slides/ppt-templates', { method: 'POST', body: form })
  },

  /** Delete one imported PPT template (decks already restyled keep their copied tokens). */
  pptTemplateDelete: (root: string, id: string) =>
    request<{ root: string; id: string; deleted: boolean }>('/slides/ppt-templates/delete', {
      method: 'POST',
      body: JSON.stringify({ root, id }),
    }),

  /** Thumbnail URL for an imported template's extracted master background. */
  pptTemplateBackgroundUrl: (root: string, id: string) => `/slides/ppt-templates/background${query({ root, id })}`,

  /** URL of one stored asset of an imported template (v2 page backgrounds and slot pictures). */
  pptTemplateAssetUrl: (root: string, id: string, file: string) => `/slides/ppt-templates/asset${query({ root, id, file })}`,

  /** Apply a bundled or imported template (or accent/dark) to the open deck; the server validates and returns the fresh deck. */
  deckTheme: (root: string, input: { template_id?: string; custom_template_id?: string; design_id?: string; accent?: string; dark?: boolean }) =>
    request<{ root: string; deck: import('@s3r3/core').DeckSpec }>('/slides/deck/theme', {
      method: 'POST',
      body: JSON.stringify({ root, ...input }),
    }),

  deckAddSlide: (root: string, input: { layout: string; content?: Record<string, unknown>; index?: number }) =>
    request<{ root: string; deck: import('@s3r3/core').DeckSpec; slide_id: string }>('/slides/deck/slide/add', {
      method: 'POST',
      body: JSON.stringify({ root, ...input }),
    }),

  deckRegenerateSlide: (root: string, slideId: string, input: { model?: string; provider_id?: string } = {}) =>
    request<{ root: string; deck: import('@s3r3/core').DeckSpec; slide_id: string }>('/slides/deck/regenerate', {
      method: 'POST',
      body: JSON.stringify({ root, slide_id: slideId, ...input }),
    }),

  deckUpdateSlide: (root: string, slideId: string, input: { content?: Record<string, unknown>; layout?: string; positions?: Record<string, import('@s3r3/core').BlockPosition> | null; notes?: string | null }) =>
    request<{ root: string; deck: import('@s3r3/core').DeckSpec }>('/slides/deck/slide/update', {
      method: 'POST',
      body: JSON.stringify({ root, slide_id: slideId, ...input }),
    }),

  deckDeleteSlide: (root: string, slideId: string) =>
    request<{ root: string; deck: import('@s3r3/core').DeckSpec }>('/slides/deck/slide/delete', {
      method: 'POST',
      body: JSON.stringify({ root, slide_id: slideId }),
    }),

  deckMoveSlide: (root: string, slideId: string, toIndex: number) =>
    request<{ root: string; deck: import('@s3r3/core').DeckSpec }>('/slides/deck/slide/move', {
      method: 'POST',
      body: JSON.stringify({ root, slide_id: slideId, to_index: toIndex }),
    }),

  /**
   * Slide new chat's reset: archive the current deck aside (never
   * deleted) and settle any staged outline, so the next prompt starts
   * from an empty deck. Rejects while a generation is actively filling.
   */
  deckReset: (root: string) =>
    request<DeckResetResult>('/slides/deck/reset', { method: 'POST', body: JSON.stringify({ root }) }),

  /** List archived decks (new-chat resets) under .daedalus/deck-archive/. */
  deckArchives: (root: string) =>
    request<{ root: string; archives: DeckArchiveInfo[] }>(`/slides/deck/archive${query({ root })}`),

  /**
   * Restore an archived deck: the current deck is archived aside first
   * (same naming as new-chat reset — never destructive), then the
   * archive is copied back over deck/.
   */
  deckArchiveRestore: (root: string, name: string) =>
    request<{ root: string; deck: import('@s3r3/core').DeckSpec }>('/slides/deck/archive/restore', {
      method: 'POST',
      body: JSON.stringify({ root, name }),
    }),

  /**
   * The Outline panel's Buat button: generate the staged outline deck
   * (fill → validate → export) with the settled template. The server
   * answers with the run's verdict once generation settles.
   */
  deckGenerate: (root: string, input: { template_id?: string; design_id?: string } = {}) =>
    request<DeckGenerateResult>('/slides/deck/generate', {
      method: 'POST',
      body: JSON.stringify({ root, ...(input.template_id ? { template_id: input.template_id } : {}), ...(input.design_id ? { design_id: input.design_id } : {}) }),
    }),

  /** Export the open deck to PDF (via the .pptx exporter + LibreOffice headless). */
  deckExportPdf: (root: string) =>
    request<DeckExportResult>('/slides/deck/export-pdf', {
      method: 'POST',
      body: JSON.stringify({ root }),
    }),

  /** The workspace workbook via the core-gated sheet API (404 when no workbook exists). */
  workbook: (root: string) => request<{ root: string; workbook: import('@s3r3/core').WorkbookSpec }>(`/sheets/workbook${query({ root })}`),

  /** Persist a canvas-edited workbook; the server validates (422 writes nothing). */
  workbookSave: (root: string, workbook: import('@s3r3/core').WorkbookSpec) =>
    request<{ root: string; workbook: import('@s3r3/core').WorkbookSpec }>('/sheets/workbook', {
      method: 'POST',
      body: JSON.stringify({ root, workbook }),
    }),

  /**
   * The Blueprint panel's Buat button: build the staged blueprint
   * (build → verify → export). The server answers with the run's verdict.
   */
  workbookGenerate: (root: string, input: { model?: string; provider_id?: string } = {}) =>
    request<WorkbookGenerateResult>('/sheets/workbook/generate', {
      method: 'POST',
      body: JSON.stringify({ root, ...(input.model ? { model: input.model } : {}), ...(input.provider_id ? { provider_id: input.provider_id } : {}) }),
    }),

  /**
   * Spreadsheet new chat's reset: archive the current workbook aside
   * (never deleted) and settle any staged blueprint.
   */
  workbookReset: (root: string) =>
    request<WorkbookResetResult>('/sheets/workbook/reset', { method: 'POST', body: JSON.stringify({ root }) }),

  /** Open a workspace .csv/.xlsx as the editable workbook (imported into workbook/workbook.json). */
  workbookOpen: (root: string, path: string) =>
    request<{ root: string; workbook: import('@s3r3/core').WorkbookSpec }>('/sheets/workbook/open', {
      method: 'POST',
      body: JSON.stringify({ root, path }),
    }),

  /** On-demand export (grid toolbar): XLSX for the whole workbook or CSV per sheet. */
  workbookExport: (root: string, input: { format: 'xlsx' | 'csv'; sheet?: string }) =>
    request<{ root: string; records: import('@s3r3/core').SheetExportRecord[] }>('/sheets/workbook/export', {
      method: 'POST',
      body: JSON.stringify({ root, format: input.format, ...(input.sheet ? { sheet: input.sheet } : {}) }),
    }),

  /** Go sidecar availability for native chart/pivot injection (honest export notes). */
  workbookSidecar: () => request<{ available: boolean; version: string | null; path: string | null }>('/sheets/workbook/sidecar'),

  /**
   * Verify on demand (the toolbar's Verify button): the deterministic
   * gate — export + core evaluator + LibreOffice recalc arm when
   * present — persisted onto workbook.verify, no model call.
   */
  workbookVerify: (root: string) =>
    request<{ root: string; verify: import('@s3r3/core').VerifyReport; record: import('@s3r3/core').SheetExportRecord }>(
      '/sheets/workbook/verify',
      { method: 'POST', body: JSON.stringify({ root }) },
    ),

  /** Workbook checkpoints: previous states of workbook.json (.daedalus/workbook-history). */
  workbookCheckpoints: (root: string) =>
    request<{ checkpoints: import('@s3r3/core').WorkbookCheckpoint[]; count: number }>(
      `/sheets/workbook/checkpoints${query({ root })}`,
    ),

  /**
   * Restore a workbook checkpoint by name. Never destructive: the
   * current state is snapshotted into history first.
   */
  workbookRestore: (root: string, name: string) =>
    request<{ root: string; name: string; workbook: import('@s3r3/core').WorkbookSpec }>('/sheets/workbook/restore', {
      method: 'POST',
      body: JSON.stringify({ root, name }),
    }),

  /** Download URL for an exported file inside workbook/. */
  workbookDownloadUrl: (root: string, path: string) => withToken(`/sheets/workbook/download${query({ root, path })}`),

  /** Pratinjau: status of the engine render (Excel/LibreOffice) of the current workbook state. */
  workbookPreview: (root: string) => request<WorkbookPreviewStatus>(`/sheets/workbook/preview${query({ root })}`),

  /** Pratinjau: queue a render of the current workbook state (returns immediately; poll workbookPreview). */
  workbookPreviewRender: (root: string) =>
    request<WorkbookPreviewStatus>('/sheets/workbook/preview', { method: 'POST', body: JSON.stringify({ root }) }),

  /** URL of one rendered preview page (server-provided pageUrls already carry the key). */
  workbookPreviewPageUrl: (root: string, key: string, page: number) => withToken(`/sheets/workbook/preview/page${query({ root, key, page: String(page) })}`),

  /**
   * Mode Analis: stage an analysis plan. The dataset rides inline in the
   * request body (CSV text / XLSX base64 / current workbook) — it is
   * never uploaded as a workspace file first. The server answers with
   * the plan staged for review; nothing computes until
   * sheetsAnalyzeRun releases it.
   */
  sheetsAnalyzePlan: (question: string, dataset: AnalysisDataset) =>
    request<AnalysisPlanResult>('/sheets/analyze/plan', {
      method: 'POST',
      body: JSON.stringify({ question, dataset }),
    }),

  /**
   * Mode Analis: run a staged plan (compute → verify → insight report).
   * The server answers 410 plan_expired when the plan is gone and 422
   * verify_failed (with issues) when the verify gate refuses the
   * numbers — in both cases no report is produced.
   */
  sheetsAnalyzeRun: (planId: string) =>
    request<AnalysisRunResult>('/sheets/analyze/run', {
      method: 'POST',
      body: JSON.stringify({ planId }),
    }),

  /** Mode Analis: re-read a staged plan (e.g. after a reload). 404 when it is gone. */
  sheetsAnalyzeGetPlan: (planId: string) =>
    request<{ plan: AnalysisPlan; profiles: unknown; question: string }>(`/sheets/analyze/plan/${encodeURIComponent(planId)}`),

  /**
   * Agentic Research: stage a research plan (the single confirmation
   * gate). The server answers with the plan staged for review in the
   * left panel; nothing runs until researchRun releases it.
   */
  researchPlan: (question: string) =>
    request<ResearchPlanResult>('/research/plan', {
      method: 'POST',
      body: JSON.stringify({ question }),
    }),

  /**
   * Agentic Research: run a staged plan ("Jalankan riset"). The server
   * answers 410 plan_expired when the plan is gone and 422 verify_failed
   * (with issues) when the verify gate refuses the claims — in both
   * cases no report is produced.
   */
  researchRun: (planId: string) =>
    request<{ report: ResearchReportView }>('/research/run', {
      method: 'POST',
      body: JSON.stringify({ planId }),
    }),

  /** Agentic Research: re-read a staged plan (e.g. after a reload). 404 when it is gone. */
  researchGetPlan: (planId: string) =>
    request<{ planId: string; plan: ResearchPlanSpec; question: string }>(`/research/plan/${encodeURIComponent(planId)}`),

  /** Agentic Research: fetch a completed report by id. 404 when unknown/expired. */
  researchGetReport: (reportId: string) =>
    request<{ report: ResearchReportView }>(`/research/report/${encodeURIComponent(reportId)}`),

  /** Agentic Research: live progress events for a run (polled while running). */
  researchProgress: (planId: string) =>
    request<{ events: ResearchProgressEvent[] }>(`/research/progress/${encodeURIComponent(planId)}`),

  /**
   * Agentic Research: status run per planId — recovery bila request
   * researchRun putus di tengah jalan. 'running' | 'done'+reportId | 'idle'.
   */
  researchRunStatus: (planId: string) =>
    request<{ status: 'running' | 'done' | 'idle'; reportId?: string }>(
      `/research/run-status/${encodeURIComponent(planId)}`,
    ),
  /**
   * Agentic Research: konten satu sumber untuk preview inline di panel
   * tengah. PDF tidak di-fetch (klien me-embed URL langsung).
   */
  researchSourceContent: (reportId: string, sourceId: string) =>
    request<{ content: ResearchSourceContent }>(
      `/research/report/${encodeURIComponent(reportId)}/source/${encodeURIComponent(sourceId)}/content`,
    ),

  /**
   * Export the open deck to .pptx through core's native exporter. A
   * choice wears another design for this file only (built-in re-dress
   * or imported-template pour); the deck on disk never changes.
   */
  deckExport: (root: string, choice?: { design_id?: string; custom_template_id?: string }) =>
    request<DeckExportResult>('/slides/deck/export', {
      method: 'POST',
      body: JSON.stringify({ root, ...(choice?.design_id ? { design_id: choice.design_id } : {}), ...(choice?.custom_template_id ? { custom_template_id: choice.custom_template_id } : {}) }),
    }),

  /** Direct download URL for an exported deck file (deck/*.pptx or deck/*.pdf). */
  deckDownloadUrl: (root: string, path: string) => withToken(`/slides/deck/download${query({ root, path })}`),

  /** Pratinjau Asli: status of the LibreOffice render of the current deck state. */
  deckPreview: (root: string) => request<DeckPreviewStatus>(`/slides/deck/preview${query({ root })}`),

  /** Pratinjau Asli: queue a render of the current deck state (returns immediately; poll deckPreview). */
  deckPreviewRender: (root: string) =>
    request<DeckPreviewStatus>('/slides/deck/preview', { method: 'POST', body: JSON.stringify({ root }) }),

  /** Cache-busting URL of one rendered preview page (server-provided pageUrls already carry the key). */
  deckPreviewPageUrl: (root: string, key: string, page: number) => withToken(`/slides/deck/preview/page${query({ root, key, page: String(page) })}`),
  deckAssetUrl: (root: string, name: string) => withToken(`/slides/deck/asset${query({ root, name })}`),
  deckUploadAsset: (root: string, file: File) => {
    const form = new FormData()
    form.set('root', root)
    form.set('file', file)
    return request<DeckAssetUploadResult>('/slides/deck/asset', { method: 'POST', body: form })
  },

  extensionsStatus: (root: string, fresh = false) =>
    request<ExtensionStatus>(`/extensions/status${query({ root, ...(fresh ? { fresh: '1' } : {}) })}`),

  /** Enable/disable one skill for a workspace (writes the shared .daedalus/skills.json). */
  toggleSkill: (input: { root: string; name: string; disabled: boolean }) =>
    request<{ root: string; name: string; disabled: boolean; disabledSkills: string[] }>('/extensions/skills/toggle', {
      method: 'POST',
      body: JSON.stringify(input),
    }),

  review: (input: { root: string; task_id?: string; model?: string; provider_id?: string }) =>
    request<ReviewResponse>('/review', { method: 'POST', body: JSON.stringify(input) }),

  report: (taskId: string) => request<{ report: FinalReport }>(`/tasks/${encodeURIComponent(taskId)}/report`),

  changes: (taskId: string) => request<{ changes: FileChange[]; count: number }>(`/tasks/${encodeURIComponent(taskId)}/changes`),

  /** Pre-mutation backups the task recorded (the CLI `restore` command's data). */
  checkpoints: (taskId: string) =>
    request<{ checkpoints: TaskCheckpoint[]; count: number }>(`/tasks/${encodeURIComponent(taskId)}/checkpoints`),

  /** Rewind the task's recorded files to their checkpointed state. Destructive — the UI asks first. */
  restoreTask: (taskId: string, root?: string) =>
    request<{ restored: string[]; deleted: string[] }>(`/tasks/${encodeURIComponent(taskId)}/restore`, {
      method: 'POST',
      body: JSON.stringify({ ...(root ? { root } : {}) }),
    }),

  /** Git checkpoints under hidden refs (Fase 4.1), all tasks in the workspace. */
  gitCheckpoints: (root: string) =>
    request<{ checkpoints: GitCheckpointInfo[]; count: number }>(`/git-checkpoints${query({ root })}`),

  createGitCheckpoint: (root: string, taskId: string, label?: string) =>
    request<{ checkpoint: GitCheckpointInfo }>('/git-checkpoints', {
      method: 'POST',
      body: JSON.stringify({ root, task_id: taskId, ...(label ? { label } : {}) }),
    }),

  /** Destructive restore (file/task/workspace scope); server requires confirm + kill switch off. */
  restoreGitCheckpoint: (root: string, body: { task_id: string; checkpoint_id: string; scope: 'file' | 'task' | 'workspace'; path?: string; confirm: true }) =>
    request<{ restored: string[]; deleted: string[]; scope: string }>('/git-checkpoints/restore', {
      method: 'POST',
      body: JSON.stringify({ root, ...body }),
    }),

  taskAttachments: (taskId: string) => request<TaskAttachmentsResponse>(`/tasks/${encodeURIComponent(taskId)}/attachments`),

  cancelTask: (taskId: string) =>
    request<{ cancelled: boolean; task_id: string }>(`/tasks/${encodeURIComponent(taskId)}/cancel`, { method: 'POST' }),

  approve: (taskId: string, key: PermissionKey, decision: 'grant' | 'deny', remember: boolean) =>
    request<{ success: boolean; decision: string; remember: boolean }>(`/tasks/${encodeURIComponent(taskId)}/approve`, {
      method: 'POST',
      body: JSON.stringify({ key, decision, remember }),
    }),

  /**
   * Decide one pending approval by its id. `allow_remember` stores the exact
   * pattern shown on the card for the rest of this server session; `decline`
   * can carry the user's redirect text, and a command can run edited args.
   */
  decideApproval: (
    taskId: string,
    approvalId: string,
    decision: 'allow' | 'allow_remember' | 'decline',
    extra?: { note?: string; editedArgs?: Record<string, unknown> },
  ) =>
    request<{ success: boolean; decision: string; approval_id: string }>(
      `/tasks/${encodeURIComponent(taskId)}/approvals/${encodeURIComponent(approvalId)}`,
      { method: 'POST', body: JSON.stringify({ decision, ...(extra ?? {}) }) },
    ),

  /**
   * Answer one pending user question (the Plan mode ask_user card): the
   * answer is delivered to the agent verbatim — a chosen option's label or
   * the user's own typed text.
   */
  answerQuestion: (taskId: string, questionId: string, answer: string) =>
    request<{ success: boolean; question_id: string }>(
      `/tasks/${encodeURIComponent(taskId)}/questions/${encodeURIComponent(questionId)}`,
      { method: 'POST', body: JSON.stringify({ answer }) },
    ),

  roots: () => request<{ roots: WorkspaceRoot[]; cwd: string }>('/workspace/roots'),

  tree: (root: string, path = '.', depth = 2) =>
    request<WorkspaceTreeNode>(`/workspace/tree${query({ root, path, depth })}`),

  list: (root: string, path = '.') => request<{ path: string; items: WorkspaceEntry[] }>(`/workspace/list${query({ root, path })}`),

  file: (root: string, path: string) => request<WorkspaceFile>(`/workspace/file${query({ root, path })}`),

  gitStatus: (root: string) => request<WorkspaceGitStatus>(`/workspace/git-status${query({ root })}`),

  gitRevert: (root: string, path: string) =>
    request<{ reverted: string; root: string }>('/workspace/git-revert', {
      method: 'POST',
      body: JSON.stringify({ root, path }),
    }),

  /** Plan documents the Plan-mode flow wrote under .daedalus/plans (chips above the composer). */
  plans: (root: string) => request<WorkspacePlans>(`/workspace/plans${query({ root })}`),

  files: (root: string) => request<WorkspaceFiles>(`/workspace/files${query({ root })}`),

  createWorkspace: (input: { root?: string; path?: string; name?: string }) =>
    request<{ path: string; name: string; root?: string; session: SessionState }>('/workspace/create', {
      method: 'POST',
      body: JSON.stringify(input),
    }),

  createFolder: (root: string, path: string) =>
    request<{ path: string; absolute: string; root: string }>('/workspace/folders', {
      method: 'POST',
      body: JSON.stringify({ root, path }),
    }),

  createFile: (root: string, path: string, content = '', overwrite = false) =>
    request<{ path: string; absolute: string; root: string; size: number }>('/workspace/files', {
      method: 'POST',
      body: JSON.stringify({ root, path, content, overwrite }),
    }),

  renameWorkspaceEntry: (root: string, from: string, to: string) =>
    request<{ from: string; to: string; root: string }>('/workspace/rename', {
      method: 'POST',
      body: JSON.stringify({ root, from, to }),
    }),

  saveFile: (root: string, path: string, content: string) =>
    request<{ path: string; absolute: string; root: string }>('/workspace/file', {
      method: 'PUT',
      body: JSON.stringify({ root, path, content }),
    }),

  pins: (root: string) => request<WorkspacePins>(`/workspace/pins${query({ root })}`),

  savePins: (root: string, pins: string[]) =>
    request<WorkspacePins>('/workspace/pins', { method: 'PUT', body: JSON.stringify({ root, pins }) }),

  /** Terminal sessions for one workspace root (the agent sink is ensured server-side). */
  terminals: (root: string) => request<{ terminals: TerminalSession[]; root: string }>(`/terminals${query({ root })}`),

  createTerminal: (input: { root: string; kind?: 'user' | 'agent'; title?: string }) =>
    request<{ terminal: TerminalSession }>('/terminals', { method: 'POST', body: JSON.stringify(input) }),

  terminal: (id: string) => request<{ terminal: TerminalSession; output: string }>(`/terminals/${encodeURIComponent(id)}`),

  terminalInput: (id: string, data: string) =>
    request<{ terminal: TerminalSession }>(`/terminals/${encodeURIComponent(id)}/input`, {
      method: 'POST',
      body: JSON.stringify({ data }),
    }),

  terminalSignal: (id: string, signal: 'SIGINT' | 'SIGTERM') =>
    request<{ terminal: TerminalSession }>(`/terminals/${encodeURIComponent(id)}/signal`, {
      method: 'POST',
      body: JSON.stringify({ signal }),
    }),

  deleteTerminal: (id: string) =>
    request<{ killed: boolean; terminal: TerminalSession }>(`/terminals/${encodeURIComponent(id)}`, { method: 'DELETE' }),

  upload: (form: FormData) => request<UploadResponse>('/uploads', { method: 'POST', body: form }),

  uploadJson: (input: Record<string, unknown>) => request<UploadResponse>('/uploads', { method: 'POST', body: JSON.stringify(input) }),
}

export const apiBase = BASE