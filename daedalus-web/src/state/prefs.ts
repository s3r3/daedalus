import type { AgentMode, ToolRules } from '@s3r3/core'
import { AGENT_MODE_ORDER } from '@s3r3/core/interaction/modes'

/**
 * Browser-side persistence for the composer's run defaults (PLAN.md §3.4: the
 * gateway session is shared with the CLI, but the Web UI also remembers its
 * own defaults). Providers and the session live on the server (providers are
 * saved to disk there); these prefs only seed the composer, and every value
 * here is written into the next task payload the composer submits, so a
 * persisted value is a value that actually takes effect.
 *
 * 3-layer settings: thinking, max iterations, the model pool, and the pool
 * strategy moved to the server Settings layer, so they are gone from here.
 * Old saved values are tolerated — loadComposerPrefs ignores unknown keys,
 * so a stored 'round-robin' simply disappears with the pool.
 */
export type ComposerPrefs = {
  mode?: AgentMode
  autoApprove?: boolean
  providerId?: string
  model?: string
  /** Per-task token budget (positive int); empty = no cap. */
  tokenBudget?: number
  /** One-shot model override for the next task, `providerId::model`; empty = follow the session model. */
  taskModel?: string
  /** Per-task tool approval rules (allow → skip approval, ask → force it, deny → hard deny). */
  toolRules?: ToolRules
}

export const COMPOSER_PREFS_KEY = 'daedalus.web.composer-defaults.v1'

const MODES: ReadonlySet<string> = new Set(AGENT_MODE_ORDER)

/**
 * Local mirror of core's parseToolRules for stored prefs. The web layer
 * must not value-import the `@s3r3/core` barrel (it pulls node-only
 * modules like agent/tool-output into the browser bundle), so the tiny
 * trim/dedupe rule lives here instead of being shared.
 */
function parseStoredToolRules(input: unknown): ToolRules | undefined {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return undefined
  const record = input as Record<string, unknown>
  const parseList = (value: unknown): string[] | undefined => {
    if (value === undefined) return []
    if (!Array.isArray(value)) return undefined
    const seen = new Set<string>()
    for (const entry of value) {
      if (typeof entry !== 'string') return undefined
      const name = entry.trim()
      if (name.length > 0) seen.add(name)
    }
    return [...seen]
  }
  const allow = parseList(record.allow)
  const ask = parseList(record.ask)
  const deny = parseList(record.deny)
  if (allow === undefined || ask === undefined || deny === undefined) return undefined
  if (allow.length === 0 && ask.length === 0 && deny.length === 0) return undefined
  return { allow, ask, deny }
}

function defaultStorage(): Storage | undefined {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : undefined
  } catch {
    return undefined
  }
}

