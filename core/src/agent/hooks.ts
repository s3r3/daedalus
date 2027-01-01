import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ToolResult } from '../contracts.ts';
import { runSandboxedCapture } from '../sandboxed-exec.ts';
import { childEnv } from '../secrets.ts';
import { readConfinedFile } from '../path-confinement.ts';

/**
 * Project hooks: shell commands a workspace ships in `.daedalus/hooks.json`
 * that run before/after tool calls. A pre-tool hook can veto a call (exit
 * code 2, or a stdout JSON body `{"block": true, "reason": "..."}`); a
 * post-tool hook's stdout is appended to the tool result so the model sees
 * it. `hooks.json` is trusted project config — like a Makefile, it runs
 * shell commands by design — so it only ever runs for the workspace that
 * defines it, and `DAEDALUS_HOOKS=off` disables it outright. Timeouts,
 * crashes, and malformed config are fail-open: hooks advise and veto
 * explicitly, they never hang or silently break a run.
 */

export const HOOKS_CONFIG_RELATIVE_PATH = '.daedalus/hooks.json';

export type HookPhase = 'pre_tool' | 'post_tool';

export type HookRule = {
  /** Tool-name pattern: `write_file`, `run_command`, `*` (any), or `a|b` alternatives; `*` is a wildcard inside a name. */
  match: string;
  /** Shell command, run with `sh -c` in the workspace root. */
  command: string;
  timeoutMs?: number;
  /**
   * Wire format (Fase 3.4): `daedalus` (env vars, default) or `claude`
   * (Claude Code hooks: JSON on stdin, exit 2 / decision JSON blocks).
   */
  format?: 'daedalus' | 'claude';
  /** Source file the rule came from, for warnings/diagnostics. */
  source?: string;
};

export type HooksConfig = {
  pre_tool: HookRule[];
  post_tool: HookRule[];
};

export type LoadHooksResult = {
  hooks: HooksConfig;
  /** Human-readable problem (missing-shape entries, invalid JSON); config stays usable (fail-open). */
  warning?: string;
};

export type HookExecution = {
  phase: HookPhase;
  tool: string;
  command: string;
  outcome: 'allowed' | 'blocked' | 'error' | 'timeout';
  reason?: string;
  duration_ms: number;
};

const EMPTY_HOOKS: HooksConfig = { pre_tool: [], post_tool: [] };
const DEFAULT_HOOK_TIMEOUT_MS = 10_000;
const MAX_HOOK_OUTPUT_CHARS = 32_000;
const MAX_HOOK_NOTE_CHARS = 500;
const MAX_INLINE_ARGS_CHARS = 16_000;

export const CLAUDE_HOOKS_FILES = ['.claude/settings.json', '.claude/settings.local.json'] as const;

/** Claude Code tool names → Daedalus tool names (matcher translation). */
export const CLAUDE_TOOL_NAME_MAP: Record<string, string> = {
  Bash: 'run_command',
  Read: 'read_file',
  Write: 'write_file',
  Edit: 'edit_file',
  MultiEdit: 'edit_file',
  NotebookEdit: 'edit_file',
  Glob: 'list_files',
  Grep: 'search_files',
  LS: 'list_files',
  WebFetch: 'fetch_url',
  WebSearch: 'search_web',
  Task: 'spawn_subagent',
};

/** Daedalus tool name → Claude Code name (stdin payload `tool_name`). */
export function claudeToolName(daedalusTool: string): string {
  for (const [claude, daedalus] of Object.entries(CLAUDE_TOOL_NAME_MAP)) {
    if (daedalus === daedalusTool) return claude;
  }
  return daedalusTool;
}

/** Translate a Claude matcher (`Bash`, `Edit|Write`, `.*`, empty) to a Daedalus pattern. */
export function translateClaudeMatcher(matcher: unknown): string {
  if (typeof matcher !== 'string' || matcher.trim() === '' || matcher.trim() === '.*' || matcher.trim() === '*') return '*';
  return matcher.split('|').map((part) => {
    const name = part.trim();
    return CLAUDE_TOOL_NAME_MAP[name] ?? name;
  }).join('|');
}

