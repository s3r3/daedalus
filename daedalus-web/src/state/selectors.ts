import type { Attachment, ChildTask, Event, FinalReport, Plan, PlanStep, ToolCall, ToolResult, UserQuestionInfo, ValidationResult } from '@s3r3/core'
import { formatSkillOrigin } from '@s3r3/core/skills/origin'
import { payloadOf, type ApprovalRequested, type CommandFinished, type CommandStarted, type FileChange, type RecoveryStarted, type SessionState } from '../api/types'

/**
 * Pure derivations over the append-only event log. Every panel renders from
 * these, so the UI is a function of recorded events only (§3.4 rule 6).
 */

export type TaskStatus = 'idle' | 'running' | 'waiting-approval' | 'waiting-answer' | 'paused' | 'stalled' | 'done' | 'failed' | 'partial' | 'stopped' | 'interrupted'

export type ToolCallView = {
  call: ToolCall
  startedSeq: number
  startedAt: string
  result?: ToolResult
  finishedSeq?: number
}

export type ActivityEntry = {
  seq: number
  ts: string
  turnId?: string
  kind: 'thought' | 'action' | 'observation' | 'plan' | 'validation' | 'recovery' | 'approval' | 'file' | 'completion' | 'error' | 'system' | 'attachment' | 'orchestration' | 'skill'
  title: string
  detail?: string
  status?: 'ok' | 'error' | 'denied' | 'timeout' | 'running' | 'info' | 'warning'
}

export type CommandView = {
  callId: string
  command: string
  cwd: string
  status: 'running' | 'ok' | 'error' | 'timeout' | 'denied'
  exitCode: number | null
  output: string
  startedAt: string
  finishedAt?: string
}

export type PendingApproval = {
  seq: number
  key: ApprovalRequested['key']
  policy: string
  /** Full card data (id, untruncated preview, remember pattern) when core sent it. */
  approval?: ApprovalRequested['approval']
}

export type ErrorEntry = {
  seq: number
  ts: string
  type: 'model' | 'tool' | 'validation' | 'recovery' | 'task'
  message: string
  context?: string
}

function completionDetail(completed: { reason: string; error_summary?: string; summary?: string } | undefined): string {
  return completed?.error_summary ?? completed?.summary ?? completed?.reason ?? '';
}

export function filterTaskEvents(events: Event[], taskId: string | null): Event[] {
  if (!taskId) return []
  return events.filter((event) => event.task_id === taskId).sort((a, b) => a.seq - b.seq)
}

export function latestPlan(events: Event[]): Plan | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const plan = payloadOf(events[i] as Event, 'PLAN_CREATED')?.plan
    if (plan) return plan
  }
  return null
}

export function planSteps(events: Event[]): PlanStep[] {
  return latestPlan(events)?.steps ?? []
}

export function currentStep(events: Event[]): PlanStep | null {
  return planSteps(events).find((step) => step.status === 'active') ?? null
}

export function toolCalls(events: Event[]): ToolCallView[] {
  const views = new Map<string, ToolCallView>()
  for (const event of events) {
    const started = payloadOf(event, 'TOOL_CALL_STARTED')
    if (started) {
      views.set(started.call.id, { call: started.call, startedSeq: event.seq, startedAt: event.ts })
      continue
    }
    const finished = payloadOf(event, 'TOOL_CALL_FINISHED')
    if (!finished) continue
    const existing = views.get(finished.call.id)
    if (existing) {
      existing.result = finished.result
      existing.finishedSeq = event.seq
    } else {
      views.set(finished.call.id, {
        call: finished.call,
        startedSeq: event.seq,
        startedAt: event.ts,
        result: finished.result,
        finishedSeq: event.seq,
      })
    }
  }
  return [...views.values()]
}

export function commands(events: Event[]): CommandView[] {
  const views = new Map<string, CommandView>()
  for (const event of events) {
    const started = payloadOf(event, 'COMMAND_STARTED')
    if (started) {
      views.set(started.call_id, {
        callId: started.call_id,
        command: started.command,
        cwd: started.cwd,
        status: 'running',
        exitCode: null,
        output: '',
        startedAt: event.ts,
      })
      continue
    }
    const chunk = payloadOf(event, 'COMMAND_OUTPUT')
    if (chunk) {
      // Background-job chunks carry the job id (also as call_id); a chunk
      // can land before JOB_STARTED if the process printed immediately.
      const view = views.get(chunk.call_id) ?? (chunk.job_id ? views.get(chunk.job_id) : undefined)
      if (view) view.output += chunk.chunk
      continue
    }
    const finished = payloadOf(event, 'COMMAND_FINISHED')
    if (finished) {
      const view = views.get(finished.call_id)
      if (!view) continue
      view.status = commandStatus(finished)
      view.exitCode = finished.exit_code
      view.finishedAt = event.ts
      if (finished.killed && view.output.length === 0) view.output += '[process killed]'
      continue
    }
    const jobStarted = payloadOf(event, 'JOB_STARTED')
    if (jobStarted) {
      views.set(jobStarted.job_id, {
        callId: jobStarted.job_id,
        command: `${jobStarted.command} [background ${jobStarted.job_id}]`,
        cwd: jobStarted.cwd,
        status: 'running',
        exitCode: null,
        output: '',
        startedAt: event.ts,
      })
      continue
    }
    const jobFinished = payloadOf(event, 'JOB_FINISHED')
    if (jobFinished) {
      const view = views.get(jobFinished.job_id)
      if (!view) continue
      view.status = jobFinished.state === 'exited' ? 'ok' : 'error'
      view.exitCode = jobFinished.exit_code
      view.finishedAt = event.ts
      if (jobFinished.killed && view.output.length === 0) view.output += '[job killed]'
    }
  }
  return [...views.values()]
}

function commandStatus(finished: CommandFinished): CommandView['status'] {
  if (finished.status === 'ok') return 'ok'
  if (finished.status === 'timeout') return 'timeout'
  if (finished.status === 'denied') return 'denied'
  return 'error'
}

