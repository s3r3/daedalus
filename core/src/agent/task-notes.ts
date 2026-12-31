import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ToolCall, ToolResult } from '../contracts.ts';
import { writeFileAtomicSync } from '../fs-atomic.ts';
import { summarizeToolArgs } from './tool-result-clearing.ts';

/**
 * Structured task notes (Fase 2.3 context engineering).
 *
 * A compact, harness-maintained record of what a task has decided,
 * touched, found, and hit — extracted DETERMINISTICALLY from recorded
 * tool calls/results, not via a model-invoked notes tool. Design
 * justification from the codebase: the loop already ledgers every call
 * (changed files, clarifying answers, command failures) for the
 * completion gate, and the models Daedalus targets include weak routed
 * ones that cannot be relied on to spend turns maintaining notes. A
 * deterministic extractor costs zero model turns, cannot be forgotten,
 * and its content is exactly the evidence the gate already trusts.
 *
 * Notes are persisted per task (`<taskDir>/notes.json` + human-readable
 * `notes.md`, next to `events.jsonl`/`state.json`), injected compactly
 * into every model request, and therefore survive tool-result clearing
 * (they are not tool results) and a same-task-id resume (loaded and
 * merged at run start). A follow-up task in the same conversation gets
 * a fresh task id and fresh notes — carrying notes across tasks is a
 * documented limitation, not silently implied.
 */

export type TaskNotes = {
  decisions: string[];
  filesTouched: string[];
  findings: string[];
  errors: string[];
};

export const EMPTY_TASK_NOTES: TaskNotes = { decisions: [], filesTouched: [], findings: [], errors: [] };

const MAX_ENTRIES_PER_SECTION = 20;
const MAX_ENTRY_CHARS = 200;
export const MAX_NOTES_RENDER_CHARS = 1_400;

function clip(text: string, max = MAX_ENTRY_CHARS): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function add(list: string[], entry: string): void {
  const clipped = clip(entry);
  if (!clipped || list.includes(clipped)) return;
  list.push(clipped);
  if (list.length > MAX_ENTRIES_PER_SECTION) list.splice(0, list.length - MAX_ENTRIES_PER_SECTION);
}

function firstLine(text: string): string {
  return text.split('\n').find((line) => line.trim().length > 0) ?? '';
}

const READ_TOOLS = new Set(['read_file', 'list_dir']);

/**
 * Fold one finished tool call into the notes. Pure: returns a new
 * object only when something was recorded, so callers can skip the
 * disk write on no-ops.
 */
export function recordToolCallInNotes(notes: TaskNotes, call: ToolCall, result: ToolResult): TaskNotes {
  const next: TaskNotes = {
    decisions: [...notes.decisions],
    filesTouched: [...notes.filesTouched],
    findings: [...notes.findings],
    errors: [...notes.errors],
  };
  const args = (call.args ?? {}) as Record<string, unknown>;
  const path = typeof args.path === 'string' && args.path.length > 0 ? args.path : undefined;
  const summary = summarizeToolArgs(call.tool, call.args);

  if (call.tool === 'ask_user') {
    // The user's answer is a decision the rest of the task builds to.
    if (result.status === 'ok' && result.meta?.outcome === 'answered') {
      const question = typeof args.question === 'string' ? clip(args.question, 120) : 'question';
      add(next.decisions, `"${question}" → ${clip(firstLine(result.output), 120)}`);
    }
  } else if (result.status !== 'ok') {
    add(next.errors, `${call.tool}${summary ? `(${summary})` : ''} ${result.status}: ${clip(firstLine(result.output), 140)}`);
  } else if (result.meta?.mutating === true) {
    if (path) {
      if (!next.filesTouched.includes(path)) add(next.filesTouched, path);
      add(next.findings, `${call.tool} ${path}`);
    } else {
      add(next.findings, `${call.tool}${summary ? `(${summary})` : ''} ok`);
    }
  } else if (call.tool === 'run_command') {
    add(next.findings, `command ok: ${clip(summary || firstLine(result.output), 140)}`);
  } else if (READ_TOOLS.has(call.tool) || /search|grep/.test(call.tool)) {
    // What was inspected, so a cleared result still leaves a trace of
    // where the model has already looked (anti re-read-loop evidence).
    add(next.findings, `${call.tool}${summary ? `(${summary})` : ''} — ${result.output.length.toLocaleString('en-US')} chars`);
  }
  const changed = (Object.keys(next) as Array<keyof TaskNotes>).some(
    (key) => next[key].length !== notes[key].length || next[key].some((entry, i) => entry !== notes[key][i]),
  );
  return changed ? next : notes;
}