/**
 * Parse Claude Code hooks from a settings object:
 * `{ hooks: { PreToolUse: [{ matcher, hooks: [{ type: 'command', command, timeout }] }], PostToolUse: [...] } }`.
 * Non-command hook types are skipped with a problem note (never executed).
 */
export function parseClaudeHooks(parsed: unknown, source: string, problems: string[]): HooksConfig {
  const hooks: HooksConfig = { pre_tool: [], post_tool: [] };
  if (typeof parsed !== 'object' || parsed === null) return hooks;
  const raw = (parsed as Record<string, unknown>).hooks;
  if (typeof raw !== 'object' || raw === null) return hooks;
  const phases: Array<[string, 'pre_tool' | 'post_tool']> = [['PreToolUse', 'pre_tool'], ['PostToolUse', 'post_tool']];
  for (const [claudePhase, phase] of phases) {
    const groups = (raw as Record<string, unknown>)[claudePhase];
    if (groups === undefined) continue;
    if (!Array.isArray(groups)) {
      problems.push(`${source}: hooks.${claudePhase} must be an array; ignored`);
      continue;
    }
    for (const [groupIndex, group] of groups.entries()) {
      if (typeof group !== 'object' || group === null) continue;
      const record = group as Record<string, unknown>;
      const match = translateClaudeMatcher(record.matcher);
      const entries = Array.isArray(record.hooks) ? record.hooks : [];
      for (const [index, entry] of entries.entries()) {
        if (typeof entry !== 'object' || entry === null) continue;
        const hook = entry as Record<string, unknown>;
        if (hook.type !== undefined && hook.type !== 'command') {
          problems.push(`${source}: hooks.${claudePhase}[${groupIndex}].hooks[${index}] type ${String(hook.type)} is not supported (command only); skipped`);
          continue;
        }
        if (typeof hook.command !== 'string' || hook.command.trim() === '') continue;
        hooks[phase].push({
          match,
          command: hook.command,
          format: 'claude',
          source,
          ...(typeof hook.timeout === 'number' && hook.timeout > 0 ? { timeoutMs: hook.timeout * 1000 } : {}),
        });
      }
    }
  }
  return hooks;
}

export async function loadHooksConfig(workspaceRoot: string): Promise<LoadHooksResult> {
  const problems: string[] = [];
  const hooks: HooksConfig = { pre_tool: [], post_tool: [] };
  // Daedalus format: .daedalus/hooks.json (trusted project config).
  try {
    const raw = (await readConfinedFile(workspaceRoot, HOOKS_CONFIG_RELATIVE_PATH)).toString('utf8');
    try {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed !== 'object' || parsed === null) {
        problems.push(`${HOOKS_CONFIG_RELATIVE_PATH} must contain a JSON object; hooks ignored`);
      } else {
        hooks.pre_tool.push(...parseRules((parsed as Record<string, unknown>).pre_tool, 'pre_tool', problems));
        hooks.post_tool.push(...parseRules((parsed as Record<string, unknown>).post_tool, 'post_tool', problems));
      }
    } catch (error) {
      problems.push(`${HOOKS_CONFIG_RELATIVE_PATH} is not valid JSON (${(error as Error).message}); hooks ignored`);
    }
  } catch (error) {
    if (String(error).includes('escapes workspace root')) {
      problems.push(`${HOOKS_CONFIG_RELATIVE_PATH} refused — config path escapes the workspace root (symlink?); hooks ignored`);
    }
    // Missing file: no Daedalus hooks, Claude hooks below may still exist.
  }
  // Claude Code format (Fase 3.4): .claude/settings.json + settings.local.json.
  // Same trust model as .daedalus/hooks.json — workspace-supplied shell
  // commands, sandboxed, DAEDALUS_HOOKS=off disables both.
  for (const relative of CLAUDE_HOOKS_FILES) {
    let raw: string;
    try {
      raw = (await readConfinedFile(workspaceRoot, relative)).toString('utf8');
    } catch (error) {
      if (String(error).includes('escapes workspace root')) {
        problems.push(`${relative} refused — config path escapes the workspace root (symlink?); hooks ignored`);
      }
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      const claude = parseClaudeHooks(parsed, relative, problems);
      hooks.pre_tool.push(...claude.pre_tool);
      hooks.post_tool.push(...claude.post_tool);
    } catch (error) {
      problems.push(`${relative} is not valid JSON (${(error as Error).message}); hooks ignored`);
    }
  }
  return problems.length ? { hooks, warning: problems.join('; ') } : { hooks };
}