export function fileChanges(events: Event[]): FileChange[] {
  const merged = new Map<string, FileChange>()
  for (const event of events) {
    const change = payloadOf(event, 'FILE_CHANGED')
    if (change) merged.set(change.path, change)
  }
  return [...merged.values()]
}

export function attachmentsFromEvents(events: Event[]): Attachment[] {
  const merged = new Map<string, Attachment>()
  for (const event of events) {
    const payload = payloadOf(event, 'ATTACHMENT_ADDED')
    if (payload?.attachment) merged.set(payload.attachment.id, payload.attachment)
  }
  return [...merged.values()]
}

export function childTasks(events: Event[]): ChildTask[] {
  const merged = new Map<string, ChildTask>()
  for (const event of events) {
    const started = payloadOf(event, 'CHILD_TASK_STARTED')
    const finished = payloadOf(event, 'CHILD_TASK_FINISHED')
    const child = finished?.child ?? started?.child
    if (child) merged.set(child.id, child)
  }
  return [...merged.values()]
}

export type TaskUsage = {
  /** Every model request the run made (its own turns + spawned subagents'). */
  requests: number
  /** Requests whose provider actually reported a usage block. */
  reported: number
  inputTokens: number
  outputTokens: number
  totalTokens: number
}

/**
 * Token accounting for the visible task, from MODEL_REQUEST_FINISHED events
 * — the same roll-up the final report carries. Token totals only count
 * requests whose provider reported usage; nothing is estimated.
 */
export function taskUsage(events: Event[]): TaskUsage {
  // Finished subagents carry their own usage roll-up on the child record;
  // their MODEL_REQUEST_FINISHED events (present in merged feeds) must not
  // be counted twice.
  const childUsage = new Map<string, NonNullable<ChildTask['usage']>>()
  for (const event of events) {
    const child = payloadOf(event, 'CHILD_TASK_FINISHED')?.child
    if (child?.usage) childUsage.set(child.id, child.usage)
  }
  let requests = 0
  let reported = 0
  let inputTokens = 0
  let outputTokens = 0
  let totalTokens = 0
  for (const event of events) {
    const payload = payloadOf(event, 'MODEL_REQUEST_FINISHED')
    if (!payload) continue
    if (event.task_id && childUsage.has(event.task_id)) continue
    requests++
    const usage = payload.usage
    if (typeof usage?.prompt_tokens === 'number' && typeof usage?.completion_tokens === 'number' && typeof usage?.total_tokens === 'number') {
      reported++
      inputTokens += usage.prompt_tokens
      outputTokens += usage.completion_tokens
      totalTokens += usage.total_tokens
    }
  }
  for (const usage of childUsage.values()) {
    requests += usage.requests
    reported += usage.reported
    inputTokens += usage.input_tokens ?? 0
    outputTokens += usage.output_tokens ?? 0
    totalTokens += usage.total_tokens ?? 0
  }
  return { requests, reported, inputTokens, outputTokens, totalTokens }
}

export function modeChanges(events: Event[]): Array<{ from: string; to: string; replanRequired: boolean }> {
  return events.flatMap((event) => {
    const payload = payloadOf(event, 'MODE_CHANGED')
    return payload ? [{ from: payload.from, to: payload.to, replanRequired: payload.replan_required }] : []
  })
}

export function validation(events: Event[]): { result: ValidationResult | null; running: boolean; passed: boolean | null } {
  let result: ValidationResult | null = null
  let running = false
  let passed: boolean | null = null
  for (const event of events) {
    if (event.type === 'VALIDATION_STARTED') {
      running = true
      passed = null
      continue
    }
    const ok = payloadOf(event, 'VALIDATION_PASSED')
    const failed = payloadOf(event, 'VALIDATION_FAILED')
    if (ok) {
      running = false
      result = ok.result
      passed = true
    } else if (failed) {
      running = false
      result = failed.result
      passed = false
    }
  }
  return { result, running, passed }
}

export function recoveries(events: Event[]): RecoveryStarted[] {
  return events.flatMap((event) => {
    const payload = payloadOf(event, 'RECOVERY_STARTED')
    return payload ? [payload] : []
  })
}

export function replanCount(events: Event[]): number {
  return events.filter((event) => event.type === 'REPLAN_CREATED').length
}

export function pendingApprovals(events: Event[]): PendingApproval[] {
  // A decision retires its request by approval id when core sent one, and by
  // the legacy composite key otherwise — both are recorded so old and new
  // event logs alike stop showing the card.
  const decided = new Set<string>()
  for (const event of events) {
    const payload = payloadOf(event, 'APPROVAL_DECIDED')
    if (!payload) continue
    decided.add(approvalId(payload.key))
    if (payload.approval_id) decided.add(payload.approval_id)
  }
  return events.flatMap((event) => {
    const payload = payloadOf(event, 'APPROVAL_REQUESTED')
    if (!payload) return []
    const settled = decided.has(approvalId(payload.key)) || (payload.approval?.id ? decided.has(payload.approval.id) : false)
    return settled ? [] : [{ seq: event.seq, key: payload.key, policy: payload.policy, ...(payload.approval ? { approval: payload.approval } : {}) }]
  })
}

export function approvalId(key: { taskId: string; tool: string; action: string; path?: string }): string {
  return `${key.taskId}:${key.tool}:${key.action}:${key.path ?? ''}`
}

export type PendingQuestion = {
  seq: number
  question: UserQuestionInfo
}

/**
 * Questions still waiting for the user: a QUESTION_REQUESTED with no
 * QUESTION_ANSWERED of the same id yet. The question card renders the
 * first; the rest queue behind it (the agent asks one at a time).
 */
export function pendingQuestions(events: Event[]): PendingQuestion[] {
  const answered = new Set<string>()
  for (const event of events) {
    const payload = payloadOf(event, 'QUESTION_ANSWERED')
    if (payload?.question_id) answered.add(payload.question_id)
  }
  return events.flatMap((event) => {
    const payload = payloadOf(event, 'QUESTION_REQUESTED')
    if (!payload?.question || answered.has(payload.question.id)) return []
    return [{ seq: event.seq, question: payload.question }]
  })
}