export function loadComposerPrefs(storage: Storage | undefined = defaultStorage()): ComposerPrefs {
  if (!storage) return {}
  try {
    const raw = storage.getItem(COMPOSER_PREFS_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as Record<string, unknown>
    const prefs: ComposerPrefs = {}
    if (typeof parsed.mode === 'string' && MODES.has(parsed.mode)) prefs.mode = parsed.mode as AgentMode
    if (typeof parsed.autoApprove === 'boolean') prefs.autoApprove = parsed.autoApprove
    if (typeof parsed.providerId === 'string') prefs.providerId = parsed.providerId
    if (typeof parsed.model === 'string') prefs.model = parsed.model
    if (typeof parsed.tokenBudget === 'number' && Number.isInteger(parsed.tokenBudget) && parsed.tokenBudget > 0) {
      prefs.tokenBudget = parsed.tokenBudget
    }
    if (typeof parsed.taskModel === 'string' && parsed.taskModel.trim()) prefs.taskModel = parsed.taskModel.trim()
    const toolRules = parseStoredToolRules(parsed.toolRules)
    if (toolRules) prefs.toolRules = toolRules
    // Unknown keys (thinking, maxIterations, modelPool, modelStrategy, …)
    // are ignored: the 3-layer restructure moved them server-side, and a
    // stored 'round-robin' simply disappears with the pool.
    return prefs
  } catch {
    return {}
  }
}

export function saveComposerPrefs(prefs: ComposerPrefs, storage: Storage | undefined = defaultStorage()): void {
  if (!storage) return
  try {
    storage.setItem(COMPOSER_PREFS_KEY, JSON.stringify(prefs))
  } catch {
    /* storage can be unavailable (private mode, quota); defaults just stay session-local */
  }
}

/**
 * Active product domain (Agentic Coding vs Agentic Slide vs Agentic
 * Spreadsheet). The domain only re-skins the workspace — center canvas
 * and panels — while the workspace, chat, and core stay shared, so the
 * choice is a view preference that belongs next to the other browser
 * prefs, not on the server.
 */
export type WebDomain = 'coding' | 'slide' | 'dokumen' | 'spreadsheet' | 'research'

export const DOMAIN_PREFS_KEY = 'daedalus.web.domain.v1'

const DOMAINS: ReadonlySet<string> = new Set(['coding', 'slide', 'dokumen', 'spreadsheet', 'research'])

export function loadDomain(storage: Storage | undefined = defaultStorage()): WebDomain {
  if (!storage) return 'coding'
  try {
    const value = storage.getItem(DOMAIN_PREFS_KEY)
    return value !== null && DOMAINS.has(value) ? (value as WebDomain) : 'coding'
  } catch {
    return 'coding'
  }
}

export type DokumenSubMode = 'ekstrak' | 'susun'

export const DOKUMEN_SUBMODE_KEY = 'daedalus.web.dokumen-submode.v1'

/** Document sub-mode (Extract/Compose) survives reload (UAT A2). */
export function loadDokumenSubMode(storage: Storage | undefined = defaultStorage()): DokumenSubMode {
  if (!storage) return 'ekstrak'
  try {
    return storage.getItem(DOKUMEN_SUBMODE_KEY) === 'susun' ? 'susun' : 'ekstrak'
  } catch {
    return 'ekstrak'
  }
}

export function saveDokumenSubMode(subMode: DokumenSubMode, storage: Storage | undefined = defaultStorage()): void {
  if (!storage) return
  try {
    storage.setItem(DOKUMEN_SUBMODE_KEY, subMode)
  } catch {
    /* unavailable storage just keeps the sub-mode session-local */
  }
}

export function saveDomain(domain: WebDomain, storage: Storage | undefined = defaultStorage()): void {
  if (!storage || !DOMAINS.has(domain)) return
  try {
    storage.setItem(DOMAIN_PREFS_KEY, domain)
  } catch {
    /* storage can be unavailable (private mode, quota); the domain just stays session-local */
  }
}

/**
 * The route is the source of truth for the active domain: '/slide' (and
 * anything under it) opens Agentic Slide, '/spreadsheet' opens Agentic
 * Spreadsheet, '/research' opens Agentic Research, every other path opens
 * Agentic Coding. The pathname wins over the persisted pref so a
 * shared/bookmarked URL lands in the domain it names; the pref only
 * mirrors the choice.
 */
export function domainFromPathname(pathname: string): WebDomain {
  if (pathname.startsWith('/slide')) return 'slide'
  if (pathname.startsWith('/dokumen')) return 'dokumen'
  if (pathname.startsWith('/spreadsheet')) return 'spreadsheet'
  if (pathname.startsWith('/research')) return 'research'
  return 'coding'
}

/** Canonical path for a domain — the inverse mapping used by the switcher. */
export function pathForDomain(domain: WebDomain): string {
  if (domain === 'slide') return '/slide'
  if (domain === 'dokumen') return '/dokumen'
  if (domain === 'spreadsheet') return '/spreadsheet'
  if (domain === 'research') return '/research'
  return '/'
}

/**
 * The active chat conversation per workspace root. The conversation itself
 * lives on the server (file-backed, shared with nothing else); the browser
 * only remembers WHICH one is open here so a reload returns to the same
 * session instead of stranding the user on an empty panel.
 */
export const CONVERSATION_KEY_PREFIX = 'daedalus.web.conversation.'

export function loadActiveConversationId(root: string, storage: Storage | undefined = defaultStorage()): string | null {
  if (!storage || !root) return null
  try {
    const value = storage.getItem(CONVERSATION_KEY_PREFIX + root)
    return value && value.trim() ? value : null
  } catch {
    return null
  }
}

export function saveActiveConversationId(root: string, id: string | null, storage: Storage | undefined = defaultStorage()): void {
  if (!storage || !root) return
  try {
    if (id) storage.setItem(CONVERSATION_KEY_PREFIX + root, id)
    else storage.removeItem(CONVERSATION_KEY_PREFIX + root)
  } catch {
    /* unavailable storage just keeps the pointer session-local */
  }
}

/** The persistable slice of a composer state — drafts and flags stay out. */
export function composerPrefsOf(composer: {
  mode: AgentMode
  autoApprove: boolean
  providerId: string
  model: string
  tokenBudget: number | undefined
  taskModel: string
  toolRules: ToolRules
}): ComposerPrefs {
  const prefs: ComposerPrefs = {
    mode: composer.mode,
    autoApprove: composer.autoApprove,
    providerId: composer.providerId,
    model: composer.model,
  }
  if (composer.tokenBudget !== undefined) prefs.tokenBudget = composer.tokenBudget
  if (composer.taskModel.trim()) prefs.taskModel = composer.taskModel.trim()
  if (composer.toolRules.allow.length > 0 || composer.toolRules.ask.length > 0 || composer.toolRules.deny.length > 0) {
    prefs.toolRules = composer.toolRules
  }
  return prefs
}

/**
 * Panel layout the user arranged by hand: the Chat panel's height and, when
 * the wide three-column layout is on screen, the two side column widths.
 * The user drags these once and expects them back on the next visit, so
 * they persist alongside the composer defaults — clamped to ranges that can
 * never collapse a panel out of reach.
 */
export const CHAT_HEIGHT_KEY = 'daedalus.web.chat-height.v1'
export const TERMINAL_HEIGHT_KEY = 'daedalus.web.terminal-height.v1'
export const WORKSPACE_PANEL_HEIGHT_KEY = 'daedalus.web.workspace-panel-height.v1'
export const COLUMN_WIDTHS_KEY = 'daedalus.web.column-widths.v1'

export const CHAT_HEIGHT = { min: 140, max: 720, default: 320 } as const
export const TERMINAL_HEIGHT = { min: 120, max: 560, default: 180 } as const
/** Workspace panel height in the left column; 0 = unset (shares the column evenly). */
export const WORKSPACE_PANEL_HEIGHT = { min: 140, max: 640, default: 0 } as const
export const COLUMN_WIDTHS = {
  left: { min: 240, max: 480, default: 320 },
  right: { min: 320, max: 560, default: 400 },
} as const

export type ColumnWidths = { left: number; right: number }

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.round(value)))
}