function parseRules(value: unknown, phase: HookPhase, problems: string[]): HookRule[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    problems.push(`${phase} must be an array; ignored`);
    return [];
  }
  const rules: HookRule[] = [];
  value.forEach((entry, index) => {
    if (typeof entry !== 'object' || entry === null) {
      problems.push(`${phase}[${index}] is not an object; skipped`);
      return;
    }
    const record = entry as Record<string, unknown>;
    if (typeof record.command !== 'string' || record.command.trim() === '') {
      problems.push(`${phase}[${index}] has no shell "command"; skipped`);
      return;
    }
    rules.push({
      match: typeof record.match === 'string' && record.match.trim() !== '' ? record.match : '*',
      command: record.command,
      ...(typeof record.timeoutMs === 'number' && record.timeoutMs > 0 ? { timeoutMs: record.timeoutMs } : {}),
    });
  });
  return rules;
}

/** `*` matches any tool; `a|b` is an alternation; a `*` inside a name is a glob wildcard. */
export function hookMatches(pattern: string, toolName: string): boolean {
  return pattern.split('|').some((alternative) => {
    const trimmed = alternative.trim();
    if (trimmed === '' || trimmed === '*') return true;
    const regex = new RegExp(`^${trimmed.split('*').map(escapeRegExp).join('.*')}$`);
    return regex.test(toolName);
  });
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

type ShellOutcome = { exitCode: number | null; stdout: string; stderr: string; timedOut: boolean };

async function runShell(command: string, cwd: string, env: NodeJS.ProcessEnv, timeoutMs: number, input?: string): Promise<ShellOutcome> {
  // Fase 1.5: project hooks are workspace-supplied shell commands, so
  // they run inside the OS sandbox (write workspace + tmp only,
  // credentials masked, network off). Sandbox unavailable = hook does
  // NOT run (fail closed for the hook); the hook system itself stays
  // fail-open for the tool call, recorded as an error outcome.
  try {
    const result = await runSandboxedCapture('sh', ['-c', command], {
      workspaceRoot: cwd, cwd, env, timeoutMs, detached: true,
      maxBuffer: MAX_HOOK_OUTPUT_CHARS * 2,
      ...(input !== undefined ? { input } : {}),
    });
    return {
      exitCode: result.code,
      stdout: result.stdout.slice(0, MAX_HOOK_OUTPUT_CHARS),
      stderr: result.stderr.slice(0, MAX_HOOK_OUTPUT_CHARS),
      timedOut: result.timedOut,
    };
  } catch (error) {
    return { exitCode: null, stdout: '', stderr: `hook not run: ${(error as Error).message}`, timedOut: false };
  }
}

async function hookEnv(base: {
  phase: HookPhase;
  tool: string;
  args: unknown;
  result?: ToolResult;
  command: string;
}): Promise<{ env: NodeJS.ProcessEnv; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), 'daedalus-hook-'));
  const argsFile = join(dir, 'args.json');
  await writeFile(argsFile, JSON.stringify(base.args ?? null, null, 2), 'utf8');
  const argsJson = JSON.stringify(base.args ?? null);
  const env: NodeJS.ProcessEnv = {
    ...childEnv(),
    DAEDALUS_HOOK_PHASE: base.phase,
    DAEDALUS_HOOK_TOOL: base.tool,
    DAEDALUS_HOOK_COMMAND: base.command,
    DAEDALUS_HOOK_ARGS_FILE: argsFile,
    ...(argsJson.length <= MAX_INLINE_ARGS_CHARS ? { DAEDALUS_HOOK_ARGS_JSON: argsJson } : {}),
  };
  if (base.result) {
    const resultFile = join(dir, 'result.json');
    await writeFile(resultFile, JSON.stringify({ status: base.result.status, output: base.result.output.slice(0, 8_000), truncated: base.result.truncated }, null, 2), 'utf8');
    env.DAEDALUS_HOOK_RESULT_STATUS = base.result.status;
    env.DAEDALUS_HOOK_RESULT_FILE = resultFile;
  }
  return { env, cleanup: () => rm(dir, { recursive: true, force: true }).catch(() => undefined) };
}