/**
 * Plan documents a finished plan task wrote (`.daedalus/plans/**` plan.md /
 * PRD.md), from the closing PLAN_CREATED that names them. Empty for every
 * other kind of task — this is what gates the Approve & Execute bar.
 */
export function planDocuments(events: Event[]): string[] {
  for (let i = events.length - 1; i >= 0; i--) {
    const payload = payloadOf(events[i] as Event, 'PLAN_CREATED')
    if (payload?.documents && payload.documents.length > 0) return payload.documents
  }
  return []
}

export function errors(events: Event[]): ErrorEntry[] {
  const entries: ErrorEntry[] = []
  for (const event of events) {
    const modelFailure = payloadOf(event, 'MODEL_REQUEST_FAILED')
    if (modelFailure) {
      entries.push({ seq: event.seq, ts: event.ts, type: 'model', message: modelFailure.error })
      continue
    }
    if (event.type === 'TOOL_CALL_FINISHED') {
      const finished = payloadOf(event, 'TOOL_CALL_FINISHED')
      if (finished?.result.status === 'error' || finished?.result.status === 'timeout' || finished?.result.status === 'denied') {
        entries.push({
          seq: event.seq,
          ts: event.ts,
          type: 'tool',
          message: `${finished.result.status}: ${finished.result.output}`,
          context: finished.call.tool,
        })
      }
      continue
    }
    const validationFailed = payloadOf(event, 'VALIDATION_FAILED')
    if (validationFailed) {
      const failing = validationFailed.result.checks.filter((check) => check.status !== 'pass')
      entries.push({
        seq: event.seq,
        ts: event.ts,
        type: 'validation',
        message: `validation failed: ${failing.map((check) => check.name).join(', ') || 'unknown'}`,
        context: failing.map((check) => check.summary).filter(Boolean).join(' | '),
      })
      continue
    }
    const recovery = payloadOf(event, 'RECOVERY_STARTED')
    if (recovery) {
      entries.push({ seq: event.seq, ts: event.ts, type: 'recovery', message: `${recovery.strategy} after ${recovery.reason}`, context: `attempt ${recovery.attempt}` })
      continue
    }
    const completed = payloadOf(event, 'TASK_COMPLETED')
    if (completed && completed.outcome !== 'success') {
      entries.push({ seq: event.seq, ts: event.ts, type: 'task', message: `task ${completed.outcome}: ${completionDetail(completed)}` })
    }
  }
  return entries
}