export function loadChatHeight(storage: Storage | undefined = defaultStorage()): number {
  if (!storage) return CHAT_HEIGHT.default
  try {
    const parsed = Number(storage.getItem(CHAT_HEIGHT_KEY))
    return Number.isFinite(parsed) && parsed > 0 ? clamp(parsed, CHAT_HEIGHT.min, CHAT_HEIGHT.max) : CHAT_HEIGHT.default
  } catch {
    return CHAT_HEIGHT.default
  }
}

export function saveChatHeight(height: number, storage: Storage | undefined = defaultStorage()): void {
  if (!storage) return
  try {
    storage.setItem(CHAT_HEIGHT_KEY, String(clamp(height, CHAT_HEIGHT.min, CHAT_HEIGHT.max)))
  } catch {
    /* unavailable storage just keeps the height session-local */
  }
}

export function loadTerminalHeight(storage: Storage | undefined = defaultStorage()): number {
  if (!storage) return TERMINAL_HEIGHT.default
  try {
    const parsed = Number(storage.getItem(TERMINAL_HEIGHT_KEY))
    return Number.isFinite(parsed) && parsed > 0 ? clamp(parsed, TERMINAL_HEIGHT.min, TERMINAL_HEIGHT.max) : TERMINAL_HEIGHT.default
  } catch {
    return TERMINAL_HEIGHT.default
  }
}

export function saveTerminalHeight(height: number, storage: Storage | undefined = defaultStorage()): void {
  if (!storage) return
  try {
    storage.setItem(TERMINAL_HEIGHT_KEY, String(clamp(height, TERMINAL_HEIGHT.min, TERMINAL_HEIGHT.max)))
  } catch {
    /* unavailable storage just keeps the height session-local */
  }
}