function blockReasonFrom(outcome: ShellOutcome): string | undefined {
  const stdout = outcome.stdout.trim();
  if (stdout) {
    try {
      const parsed = JSON.parse(stdout) as {
        block?: unknown;
        reason?: unknown;
        decision?: unknown;
        hookSpecificOutput?: { permissionDecision?: unknown; permissionDecisionReason?: unknown };
      };
      if (parsed && parsed.block === true) {
        return typeof parsed.reason === 'string' && parsed.reason.trim() ? parsed.reason.trim() : 'blocked by hook';
      }
      // Claude Code: {"decision":"block","reason":...} or
      // {"hookSpecificOutput":{"permissionDecision":"deny",...}}
      if (parsed && parsed.decision === 'block') {
        return typeof parsed.reason === 'string' && parsed.reason.trim() ? parsed.reason.trim() : 'blocked by hook';
      }
      const specific = parsed?.hookSpecificOutput;
      if (specific && specific.permissionDecision === 'deny') {
        return typeof specific.permissionDecisionReason === 'string' && specific.permissionDecisionReason.trim()
          ? specific.permissionDecisionReason.trim()
          : 'blocked by hook';
      }
    } catch {
      // Not JSON: exit code decides, stdout becomes the reason (below).
    }
  }
  if (outcome.exitCode === 2) {
    // Claude Code blocks with exit 2 and the reason on stderr.
    const firstLine = (outcome.stderr.trim() || stdout).split('\n').map((line) => line.trim()).find(Boolean);
    return firstLine ?? 'blocked by hook (exit 2)';
  }
  return undefined;
}

/** Claude-format stdin payload for one hook invocation. */
function claudeHookInput(phase: HookPhase, tool: string, args: unknown, cwd: string, result?: ToolResult): string {
  return JSON.stringify({
    hook_event_name: phase === 'pre_tool' ? 'PreToolUse' : 'PostToolUse',
    tool_name: claudeToolName(tool),
    tool_input: args ?? {},
    cwd,
    ...(result ? { tool_response: { status: result.status, output: result.output.slice(0, 8_000) } } : {}),
  });
}

export type PreToolHookOutcome = {
  blocked: boolean;
  reason?: string;
  command?: string;
  executions: HookExecution[];
};

/**
 * Run matching pre-tool hooks in order. The first explicit veto (exit 2 or
 * a JSON `{"block": true}` body) blocks the call; every other failure —
 * timeout, crash, non-zero exit — is recorded and the call proceeds.
 */