export function activity(events: Event[], thinking = true): ActivityEntry[] {
  const entries: ActivityEntry[] = []
  for (const event of events) {
    const push = (entry: Omit<ActivityEntry, 'seq' | 'ts' | 'turnId'>): void => {
      entries.push({ seq: event.seq, ts: event.ts, ...(event.turn_id ? { turnId: event.turn_id } : {}), ...entry })
    }
    switch (event.type) {
      case 'TASK_STARTED':
        push({ kind: 'thought', title: 'Task accepted', detail: payloadOf(event, 'TASK_STARTED')?.spec.goal })
        break
      case 'PLAN_CREATED':
        push({ kind: 'plan', title: 'Plan created', detail: `${(event.payload as { plan?: Plan }).plan?.steps.length ?? 0} steps` })
        break
      case 'REPLAN_CREATED':
        push({ kind: 'plan', title: 'Plan revised', detail: (event.payload as { reason?: string }).reason })
        break
      case 'MODEL_REQUEST_STARTED': {
        const started = payloadOf(event, 'MODEL_REQUEST_STARTED')
        push({
          kind: 'thought',
          title: 'Thinking',
          detail: `${started?.provider ?? 'model'} · ${started?.messages ?? 0} messages${typeof started?.context_percent === 'number' ? ` · ctx ${started.context_percent}%` : ''}`,
        })
        break
      }
      case 'LOOP_WARNING': {
        const warning = payloadOf(event, 'LOOP_WARNING')
        push({
          kind: 'recovery',
          title: warning?.kind?.startsWith('token_cap') ? 'token cap' : warning?.kind?.startsWith('repetition') ? 'repetition breaker' : `loop warning${warning?.suppressed ? ' · repeat suppressed' : ''}`,
          detail: warning?.detail ?? `${warning?.tool ?? 'tool'} repeated ${warning?.repeats ?? 0}× with the same arguments`,
          status: 'warning',
        })
        break
      }
      case 'THOUGHT': {
        if (!thinking) break
        const thought = payloadOf(event, 'THOUGHT')
        if (thought?.text) push({ kind: 'thought', title: 'thinking', detail: thought.text.slice(0, 500), status: 'info' })
        break
      }
      case 'MODEL_REQUEST_FINISHED': {
        const message = (event.payload as { message?: { content?: string } })?.message?.content ?? ''
        push({ kind: 'thought', title: 'Model replied', detail: message.slice(0, 240) || undefined })
        break
      }
      case 'TOOL_CALL_STARTED': {
        const call = payloadOf(event, 'TOOL_CALL_STARTED')?.call
        push({ kind: 'action', title: call?.tool ?? 'tool call', detail: summarizeArgs(call?.args), status: 'running' })
        break
      }
      case 'TOOL_CALL_FINISHED': {
        const finished = payloadOf(event, 'TOOL_CALL_FINISHED')
        push({
          kind: 'observation',
          title: `${finished?.call.tool ?? 'tool'} ${finished?.result.status ?? 'result'}`,
          detail: [
            (finished?.result.output ?? '').trim().slice(0, 240) || undefined,
            finished?.output_truncated ? '(output truncated for the model — head+tail kept, full text in the task spill file)' : undefined,
          ].filter(Boolean).join(' ') || undefined,
          status: finished?.result.status === 'ok' ? 'ok' : 'error',
        })
        break
      }
      case 'SKILL_LOADED': {
        const loaded = payloadOf(event, 'SKILL_LOADED')
        push({
          kind: 'skill',
          title: `skill loaded: ${loaded?.name ?? 'unknown'}${loaded ? ` (${formatSkillOrigin(loaded.origin)})` : ''}`,
          detail: loaded?.via === 'user' ? 'invoked by you' : 'loaded by agent',
          status: 'info',
        })
        break
      }
      case 'COMMAND_STARTED':
        push({ kind: 'action', title: 'command started', detail: payloadOf(event, 'COMMAND_STARTED')?.command, status: 'running' })
        break
      case 'COMMAND_FINISHED':
        push({ kind: 'observation', title: 'command finished', detail: `exit ${payloadOf(event, 'COMMAND_FINISHED')?.exit_code ?? 'n/a'}`, status: 'ok' })
        break
      case 'JOB_STARTED': {
        const started = payloadOf(event, 'JOB_STARTED')
        push({ kind: 'action', title: `background job ${started?.job_id ?? ''} started`, detail: started?.command, status: 'running' })
        break
      }
      case 'JOB_FINISHED': {
        const finishedJob = payloadOf(event, 'JOB_FINISHED')
        push({
          kind: 'observation',
          title: `background job ${finishedJob?.job_id ?? ''} ${finishedJob?.state ?? 'finished'}`,
          detail: finishedJob?.exit_code !== null && finishedJob?.exit_code !== undefined ? `exit ${finishedJob.exit_code}` : undefined,
          status: finishedJob?.state === 'exited' ? 'ok' : 'error',
        })
        break
      }
      case 'FILE_CHANGED':
        push({ kind: 'file', title: `file ${payloadOf(event, 'FILE_CHANGED')?.operation ?? 'changed'}`, detail: payloadOf(event, 'FILE_CHANGED')?.path, status: 'info' })
        break
      case 'VALIDATION_STARTED':
        push({ kind: 'validation', title: 'validation running', status: 'running' })
        break
      case 'VALIDATION_PASSED':
        push({ kind: 'validation', title: 'validation passed', status: 'ok' })
        break
      case 'VALIDATION_FAILED':
        push({ kind: 'validation', title: 'validation failed', detail: failingChecks(event), status: 'error' })
        break
      case 'RECOVERY_STARTED': {
        const recovery = payloadOf(event, 'RECOVERY_STARTED')
        push({ kind: 'recovery', title: `recovery ${recovery?.strategy ?? ''}`, detail: `${recovery?.reason ?? ''} (attempt ${recovery?.attempt ?? 0})`, status: 'warning' })
        break
      }
      case 'QUESTION_REQUESTED': {
        const requested = payloadOf(event, 'QUESTION_REQUESTED')
        push({ kind: 'approval', title: 'question asked', detail: requested?.question.question, status: 'warning' })
        break
      }
      case 'QUESTION_ANSWERED': {
        const answered = payloadOf(event, 'QUESTION_ANSWERED')
        push({
          kind: 'approval',
          title: answered?.timed_out ? 'question timed out — proceeding with assumptions' : answered?.cancelled ? 'question cancelled' : 'question answered',
          detail: answered?.answer,
          status: answered?.outcome === 'answered' ? 'ok' : 'warning',
        })
        break
      }
      case 'APPROVAL_REQUESTED':
        push({ kind: 'approval', title: 'approval requested', detail: approvalLabel(payloadOf(event, 'APPROVAL_REQUESTED')?.key), status: 'warning' })
        break
      case 'APPROVAL_DECIDED': {
        const decided = payloadOf(event, 'APPROVAL_DECIDED')
        push({
          kind: 'approval',
          title: decided?.timed_out ? 'approval timed out' : `approval ${decided?.decision ?? 'decided'}`,
          detail: [
            approvalLabel(decided?.key),
            decided?.timed_out ? 'timed out — treated as declined' : undefined,
            decided?.cancelled ? 'cancelled — treated as declined' : undefined,
            decided?.edited ? 'edited before running' : undefined,
            decided?.note ? `note: ${decided.note}` : undefined,
          ].filter(Boolean).join(' · '),
          status: decided?.decision === 'grant' ? 'ok' : 'error',
        })
        break
      }
      case 'TASK_COMPLETED': {
        const completed = payloadOf(event, 'TASK_COMPLETED')
        push({ kind: 'completion', title: `task ${completed?.outcome ?? 'done'}`, detail: completionDetail(completed), status: completed?.outcome === 'success' ? 'ok' : 'error' })
        break
      }
      case 'MODEL_REQUEST_FAILED':
        push({ kind: 'error', title: 'model request failed', detail: payloadOf(event, 'MODEL_REQUEST_FAILED')?.error, status: 'error' })
        break
      case 'MODE_CHANGED': {
        const changed = payloadOf(event, 'MODE_CHANGED')
        push({
          kind: 'system',
          title: `mode ${changed?.from ?? '?'} → ${changed?.to ?? '?'}`,
          detail: changed?.replan_required ? 'applies at the next turn boundary · re-plan required' : 'applies at the next turn boundary',
          status: 'info',
        })
        break
      }
      case 'PROVIDER_CHANGED': {
        const changed = payloadOf(event, 'PROVIDER_CHANGED')
        if (changed?.protocol_switched) {
          push({
            kind: 'system',
            title: 'switched to text tool protocol',
            detail: `${changed.model ?? 'model'} answered native tool calls unusably, so this task now uses XML-style text tool calls${changed.reason ? ` · ${changed.reason}` : ''}`,
            status: 'info',
          })
          break
        }
        if (changed?.reason === 'quality_escalation') {
          push({
            kind: 'system',
            title: 'escalated to stronger model',
            detail: `validation failed under ${changed.from_model ?? 'a weaker model'}, so the rest of this task runs on ${changed.to_model ?? 'the strongest model'}`,
            status: 'info',
          })
          break
        }
        push({ kind: 'system', title: 'provider changed', detail: `${changed?.providerId ?? changed?.provider_id ?? 'default'}${changed?.model ? `/${changed.model}` : ''}`, status: 'info' })
        break
      }
      case 'REVIEW_COMPLETED': {
        const review = payloadOf(event, 'REVIEW_COMPLETED')
        push({
          kind: 'validation',
          title: review?.blocking ? 'strong-model review: blocking issues' : 'strong-model review: no blocking issues',
          detail: review
            ? `${review.model} reviewed ${review.author_model ?? 'the task model'}'s changes · ${review.findings.length} finding${review.findings.length === 1 ? '' : 's'}${review.blocking ? ' · outcome demoted to partial' : ''}`
            : undefined,
          status: review?.blocking ? 'warning' : 'ok',
        })
        break
      }
      case 'ATTACHMENT_ADDED': {
        const attachment = payloadOf(event, 'ATTACHMENT_ADDED')?.attachment
        push({ kind: 'attachment', title: `attached ${attachment?.kind ?? 'file'}`, detail: attachment ? `${attachment.name} · ${attachment.workspacePath}` : undefined, status: 'info' })
        break
      }
      case 'ORCHESTRATION_SKIPPED': {
        const skipped = payloadOf(event, 'ORCHESTRATION_SKIPPED')
        push({
          kind: 'orchestration',
          title: 'orchestration skipped — running directly',
          detail: `single sequential path (${skipped?.decomposed_children ?? 0} decomposed step(s)); one agent loop on the parent task${skipped?.note ? ` — ${skipped.note}` : ''}`,
          status: 'info',
        })
        break
      }
      case 'CHILD_TASK_STARTED': {
        const child = payloadOf(event, 'CHILD_TASK_STARTED')?.child
        push({ kind: 'orchestration', title: 'child task started', detail: child?.goal, status: 'running' })
        break
      }
      case 'CHILD_TASK_FINISHED': {
        const child = payloadOf(event, 'CHILD_TASK_FINISHED')?.child
        push({ kind: 'orchestration', title: `child task ${child?.status ?? 'finished'}`, detail: child?.result_summary ?? child?.goal, status: child?.status === 'done' ? 'ok' : 'warning' })
        break
      }
      case 'SLASH_COMMAND_EXECUTED': {
        const executed = payloadOf(event, 'SLASH_COMMAND_EXECUTED')
        push({ kind: 'system', title: `/${executed?.command ?? 'command'}`, detail: executed?.text, status: 'info' })
        break
      }
      default:
        break
    }
  }
  return entries
}

