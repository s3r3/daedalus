import type {
  AgentMode,
  ApprovalRequestInfo,
  Attachment,
  ChildTask,
  DomainModelSettings,
  Event,
  FinalReport,
  PermissionKey,
  Plan,
  ProviderConfigPublic,
  SkillLoadedPayload,
  TailorEscalatedPayload,
  TaskDomain,
  ThinkingLevel,
  ToolCall,
  ToolResult,
  UserQuestionInfo,
  ValidationResult,
} from '@s3r3/core'

/**
 * Versioned wire contract for the gateway (PLAN.md §3.6 / Phase 8 risk note).
 * The UI never touches raw `unknown` payloads: every event type is narrowed
 * here, so a change in core fails loudly instead of rendering blank panels.
 */
export const EVENT_CONTRACT_VERSION = 1

export type TaskSummary = {
  id: string
  goal?: string
  title?: string
  repo_path?: string
  status: string
  /** Canonical display label (core deriveTaskStatusLabel). */
  status_label?: string
  outcome?: string
  mode?: string
  thinking?: boolean
  created_at?: string | null
  event_count: number
  last_seq: number
  last_event: string | null
  updated_at: string | null
  running: boolean
  store_root?: string
  /** Chat conversation this task belongs to, when created from the Web chat. */
  conversation_id?: string
}

/** One recorded chat turn; tasks append a user turn on submit and an assistant summary on completion. */
export type ConversationTurn = {
  role: 'user' | 'assistant'
  text: string
  task_id?: string
  mode?: string
  ts: string
}

/** A continuing chat session for one workspace, persisted server-side. */
export type Conversation = {
  id: string
  root: string
  created_at: string
  turns: ConversationTurn[]
}

export type TaskSnapshot = {
  state?: Record<string, unknown>
  events: Event[]
  report?: FinalReport | null
  running: boolean
  task?: TaskSummary
}

export type WorkspaceRoot = { path: string; name: string }

/**
 * One terminal tab. `agent` sessions are the read-only per-workspace sink
 * the harness' commands are mirrored into; `user` sessions are the human's
 * own interactive shells. Sessions live in the server process.
 */
export type TerminalSession = {
  id: string
  kind: 'user' | 'agent'
  title: string
  cwd: string
  status: 'running' | 'exited'
  exitCode: number | null
  pid: number | null
  createdAt: string
}
export type WorkspaceEntry = { name: string; path: string; isDirectory: boolean; size?: number }
export type WorkspaceTreeNode = WorkspaceEntry & { children?: WorkspaceTreeNode[] }
export type WorkspaceFile = {
  path: string
  content?: string
  size: number
  /** 'image' responses carry no text content; they carry a data-URL `src` instead. */
  kind?: 'text' | 'image'
  mediaType?: string
  src?: string
}

export type SessionState = {
  mode: AgentMode
  autoApprove: boolean
  /** Deprecated boolean alias; the server still accepts it on PUT /session. */
  thinking?: boolean
  /** 3-layer settings: the session's thinking level (off|low|medium|high). */
  thinkingLevel?: ThinkingLevel
  providerId?: string;
  model?: string
  workspaceRoot: string
}

/** One skill in a workspace inventory: the collision winner or a shadowed copy. */
export type ExtensionSkillSummary = {
  name: string
  description: string
  origin?: string
  /** Disabled for this workspace via .daedalus/skills.json (shared with the CLI). */
  disabled?: boolean
  /** Origin of the winning copy with the same name, when this copy is shadowed. */
  shadowedBy?: string
}

export type ExtensionStatus = {
  root: string
  mcp: Array<{ name: string; connected: boolean; toolCount: number; error?: string }>
  skills: ExtensionSkillSummary[]
  agents: Array<{ name: string; description: string; model?: string; mode?: string; tools?: string[] }>
  lsp: Array<{ name: string; extensions: string[]; configured: boolean; running?: boolean; error?: string; auto?: boolean }>
  problems: string[]
}

export type SettingsResponse = {
  settings: Record<string, unknown>
  session: SessionState
  providers?: ProviderConfigPublic[]
}

/**
 * The server's public provider view plus the optional per-model context
 * windows the gateway reports (`contextWindows[model]`, in tokens). The
 * settings panel shows the per-model value next to the global limit when
 * the provider knows it.
 */
export type ProviderPublic = ProviderConfigPublic & { contextWindows?: Record<string, number> }

/** PUT /settings body (camelCase; the server also accepts snake_case aliases). */
export type UpdateSettingsInput = {
  llm?: {
    temperature?: number
    promptCaching?: boolean
    models?: string[]
    /** Failover-only since the 3-layer restructure (round-robin was removed). */
    modelStrategy?: 'failover'
  }
  /** Per-domain overrides; null clears a field back to "follow global". */
  domains?: Partial<Record<TaskDomain, { model?: string | null; temperature?: number | null; maxIterations?: number | null }>>
  session?: { thinkingLevel?: ThinkingLevel }
  tailor?: { modelRouting?: boolean; qualityEscalation?: boolean; reviewGate?: boolean; earlyEscalation?: boolean }
  outputCompression?: boolean
  /** Include unknown-licence search_images results (flagged UNKNOWN); default on, persisted server-side. */
  allowUnlicensedImages?: boolean
  /** Global max-iterations default (the runner-level default core falls back to); null clears it back to 25. */
  maxIterations?: number | null
}