export async function runPreToolHooks(options: {
  workspaceRoot: string;
  hooks: HooksConfig;
  tool: string;
  args: unknown;
}): Promise<PreToolHookOutcome> {
  const executions: HookExecution[] = [];
  for (const rule of options.hooks.pre_tool) {
    if (!hookMatches(rule.match, options.tool)) continue;
    const started = Date.now();
    let outcome: ShellOutcome;
    let env: NodeJS.ProcessEnv;
    let cleanup: () => Promise<void>;
    try {
      ({ env, cleanup } = await hookEnv({ phase: 'pre_tool', tool: options.tool, args: options.args, command: rule.command }));
    } catch {
      executions.push({ phase: 'pre_tool', tool: options.tool, command: rule.command, outcome: 'error', reason: 'could not prepare hook environment', duration_ms: Date.now() - started });
      continue;
    }
    try {
      outcome = await runShell(rule.command, options.workspaceRoot, env, rule.timeoutMs ?? DEFAULT_HOOK_TIMEOUT_MS,
        rule.format === 'claude' ? claudeHookInput('pre_tool', options.tool, options.args, options.workspaceRoot) : undefined);
    } finally {
      await cleanup();
    }
    const duration = Date.now() - started;
    if (outcome.timedOut) {
      executions.push({ phase: 'pre_tool', tool: options.tool, command: rule.command, outcome: 'timeout', duration_ms: duration });
      continue;
    }
    const reason = blockReasonFrom(outcome);
    if (reason !== undefined) {
      executions.push({ phase: 'pre_tool', tool: options.tool, command: rule.command, outcome: 'blocked', reason, duration_ms: duration });
      return { blocked: true, reason, command: rule.command, executions };
    }
    executions.push({
      phase: 'pre_tool',
      tool: options.tool,
      command: rule.command,
      outcome: outcome.exitCode === 0 || outcome.exitCode === null ? 'allowed' : 'error',
      ...(outcome.exitCode !== null && outcome.exitCode !== 0 ? { reason: `exit ${outcome.exitCode} (fail-open: call allowed)` } : {}),
      duration_ms: duration,
    });
  }
  return { blocked: false, executions };
}

export type PostToolHookOutcome = {
  /** Trimmed stdout notes to append to the tool result as `hook: …` lines. */
  notes: string[];
  executions: HookExecution[];
};

/** Run matching post-tool hooks; their stdout (trimmed, capped) advises the model via the tool result. */
export async function runPostToolHooks(options: {
  workspaceRoot: string;
  hooks: HooksConfig;
  tool: string;
  args: unknown;
  result: ToolResult;
}): Promise<PostToolHookOutcome> {
  const notes: string[] = [];
  const executions: HookExecution[] = [];
  for (const rule of options.hooks.post_tool) {
    if (!hookMatches(rule.match, options.tool)) continue;
    const started = Date.now();
    let prepared: { env: NodeJS.ProcessEnv; cleanup: () => Promise<void> };
    try {
      prepared = await hookEnv({ phase: 'post_tool', tool: options.tool, args: options.args, result: options.result, command: rule.command });
    } catch {
      executions.push({ phase: 'post_tool', tool: options.tool, command: rule.command, outcome: 'error', reason: 'could not prepare hook environment', duration_ms: Date.now() - started });
      continue;
    }
    let outcome: ShellOutcome;
    try {
      outcome = await runShell(rule.command, options.workspaceRoot, prepared.env, rule.timeoutMs ?? DEFAULT_HOOK_TIMEOUT_MS,
        rule.format === 'claude' ? claudeHookInput('post_tool', options.tool, options.args, options.workspaceRoot, options.result) : undefined);
    } finally {
      await prepared.cleanup();
    }
    const duration = Date.now() - started;
    if (outcome.timedOut) {
      executions.push({ phase: 'post_tool', tool: options.tool, command: rule.command, outcome: 'timeout', duration_ms: duration });
      continue;
    }
    let note = outcome.stdout.trim();
    if (rule.format === 'claude' && note.startsWith('{')) {
      try {
        const parsed = JSON.parse(note) as { hookSpecificOutput?: { additionalContext?: unknown }; reason?: unknown };
        const context = parsed.hookSpecificOutput?.additionalContext;
        note = typeof context === 'string' ? context.trim() : '';
      } catch {
        // Plain-text stdout stays a note, as in Claude Code.
      }
    }
    if (note) notes.push(note.length > MAX_HOOK_NOTE_CHARS ? `${note.slice(0, MAX_HOOK_NOTE_CHARS)}…` : note);
    executions.push({
      phase: 'post_tool',
      tool: options.tool,
      command: rule.command,
      outcome: outcome.exitCode === 0 || outcome.exitCode === null ? 'allowed' : 'error',
      ...(outcome.exitCode !== null && outcome.exitCode !== 0 ? { reason: `exit ${outcome.exitCode} (fail-open)` } : {}),
      duration_ms: duration,
    });
  }
  return { notes, executions };
}

/** Format one post-hook note the way it is appended to a tool result. */
export function hookNoteLine(note: string): string {
  return `hook: ${note}`;
}