/** Context-meter reading from the newest MODEL_REQUEST_* event that carries one. */
export function latestContextPercent(events: Event[]): number | undefined {
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index]
    if (!event || (event.type !== 'MODEL_REQUEST_STARTED' && event.type !== 'MODEL_REQUEST_FINISHED')) continue
    const payload = event.payload as { context_percent?: unknown }
    if (typeof payload.context_percent === 'number') return payload.context_percent
  }
  return undefined
}

export type ContextGauge = {
  /**
   * Live context fill, from the newest MODEL_REQUEST_* meter the loop
   * recorded (its own estimate against its own limit — real, never
   * inferred). Null when the server never reported one; the panel then
   * shows plain token counts with no percentage.
   */
  percent: number | null
  /** The limit the meter measured against (tokens), when recorded. */
  limitTokens: number | null
  /** The model that served the newest request, when recorded. */
  model: string | null
  /** Cumulative provider-reported accounting for the whole task (taskUsage). */
  usage: TaskUsage
}

/**
 * Live context pressure for the gauge, derived only from recorded events:
 * the newest request's own meter for the percentage, plus the cumulative
 * taskUsage roll-up. Nothing is estimated — when the loop never reported
 * a meter, `percent` stays null and callers must not invent one.
 */
export function contextGauge(events: Event[]): ContextGauge {
  let percent: number | null = null
  let limitTokens: number | null = null
  let model: string | null = null
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index]
    if (!event || (event.type !== 'MODEL_REQUEST_STARTED' && event.type !== 'MODEL_REQUEST_FINISHED')) continue
    const payload = event.payload as { context_percent?: unknown; context_limit_tokens?: unknown; model?: unknown }
    if (typeof payload.context_percent === 'number') percent = payload.context_percent
    if (typeof payload.context_limit_tokens === 'number') limitTokens = payload.context_limit_tokens
    if (typeof payload.model === 'string' && payload.model) model = payload.model
    break
  }
  return { percent, limitTokens, model, usage: taskUsage(events) }
}

export function taskStatus(events: Event[], pendingApprovalsCount: number, pendingQuestionsCount = 0): TaskStatus {
  const completed = [...events].reverse().find((event) => event.type === 'TASK_COMPLETED')
  const hasStarted = events.some((event) => event.type === 'TASK_STARTED')
  // A task the harness stopped for repeating itself (or the watchdog
  // flagged) is stalled, not a generic partial/failed — same rule as
  // core deriveTaskStatusLabel, which the server history badge uses.
  // Without this the chat/top-bar badge read "failed" while the history
  // badge read "stalled" for the same task (closing Step 4, live).
  const stalledReason = completed ? payloadOf(completed, 'TASK_COMPLETED')?.reason : undefined
  if (
    stalledReason === 'repetition_stalled' ||
    stalledReason === 'no_progress' ||
    stalledReason === 'loop_hard_pause' ||
    (!completed && events.some((event) => event.type === 'TASK_STALLED'))
  ) return 'stalled'
  if (completed) {
    const payload = payloadOf(completed, 'TASK_COMPLETED')
    if (payload?.outcome === 'success') return 'done'
    if (payload?.outcome === 'partial') return 'partial'
    if (payload?.outcome === 'interrupted') return 'interrupted'
    // A user-stopped run is not a failure: the loop records outcome
    // 'failed' with reason 'aborted', and the UI owes the user the truth.
    if ((payload as { cancelled_by?: unknown } | undefined)?.cancelled_by === 'watchdog') return 'stalled'
    if ((payload as { cancelled_by?: unknown } | undefined)?.cancelled_by === 'model') return 'failed'
    if (payload?.reason === 'aborted' || payload?.reason === 'cancelled') return 'stopped'
    return 'failed'
  }
  if (pendingApprovalsCount > 0) return 'waiting-approval'
  if (pendingQuestionsCount > 0) return 'waiting-answer'
  if (hasStarted) return 'running'
  return 'idle'
}

export function outcomeOf(events: Event[]): { outcome: string; reason: string } | null {
  const completed = [...events].reverse().find((event) => event.type === 'TASK_COMPLETED')
  if (!completed) return null
  const payload = payloadOf(completed, 'TASK_COMPLETED')
  return { outcome: payload?.outcome ?? 'unknown', reason: completionDetail(payload) }
}