/** The domains slice of GET /settings, as DomainModelSettings per domain. */
export type DomainsSettings = Partial<Record<TaskDomain, DomainModelSettings>>

export type ProviderPreset = {
  id: string
  name: string
  baseUrl: string
  defaultModel?: string
  supportsVision?: boolean
}

export type ProviderModel = {
  providerId: string
  model: string
  supportsVision: boolean
}

export type ProviderInput = {
  id?: string
  name?: string
  baseUrl?: string
  apiKey?: string
  models?: string[]
  defaultModel?: string
  enabled?: boolean
  supportsVision?: boolean
  visionModels?: string[]
  toolProtocol?: 'native' | 'text' | 'auto'
  /** Tailor suite: capability tier per model id for pool phase routing. */
  modelTiers?: Record<string, 'strong' | 'balanced' | 'fast'>
  /** Tailor suite: prompt dialect family ('auto' = detect from model id). */
  promptFamily?: 'auto' | 'claude' | 'gpt' | 'qwen' | 'llama' | 'gemini' | 'generic'
  /** Tailor suite: edit dialect for this provider's models. */
  editFormat?: 'native' | 'search_replace'
}

export type WorkspacePins = { root: string; pins: string[] }

export type WorkspacePlan = {
  /** Folder name under `.daedalus/plans/`. */
  slug: string
  /** Workspace-relative document paths, plan.md first when present. */
  documents: string[]
  /** First markdown heading from the leading document, when readable. */
  title: string | null
  /** Newest document mtime (ISO), or null when unreadable. */
  updatedAt: string | null
  /**
   * The plan-mode task that produced the documents, resolved by the
   * server from the task store; null when unknown. When present, an
   * execution carries plan_task_id even if the producing task is not on
   * screen, so the approved plan is never re-gated as a fresh brief.
   */
  taskId: string | null
}
export type WorkspacePlans = { root: string; plans: WorkspacePlan[] }

export type WorkspaceFileEntry = { path: string; type: 'file' | 'dir' }

/** Worktree state from GET /workspace/git-status (the user's own git, read-only). */
export type WorkspaceGitStatus = {
  isRepo: boolean
  branch: string | null
  files: Array<{ path: string; status: 'untracked' | 'added' | 'modified' | 'deleted' | 'renamed' | 'changed' }>
}
export type WorkspaceFiles = { root: string; files: WorkspaceFileEntry[]; truncated: boolean }

export type ProviderTestResult = {
  ok: boolean
  providerId: string
  models: string[]
  message: string
}

export type ReviewResponse = {
  findings: Array<{ severity: 'high' | 'medium' | 'low'; file: string; line?: number; message: string }>
  raw: string
  source: 'task-diff' | 'unstaged' | 'provided'
  truncated: boolean
}

export type UploadLimits = {
  maxFiles: number
  maxFileBytes: number
  maxTotalBytes: number
  maxZipEntries: number
  maxZipUncompressedBytes: number
}

export type UploadResponse = {
  attachments: Attachment[]
  files: Array<{ path: string; size: number }>
  limits: UploadLimits
  destination: string
}

export type TaskAttachmentsResponse = {
  attachments: Attachment[]
  count: number
}

export type { Attachment, ChildTask, ProviderConfigPublic }

export type DiffLine = { kind: 'context' | 'add' | 'remove'; text: string }
export type FileChange = {
  call_id: string
  path: string
  tool: string
  operation: 'created' | 'modified' | string
  added: number
  removed: number
  lines: DiffLine[]
  patch: string
  /** Orchestrator mirror tags: set on the copy of a child's change that core records on the parent task's log. */
  parent_task_id?: string
  child_task_id?: string
  mirrored?: boolean
}

/**
 * One pre-mutation backup the task recorded (the CLI `restore` command's
 * data, now surfaced in Web): `path` is workspace-relative, `created`
 * means the file did not exist before the task (restore deletes it).
 */
export type TaskCheckpoint = {
  path: string
  created: boolean
}

/** The parent ran the goal itself: the decomposition was a single sequential path. */
export type OrchestrationSkipped = { reason: 'single_path' | string; mode?: string; decomposed_children?: number; note?: string }

