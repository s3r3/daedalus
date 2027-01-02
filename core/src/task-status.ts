/**
 * Canonical task status labels (Fase 4.2).
 *
 * One vocabulary shared by Web, CLI, and the server task summary, so a
 * task never reads as plain "running" while it is actually blocked on
 * the user, paused, or stalled — and a user-stopped task never reads as
 * "failed". Raw state words (`active`, `cancelled`, outcome strings)
 * stay in state/report files; this is the display derivation.
 *
 * Note on Q1/Q5/Q8: those identifiers appear only as an undefined
 * "server-contract round" mention in docs/architecture.md and
 * docs/limitations-and-future-work.md; no definition exists in code,
 * docs, or GitHub issues. This module is the honest replacement: the
 * labels below are defined here and tested.
 */

export type TaskStatusLabel =
  | 'idle'
  | 'running'
  | 'waiting-approval'
  | 'waiting-answer'
  | 'paused'
  | 'stalled'
  | 'done'
  | 'partial'
  | 'stopped'
  | 'interrupted'
  | 'failed';

export type TaskStatusInput = {
  /** Raw state.status (created|pending|active|running|done|failed|cancelled|…). */
  status?: string;
  /** Report outcome when finished (success|partial|failed|interrupted|…). */
  outcome?: string;
  /** state.last_error; 'aborted' marks a user stop, not a failure. */
  lastError?: string;
  /** A live runner exists for this task in this process. */
  running?: boolean;
  paused?: boolean;
  pendingApprovals?: number;
  pendingQuestions?: number;
  stalled?: boolean;
  /** TASK_COMPLETED cancelled_by: 'aborted' alone conflates user Stop
   * with a model `stop:` reply (live closing verify 2027-01-02: CLI
   * read "stopped — Stopped by you" for a model decision). */
  cancelledBy?: 'user' | 'model' | 'watchdog';
};

/** cancelled_by of the last TASK_COMPLETED event, if recorded. */
export function cancelledByFromEvents(events: ReadonlyArray<{ type: string; payload?: unknown }>): 'user' | 'model' | 'watchdog' | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (event?.type !== 'TASK_COMPLETED') continue;
    const by = (event.payload as { cancelled_by?: unknown } | undefined)?.cancelled_by;
    return by === 'user' || by === 'model' || by === 'watchdog' ? by : undefined;
  }
  return undefined;
}

const ACTIVE = new Set(['created', 'pending', 'active', 'running']);

export function deriveTaskStatusLabel(input: TaskStatusInput): TaskStatusLabel {
  const status = input.status ?? '';
  const outcome = input.outcome ?? '';
  // A task the harness stopped for repeating itself is stalled, not a
  // generic partial/failed: the repetition breaker (and the older
  // stall/hard-pause stops) name exactly that state. This wins over
  // the partial outcome the runtime reports for these stops.
  if (input.lastError === 'repetition_stalled' || input.lastError === 'no_progress' || input.lastError === 'loop_hard_pause') return 'stalled';
  // Terminal first: a finished task is never "waiting" or "running",
  // whatever stale counters say. The report outcome is more specific
  // than the coarse state status: runners persist status 'done' even
  // when the outcome is partial (found live on the laptop, Fase 4
  // verification), so partial/interrupted/failed outcomes must win
  // over a bare 'done' instead of being masked by it.
  if (outcome === 'partial' || status === 'partial') return 'partial';
  if (outcome === 'interrupted' || status === 'interrupted') return 'interrupted';
  if (input.lastError === 'aborted' && input.cancelledBy === 'watchdog') return 'stalled';
  if (input.lastError === 'aborted' && input.cancelledBy === 'model') return 'failed';
  if (status === 'cancelled' || outcome === 'cancelled' || outcome === 'stopped' || input.lastError === 'aborted') return 'stopped';
  if (outcome === 'failed' || status === 'failed') return 'failed';
  if (outcome === 'success' || status === 'done' || status === 'success') return 'done';
  if (ACTIVE.has(status) || input.running) {
    if (input.stalled) return 'stalled';
    if ((input.pendingApprovals ?? 0) > 0) return 'waiting-approval';
    if ((input.pendingQuestions ?? 0) > 0) return 'waiting-answer';
    if (input.paused) return 'paused';
    return 'running';
  }
  return 'idle';
}

/** Human sentence for each label (CLI + tooltips). */
export const TASK_STATUS_TEXT: Record<TaskStatusLabel, string> = {
  idle: 'Not started',
  running: 'Running',
  'waiting-approval': 'Waiting for your approval',
  'waiting-answer': 'Waiting for your answer',
  paused: 'Paused',
  stalled: 'Stalled — no progress, being stopped',
  done: 'Done',
  partial: 'Done with failures',
  stopped: 'Stopped by you',
  interrupted: 'Interrupted',
  failed: 'Failed',
};