export function reportFromEvents(taskId: string, events: Event[], report: FinalReport | null | undefined): FinalReport | null {
  if (report) return report
  const completion = outcomeOf(events)
  if (!completion) return null
  const completed = [...events].reverse().find((event) => event.type === 'TASK_COMPLETED')
  const modelSummary = completed ? payloadOf(completed, 'TASK_COMPLETED')?.error_summary : undefined
  const { result } = validation(events)
  const changes = fileChanges(events)
  const calls = toolCalls(events)
  return {
    task_id: taskId,
    outcome: completion.outcome === 'success' ? 'success' : completion.outcome === 'partial' ? 'partial' : completion.outcome === 'interrupted' ? 'interrupted' : 'failed',
    diff: changes.map((change) => change.patch).join(''),
    evidence: [
      ...(modelSummary ? [`model failure: ${modelSummary}`] : []),
      ...(result?.checks.map((check) => `${check.name}: ${check.status} (${check.cmd})`) ?? []),
      ...changes.map((change) => `${change.operation} ${change.path} (+${change.added}/-${change.removed})`),
    ],
    metrics: {
      turns: calls.length,
      tool_calls: calls.length,
      events: events.length,
      commands: commands(events).length,
      files_changed: changes.length,
      recoveries: recoveries(events).length,
      replans: replanCount(events),
      approvals: events.filter((event) => event.type === 'APPROVAL_REQUESTED').length,
      checks_passed: result?.checks.filter((check) => check.status === 'pass').length ?? 0,
      checks_failed: result?.checks.filter((check) => check.status !== 'pass').length ?? 0,
    },
  }
}

export function commandStartedPayload(event: Event): CommandStarted | undefined {
  return payloadOf(event, 'COMMAND_STARTED')
}

export type ChatEntry = {
  seq: number
  ts: string
  role: 'user' | 'assistant' | 'thought' | 'tool' | 'status' | 'approval' | 'skill'
  text: string
  detail?: string
  status?: ActivityEntry['status']
  tool?: string
  /** Set on role 'skill': the activation chip payload (name, origin, who loaded it). */
  skill?: { name: string; origin: string; via: 'agent' | 'user' }
  /**
   * Set on role 'tool' when the result carried an image the model looked
   * at (view_image, screenshot): the loop strips the bytes and records
   * `image_attached` + `image_path` in the result meta, so the chat can
   * render the picture itself via the workspace file endpoint.
   */
  image?: { path: string; mime?: string }
}

/**
 * The conversation view over the same event log: the user's prompt, provider
 * thoughts, assistant replies, tool calls with short results, and the status
 * lines a chat reader needs (approvals, validation, completion). Derived only
 * from recorded events, exactly like `activity()`; tool calls reuse the
 * `toolCalls()` pairing so a started/finished pair renders as one entry whose
 * status/output come from the recorded result.
 */