/** Persisted workspace-panel height; 0 means unset (the panel flexes). */
export function loadWorkspacePanelHeight(storage: Storage | undefined = defaultStorage()): number {
  if (!storage) return WORKSPACE_PANEL_HEIGHT.default
  try {
    const parsed = Number(storage.getItem(WORKSPACE_PANEL_HEIGHT_KEY))
    return Number.isFinite(parsed) && parsed > 0 ? clamp(parsed, WORKSPACE_PANEL_HEIGHT.min, WORKSPACE_PANEL_HEIGHT.max) : WORKSPACE_PANEL_HEIGHT.default
  } catch {
    return WORKSPACE_PANEL_HEIGHT.default
  }
}

/** Saving 0 clears the preference and restores the even split. */
export function saveWorkspacePanelHeight(height: number, storage: Storage | undefined = defaultStorage()): void {
  if (!storage) return
  try {
    if (height > 0) storage.setItem(WORKSPACE_PANEL_HEIGHT_KEY, String(clamp(height, WORKSPACE_PANEL_HEIGHT.min, WORKSPACE_PANEL_HEIGHT.max)))
    else storage.removeItem(WORKSPACE_PANEL_HEIGHT_KEY)
  } catch {
    /* unavailable storage just keeps the height session-local */
  }
}

export function loadColumnWidths(storage: Storage | undefined = defaultStorage()): ColumnWidths {
  const fallback: ColumnWidths = { left: COLUMN_WIDTHS.left.default, right: COLUMN_WIDTHS.right.default }
  if (!storage) return fallback
  try {
    const raw = storage.getItem(COLUMN_WIDTHS_KEY)
    if (!raw) return fallback
    const parsed = JSON.parse(raw) as { left?: unknown; right?: unknown }
    return {
      left: typeof parsed.left === 'number' && Number.isFinite(parsed.left) ? clamp(parsed.left, COLUMN_WIDTHS.left.min, COLUMN_WIDTHS.left.max) : fallback.left,
      right: typeof parsed.right === 'number' && Number.isFinite(parsed.right) ? clamp(parsed.right, COLUMN_WIDTHS.right.min, COLUMN_WIDTHS.right.max) : fallback.right,
    }
  } catch {
    return fallback
  }
}

export function saveColumnWidths(widths: ColumnWidths, storage: Storage | undefined = defaultStorage()): void {
  if (!storage) return
  try {
    storage.setItem(
      COLUMN_WIDTHS_KEY,
      JSON.stringify({
        left: clamp(widths.left, COLUMN_WIDTHS.left.min, COLUMN_WIDTHS.left.max),
        right: clamp(widths.right, COLUMN_WIDTHS.right.min, COLUMN_WIDTHS.right.max),
      }),
    )
  } catch {
    /* unavailable storage just keeps the widths session-local */
  }
}

/**
 * Plan chips above the composer: the plans a workspace's Plan mode has
 * already written (.daedalus/plans/<slug>/) stay visible across tasks and
 * reloads via the server listing; only the dismissals are remembered here,
 * per workspace root. Dismissing is a VIEW choice — the files on disk are
 * never touched, so clearing this key (or a fresh browser) shows them all.
 */
export const PLAN_DISMISSED_KEY_PREFIX = 'daedalus.web.plan-dismissed.'

export function loadDismissedPlans(root: string, storage: Storage | undefined = defaultStorage()): string[] {
  if (!storage || !root) return []
  try {
    const raw = storage.getItem(PLAN_DISMISSED_KEY_PREFIX + root)
    if (!raw) return []
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return [...new Set(parsed.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0))]
  } catch {
    return []
  }
}

export function saveDismissedPlans(root: string, slugs: string[], storage: Storage | undefined = defaultStorage()): void {
  if (!storage || !root) return
  try {
    if (slugs.length > 0) storage.setItem(PLAN_DISMISSED_KEY_PREFIX + root, JSON.stringify([...new Set(slugs)]))
    else storage.removeItem(PLAN_DISMISSED_KEY_PREFIX + root)
  } catch {
    /* dismissed plans simply stay visible again on the next visit */
  }
}