export function taskNotesEmpty(notes: TaskNotes): boolean {
  return notes.decisions.length === 0 && notes.filesTouched.length === 0
    && notes.findings.length === 0 && notes.errors.length === 0;
}

/**
 * Compact model-facing rendering. `todos` are the plan's unfinished
 * steps, supplied by the caller from live state (not persisted — the
 * plan already persists in state.json). Hard-capped so notes can never
 * become the context problem they exist to solve.
 */
export function renderTaskNotes(notes: TaskNotes, todos: string[] = []): string | undefined {
  const sections: string[] = [];
  const section = (title: string, entries: string[]) => {
    if (entries.length > 0) sections.push(`${title}:\n${entries.map((entry) => `- ${entry}`).join('\n')}`);
  };
  section('Decisions (user answers — build to these)', notes.decisions);
  section('Files touched', notes.filesTouched);
  section('Findings', notes.findings);
  section('Errors hit', notes.errors);
  section('TODO (unfinished plan steps)', todos.slice(0, 8).map((todo) => clip(todo, 120)));
  if (sections.length === 0) return undefined;
  const body = `[task notes — maintained by the harness from recorded tool calls; they survive context clearing, trust them over cleared tool results]\n${sections.join('\n')}`;
  return body.length > MAX_NOTES_RENDER_CHARS ? `${body.slice(0, MAX_NOTES_RENDER_CHARS - 1)}…` : body;
}

export function taskNotesPaths(taskDir: string): { json: string; markdown: string } {
  return { json: join(taskDir, 'notes.json'), markdown: join(taskDir, 'notes.md') };
}

/** Load persisted notes for a task (resume); missing/corrupt → empty. */
export function loadTaskNotes(taskDir: string): TaskNotes {
  try {
    const parsed = JSON.parse(readFileSync(taskNotesPaths(taskDir).json, 'utf8')) as Record<string, unknown>;
    const list = (value: unknown): string[] => (Array.isArray(value)
      ? value.filter((entry): entry is string => typeof entry === 'string').slice(-MAX_ENTRIES_PER_SECTION)
      : []);
    return {
      decisions: list(parsed.decisions),
      filesTouched: list(parsed.files_touched),
      findings: list(parsed.findings),
      errors: list(parsed.errors),
    };
  } catch {
    return { decisions: [], filesTouched: [], findings: [], errors: [] };
  }
}

/** Persist notes.json + notes.md in the task dir. Fail-open: notes are an optimisation, never a failure mode. */
export function saveTaskNotes(taskDir: string, taskId: string, notes: TaskNotes): void {
  try {
    mkdirSync(taskDir, { recursive: true });
    const paths = taskNotesPaths(taskDir);
    writeFileAtomicSync(paths.json, `${JSON.stringify({
      version: 1,
      task_id: taskId,
      updated_at: new Date().toISOString(),
      decisions: notes.decisions,
      files_touched: notes.filesTouched,
      findings: notes.findings,
      errors: notes.errors,
    }, null, 2)}\n`);
    const rendered = renderTaskNotes(notes) ?? '(no notes yet)';
    writeFileAtomicSync(paths.markdown, `# Task notes — ${taskId}\n\n${rendered}\n`);
  } catch {
    // Best effort only; the in-memory notes still ride into requests.
  }
}