export function chatTranscript(events: Event[], thinking = true): ChatEntry[] {
  const views = new Map(toolCalls(events).map((view) => [view.call.id, view]))
  // The loop emits a turn's prose twice by design: once as a THOUGHT
  // (source assistant_tool_call_content, when the turn also calls tools)
  // and once in MODEL_REQUEST_FINISHED's message.content. Rendering
  // both doubles every <plan>/<notes> block in the transcript — the
  // chat shows the thought entry and skips the duplicate reply entry.
  const thoughtByTurn = new Map<string, { text: string; source?: string }>()
  for (const event of events) {
    if (event.type !== 'THOUGHT' || !event.turn_id) continue
    const thought = payloadOf(event, 'THOUGHT')
    if (thought?.text) thoughtByTurn.set(event.turn_id, { text: thought.text.trim(), source: thought.source })
  }
  // Live streamed text per turn (cumulative; the last delta wins). It
  // renders only while the turn has produced no finished entry — the
  // THOUGHT / final reply supersedes it, so history never doubles.
  const liveTextByTurn = new Map<string, { seq: number; ts: string; text: string }>()
  for (const event of events) {
    if (event.type !== 'MODEL_TEXT_DELTA' || !event.turn_id) continue
    const delta = payloadOf(event, 'MODEL_TEXT_DELTA')
    if (delta?.text) liveTextByTurn.set(event.turn_id, { seq: event.seq, ts: event.ts, text: delta.text })
  }
  const finishedTurns = new Set<string>()
  const entries: ChatEntry[] = []
  for (const event of events) {
    const base = { seq: event.seq, ts: event.ts }
    switch (event.type) {
      case 'TASK_STARTED': {
        const goal = payloadOf(event, 'TASK_STARTED')?.spec.goal?.trim()
        if (goal) entries.push({ ...base, role: 'user', text: goal })
        break
      }
      case 'SLASH_COMMAND_EXECUTED': {
        const executed = payloadOf(event, 'SLASH_COMMAND_EXECUTED')
        if (executed?.command) {
          entries.push({ ...base, role: 'user', text: `/${executed.command}${executed.text ? ` — ${executed.text}` : ''}` })
        }
        break
      }
      case 'THOUGHT': {
        if (!thinking) break
        const text = payloadOf(event, 'THOUGHT')?.text?.trim()
        if (text) {
          entries.push({ ...base, role: 'thought', text: truncateChat(text, 4000) })
          if (event.turn_id) finishedTurns.add(event.turn_id)
        }
        break
      }
      case 'MODEL_REQUEST_FINISHED': {
        const content = payloadOf(event, 'MODEL_REQUEST_FINISHED')?.message?.content?.trim()
        if (!content) break
        if (event.turn_id) finishedTurns.add(event.turn_id)
        // Duplicate of the same-turn tool-call thought (see the
        // pre-scan above): the thought entry already carries this prose.
        const thought = thinking && event.turn_id ? thoughtByTurn.get(event.turn_id) : undefined
        if (thought?.source === 'assistant_tool_call_content' && (thought.text === content || content.startsWith(thought.text))) break
        entries.push({ ...base, role: 'assistant', text: truncateChat(content, 8000) })
        break
      }
      case 'TOOL_CALL_STARTED': {
        const call = payloadOf(event, 'TOOL_CALL_STARTED')?.call
        if (!call) break
        const result = views.get(call.id)?.result
        const imageMeta = result?.meta
        const image = imageMeta?.image_attached === true && typeof imageMeta?.image_path === 'string'
          ? { path: imageMeta.image_path, ...(typeof imageMeta.image_mime === 'string' ? { mime: imageMeta.image_mime } : {}) }
          : undefined
        entries.push({
          ...base,
          role: 'tool',
          tool: call.tool,
          text: summarizeArgs(call.args) ?? '',
          detail: result?.output ? truncateChat(result.output.trim(), 400) : undefined,
          status: result ? toolStatus(result.status) : 'running',
          ...(image ? { image } : {}),
        })
        break
      }
      case 'SKILL_LOADED': {
        // The "why this fired" chip: a skill body entered the context,
        // either because the agent chose it (read_skill) or because the
        // user invoked it explicitly (/skill <name>).
        const loaded = payloadOf(event, 'SKILL_LOADED')
        if (!loaded?.name) break
        entries.push({
          ...base,
          role: 'skill',
          text: `skill loaded: ${loaded.name} (${formatSkillOrigin(loaded.origin)}) — ${loaded.via === 'user' ? 'invoked by you' : 'loaded by agent'}`,
          detail: loaded.source,
          status: 'info',
          skill: { name: loaded.name, origin: loaded.origin, via: loaded.via },
        })
        break
      }
      case 'APPROVAL_REQUESTED': {
        const requested = payloadOf(event, 'APPROVAL_REQUESTED')
        entries.push({
          ...base,
          role: 'approval',
          text: `approval requested — ${approvalLabel(requested?.key)}`,
          detail: requested?.policy ? `policy: ${requested.policy}` : undefined,
          status: 'warning',
        })
        break
      }
      case 'APPROVAL_DECIDED': {
        const decided = payloadOf(event, 'APPROVAL_DECIDED')
        entries.push({
          ...base,
          role: 'approval',
          text: decided?.timed_out
            ? `approval timed out — treated as declined — ${approvalLabel(decided?.key)}`
            : `approval ${decided?.decision ?? 'decided'} — ${approvalLabel(decided?.key)}`,
          detail: [
            decided?.cancelled ? 'cancelled — treated as declined' : undefined,
            decided?.edited ? 'edited before running' : undefined,
            decided?.note ? `note: ${decided.note}` : undefined,
          ].filter(Boolean).join(' · ') || undefined,
          status: decided?.decision === 'grant' ? 'ok' : 'error',
        })
        break
      }
      case 'QUESTION_REQUESTED': {
        const requested = payloadOf(event, 'QUESTION_REQUESTED')
        entries.push({
          ...base,
          role: 'status',
          text: `the agent asked — ${truncateChat(requested?.question.question ?? '', 300)}`,
          detail: 'answer it in the question card below',
          status: 'warning',
        })
        break
      }
      case 'QUESTION_ANSWERED': {
        const answered = payloadOf(event, 'QUESTION_ANSWERED')
        entries.push({
          ...base,
          role: 'status',
          text: answered?.timed_out
            ? 'no answer — the agent continues with stated assumptions'
            : answered?.cancelled
              ? 'question cancelled'
              : `you answered — ${truncateChat(answered?.answer ?? '', 300)}`,
          detail: answered?.question ? `Q: ${truncateChat(answered.question, 200)}` : undefined,
          status: answered?.outcome === 'answered' ? 'ok' : 'warning',
        })
        break
      }
      case 'PLAN_CREATED': {
        const created = payloadOf(event, 'PLAN_CREATED')
        if (created?.documents && created.documents.length > 0) {
          entries.push({
            ...base,
            role: 'status',
            text: 'plan documents written',
            detail: created.documents.join(', '),
            status: 'ok',
          })
        } else {
          entries.push({ ...base, role: 'status', text: `plan created · ${created?.plan?.steps.length ?? 0} steps`, status: 'info' })
        }
        break
      }
      case 'REPLAN_CREATED':
        entries.push({ ...base, role: 'status', text: 'plan revised', detail: payloadOf(event, 'REPLAN_CREATED')?.reason, status: 'info' })
        break
      case 'LOOP_WARNING': {
        const warning = payloadOf(event, 'LOOP_WARNING')
        entries.push({
          ...base,
          role: 'status',
          text: warning?.detail ?? `loop warning — ${warning?.tool ?? 'tool'} repeated ${warning?.repeats ?? 0}×${warning?.suppressed ? ' · repeat suppressed' : ''}`,
          status: 'warning',
        })
        break
      }
      case 'VALIDATION_STARTED':
        entries.push({ ...base, role: 'status', text: 'validation running', status: 'running' })
        break
      case 'VALIDATION_PASSED':
        entries.push({ ...base, role: 'status', text: 'validation passed', status: 'ok' })
        break
      case 'VALIDATION_FAILED':
        entries.push({ ...base, role: 'status', text: 'validation failed', detail: failingChecks(event), status: 'error' })
        break
      case 'FILE_CHANGED': {
        const changed = payloadOf(event, 'FILE_CHANGED')
        entries.push({ ...base, role: 'status', text: `file ${changed?.operation ?? 'changed'} — ${changed?.path ?? 'unknown'}`, status: 'info' })
        break
      }
      case 'ATTACHMENT_ADDED': {
        const attachment = payloadOf(event, 'ATTACHMENT_ADDED')?.attachment
        entries.push({
          ...base,
          role: 'status',
          text: `attached ${attachment?.kind ?? 'file'} — ${attachment?.name ?? 'unknown'}`,
          detail: attachment?.workspacePath,
          status: 'info',
        })
        break
      }
      case 'REVIEW_COMPLETED': {
        const review = payloadOf(event, 'REVIEW_COMPLETED')
        entries.push({
          ...base,
          role: 'status',
          text: review?.blocking ? 'strong-model review: blocking issues' : 'strong-model review: no blocking issues',
          detail: review
            ? `${review.model} reviewed ${review.author_model ?? 'the task model'}'s changes · ${review.findings.length} finding${review.findings.length === 1 ? '' : 's'}${review.blocking ? ' · outcome demoted to partial' : ''}`
            : undefined,
          status: review?.blocking ? 'warning' : 'ok',
        })
        break
      }
      case 'PROVIDER_CHANGED': {
        const changed = payloadOf(event, 'PROVIDER_CHANGED')
        if (changed?.protocol_switched) {
          entries.push({
            ...base,
            role: 'status',
            text: 'switched to text tool protocol',
            detail: `${changed.model ?? 'model'} answered native tool calls unusably, so this task now uses XML-style text tool calls${changed.reason ? ` · ${changed.reason}` : ''}`,
            status: 'info',
          })
        } else if (changed?.reason === 'quality_escalation') {
          entries.push({
            ...base,
            role: 'status',
            text: 'escalated to stronger model',
            detail: `validation failed under ${changed.from_model ?? 'a weaker model'}, so the rest of this task runs on ${changed.to_model ?? 'the strongest model'}`,
            status: 'info',
          })
        } else {
          entries.push({
            ...base,
            role: 'status',
            text: 'provider changed',
            detail: `${changed?.providerId ?? changed?.provider_id ?? 'default'}${changed?.model ? `/${changed.model}` : ''}`,
            status: 'info',
          })
        }
        break
      }
      case 'RECOVERY_STARTED': {
        const recovery = payloadOf(event, 'RECOVERY_STARTED')
        entries.push({ ...base, role: 'status', text: `recovery ${recovery?.strategy ?? ''} — ${recovery?.reason ?? ''}`, detail: `attempt ${recovery?.attempt ?? 0}`, status: 'warning' })
        break
      }
      case 'MODEL_REQUEST_FAILED':
        entries.push({ ...base, role: 'status', text: 'model request failed', detail: payloadOf(event, 'MODEL_REQUEST_FAILED')?.error, status: 'error' })
        break
      case 'MODE_CHANGED': {
        const changed = payloadOf(event, 'MODE_CHANGED')
        entries.push({ ...base, role: 'status', text: `mode ${changed?.from ?? '?'} → ${changed?.to ?? '?'}`, status: 'info' })
        break
      }
      case 'ORCHESTRATION_SKIPPED': {
        const skipped = payloadOf(event, 'ORCHESTRATION_SKIPPED')
        entries.push({ ...base, role: 'status', text: 'orchestration skipped — running directly', detail: skipped?.note, status: 'info' })
        break
      }
      case 'CHILD_TASK_STARTED': {
        const child = payloadOf(event, 'CHILD_TASK_STARTED')?.child
        entries.push({ ...base, role: 'status', text: 'child task started', detail: child?.goal, status: 'running' })
        break
      }
      case 'CHILD_TASK_FINISHED': {
        const child = payloadOf(event, 'CHILD_TASK_FINISHED')?.child
        entries.push({ ...base, role: 'status', text: `child task ${child?.status ?? 'finished'}`, detail: child?.result_summary ?? child?.goal, status: child?.status === 'done' ? 'ok' : 'warning' })
        break
      }
      case 'TASK_COMPLETED': {
        const completed = payloadOf(event, 'TASK_COMPLETED')
        const stopped = completed?.reason === 'aborted' || completed?.reason === 'cancelled'
        entries.push({
          ...base,
          role: 'status',
          text: stopped ? 'task stopped' : `task ${completed?.outcome ?? 'done'}`,
          detail: stopped ? undefined : completionDetail(completed),
          status: stopped ? 'warning' : completed?.outcome === 'success' ? 'ok' : completed?.outcome === 'partial' ? 'warning' : completed?.outcome === 'interrupted' ? 'warning' : 'error',
        })
        break
      }
      default:
        break
    }
  }
  // Turns still in flight: their streamed text is the newest thing the
  // user should see, placed where the finished thought will land.
  if (thinking) {
    for (const [turnId, live] of liveTextByTurn) {
      if (finishedTurns.has(turnId)) continue
      const entry: ChatEntry = { seq: live.seq, ts: live.ts, role: 'thought', text: truncateChat(live.text, 4000), status: 'running' }
      const at = entries.findIndex((candidate) => candidate.seq > live.seq)
      if (at === -1) entries.push(entry)
      else entries.splice(at, 0, entry)
    }
  }
  return entries
}