export type CommandStarted = { call_id: string; command: string; tool: string; cwd: string }
/** `job_id` is set when the chunk streams from a background job (call_id then carries the job id). */
export type CommandOutput = { call_id: string; chunk: string; job_id?: string }
export type CommandFinished = { call_id: string; status: string; exit_code: number | null; killed: boolean; truncated: boolean }
export type JobState = 'running' | 'exited' | 'failed' | 'killed'
export type JobStarted = { job_id: string; call_id: string; command: string; cwd: string; background?: boolean }
export type JobFinished = { job_id: string; command: string; cwd: string; state: JobState; exit_code: number | null; killed: boolean }
export type RecoveryStarted = { reason: string; strategy: 'retry' | 'fix' | 'replan' | 'abort' | string; attempt: number }
export type ApprovalRequested = { key: PermissionKey; policy: string; approval?: ApprovalRequestInfo }
export type ApprovalDecided = {
  key: PermissionKey
  decision: 'grant' | 'deny'
  remember: boolean
  approval_id?: string
  note?: string
  edited?: boolean
  timed_out?: boolean
  cancelled?: boolean
}
export type TaskCompleted = { state?: Record<string, unknown>; outcome: string; reason: string; error_summary?: string; summary?: string; model_error?: Record<string, unknown> }
export type ModelRequestFailed = { error: string; error_kind?: string; error_reason?: string; model?: string; models_tried?: string[]; timeout_ms?: number }
export type ModeChanged = { from: AgentMode; to: AgentMode; turn_boundary: boolean; replan_required: boolean }
export type ProviderChanged = {
  providerId?: string
  provider_id?: string
  model?: string
  from_model?: string
  to_model?: string
  /** Set when the change is an automatic tool-protocol switch (native → text). */
  protocol_switched?: boolean
  tool_protocol?: string
  from_protocol?: string
  /** 'quality_escalation' when the task was pinned to the strongest model after a validation failure. */
  reason?: string
}
export type ReviewCompleted = {
  model: string
  author_model?: string
  blocking: boolean
  findings: Array<{ severity: 'high' | 'medium' | 'low'; file: string; line?: number; message: string }>
  truncated?: boolean
}
export type AttachmentAdded = { attachment: Attachment }
export type ChildTaskEvent = { child: ChildTask }
export type SlashCommandExecuted = { command: string; text?: string; action?: string }
export type PlanCreated = { plan: Plan; mode?: AgentMode; documents?: string[] }
export type QuestionRequested = { question: UserQuestionInfo }
export type QuestionAnswered = {
  question_id: string
  question: string
  answer?: string
  outcome: 'answered' | 'timeout' | 'cancelled'
  option_index?: number
  timed_out?: boolean
  cancelled?: boolean
}

export type EventPayloads = {
  TASK_STARTED: { spec: { id: string; goal: string; repo_path: string; constraints: string[]; done_criteria: string[] } }
  PLAN_CREATED: PlanCreated
  THOUGHT: { text: string; source?: string; truncated?: boolean; original_length?: number }
  LOOP_WARNING: { tool: string; repeats: number; suppressed: boolean; kind?: string; detail?: string; tokens_used?: number; budget?: number }
  REPLAN_CREATED: { plan: Plan; previous_plan?: Plan; reason?: string }
  TOOL_CALL_STARTED: { call: ToolCall }
  TOOL_CALL_FINISHED: { call: ToolCall; result: ToolResult; output_truncated?: boolean; spill_path?: string }
  SKILL_LOADED: SkillLoadedPayload
  TAILOR_ESCALATED: TailorEscalatedPayload
  COMMAND_STARTED: CommandStarted
  COMMAND_OUTPUT: CommandOutput
  COMMAND_FINISHED: CommandFinished
  JOB_STARTED: JobStarted
  JOB_FINISHED: JobFinished
  FILE_CHANGED: FileChange
  MODEL_REQUEST_STARTED: { provider: string; messages: number; tools: number; phase?: string; context_estimate_tokens?: number; context_limit_tokens?: number; context_percent?: number }
  MODEL_TEXT_DELTA: { text: string; final?: boolean }
  MODEL_REQUEST_FINISHED: { message?: { content?: string }; usage?: Record<string, number>; finish_reason?: string; model?: string; tier?: string; phase?: string; context_estimate_tokens?: number; context_limit_tokens?: number; context_percent?: number }
  MODEL_REQUEST_FAILED: ModelRequestFailed
  VALIDATION_STARTED: { task_id: string }
  VALIDATION_PASSED: { result: ValidationResult }
  VALIDATION_FAILED: { result: ValidationResult }
  RECOVERY_STARTED: RecoveryStarted
  APPROVAL_REQUESTED: ApprovalRequested
  APPROVAL_DECIDED: ApprovalDecided
  QUESTION_REQUESTED: QuestionRequested
  QUESTION_ANSWERED: QuestionAnswered
  TASK_COMPLETED: TaskCompleted
  MODE_CHANGED: ModeChanged
  PROVIDER_CHANGED: ProviderChanged
  REVIEW_COMPLETED: ReviewCompleted
  ATTACHMENT_ADDED: AttachmentAdded
  CHILD_TASK_STARTED: ChildTaskEvent
  CHILD_TASK_FINISHED: ChildTaskEvent
  ORCHESTRATION_SKIPPED: OrchestrationSkipped
  SLASH_COMMAND_EXECUTED: SlashCommandExecuted
}

export type EventOf<K extends keyof EventPayloads> = Event & { type: K; payload: EventPayloads[K] }

/** Narrowing read of an event payload; returns undefined for malformed records. */
export function payloadOf<K extends keyof EventPayloads>(event: Event, type: K): EventPayloads[K] | undefined {
  return event.type === type ? (event.payload as EventPayloads[K]) : undefined
}