function toolStatus(status: string): ActivityEntry['status'] {
  if (status === 'ok') return 'ok'
  if (status === 'denied') return 'denied'
  if (status === 'timeout') return 'timeout'
  return 'error'
}

function truncateChat(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text
}

/** Parse the comma/newline-separated model-pool setting into a clean list. */
export function parseModelPool(text: string): string[] {
  const seen = new Set<string>()
  for (const part of text.split(/[,\n]/)) {
    const model = part.trim()
    if (model) seen.add(model)
  }
  return [...seen]
}

/**
 * Whether provider THOUGHT events should render, from the 3-layer session
 * setting: thinking level 'off' hides them, every other level shows them.
 * The deprecated `thinking` boolean is honored when the level is absent
 * (old server), and an unknown session defaults to visible — the same
 * default the composer checkbox used to carry.
 */
export function sessionThinkingOn(session: SessionState | null | undefined): boolean {
  if (!session) return true
  if (session.thinkingLevel) return session.thinkingLevel !== 'off'
  if (typeof session.thinking === 'boolean') return session.thinking
  return true
}

function failingChecks(event: Event): string {
  const payload = payloadOf(event, 'VALIDATION_FAILED')
  const failing = payload?.result.checks.filter((check) => check.status !== 'pass') ?? []
  return failing.map((check) => `${check.name}: ${check.summary}`).join(' | ')
}

function approvalLabel(key: { tool: string; action: string; path?: string } | undefined): string {
  if (!key) return ''
  return `${key.tool} [${key.action}]${key.path ? ` ${key.path}` : ''}`
}

function summarizeArgs(args: unknown): string | undefined {
  if (typeof args !== 'object' || args === null) return undefined
  const text = JSON.stringify(args)
  return text === '{}' ? undefined : text.slice(0, 200)
}