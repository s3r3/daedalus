import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import {
  CommandValidator,
  ProviderRegistryStore,
  TaskRunner,
  TaskStore,
  loadSettings,
  type CostEstimate,
  seedProviderFromSettings,
  type Event,
  type LLMProvider,
  type ModelStrategy,
  type Settings,
  type ValidationCommand,
  type Validator,
} from '../../core/src/index.ts';

export type EvaluationMode = 'deterministic' | 'live';
/** System under measurement (Fase 2.2 protocol): full Daedalus vs the two baselines. */
export type EvaluationSystem = 'daedalus' | 'single-shot' | 'minimal-loop';
/**
 * Failure taxonomy (Fase 2.2). Every non-success run maps to exactly one
 * class; `none` is reserved for success. Precedence in classifyFailure:
 * timeout > approval_blocked > budget_exceeded > loop_guard >
 * provider_error > tool_error > validation_failed > other, except that
 * provider failures with no successful model request outrank the
 * max_errors budget they burned. Terminal
 * stop reasons outrank downstream symptoms (a provider 503 that leaves
 * validation failing is provider_error, not validation_failed).
 */
export const FAILURE_TAXONOMY = ['provider_error', 'validation_failed', 'budget_exceeded', 'loop_guard', 'tool_error', 'timeout', 'approval_blocked', 'other'] as const;
export type FailureTaxonomy = (typeof FAILURE_TAXONOMY)[number] | 'none';
export type { ModelStrategy };
export type TaskCategory = 'bug_fix' | 'feature_addition' | 'refactor' | 'multi_file_bug' | 'terminal';
/** core = original 12-task suite; hard = multi-file synthesized bugs; terminal = shell/file/git final-state tasks. */
export type TaskSuite = 'core' | 'hard' | 'terminal';
export type SuiteSelection = TaskSuite | 'all';

export interface DeterministicStep {
  tool: string;
  args: Record<string, unknown>;
}

export interface SetupCommand {
  command: string;
  args: string[];
}

export interface EvaluationTask {
  id: string;
  suite?: TaskSuite;
  category: TaskCategory;
  title: string;
  goal: string;
  doneCriteria: string[];
  setupFiles: Record<string, string>;
  /** Harness-side commands run after fixture creation, before the agent starts (e.g. git init/commit for terminal fixtures the agent itself may not create). Never shown to the agent. */
  setupCommands?: SetupCommand[];
  validationCommands: ValidationCommand[];
  /**
   * Path (relative to evaluation/) of a held-out validator script. The
   * script lives OUTSIDE the task workspace and is never copied into the
   * fixture or named in the prompt; the runner executes it as
   * `node <validator> <workspace>` after the agent finishes. Required
   * for hard/terminal tasks.
   */
  heldOutValidator?: string;
  deterministicScript: DeterministicStep[];
  /** Deliberately wrong/partial fix used by mutation-check: the held-out validator must FAIL after applying it. */
  mutationScript?: DeterministicStep[];
}

export function suiteOf(task: EvaluationTask): TaskSuite {
  return task.suite ?? 'core';
}

/** Provider pacing for live runs against rate-limited (e.g. free-tier TPM) providers. */
export interface EvaluationPacing {
  /** Sleep between task runs (not before the first); 0 = no delay. */
  delayMs: number;
  /**
   * Agent-loop backoff after a transient provider failure (429/5xx):
   * Retry-After/reset hint honoured up to retryAfterCapMs, else
   * baseMs doubling to maxMs. Absent = core defaults (500ms..8s, cap 60s).
   */
  providerBackoff?: { baseMs?: number; maxMs?: number; retryAfterCapMs?: number };
}

export interface EvaluationConfig {
  mode: EvaluationMode;
  system?: EvaluationSystem;
  repetitions?: number;
  providerName: string;
  providerId?: string;
  model?: string;
  models?: string[];
  modelStrategy?: ModelStrategy;
  seed: number;
  temperature: number;
  maxIterations: number;
  maxErrors: number;
  /** Pacing actually used, recorded so a paced run is never compared as unpaced. */
  pacing?: EvaluationPacing;
}

export interface ValidationEvidence {
  name: string;
  cmd: string;
  status: string;
  exit_code: number | null;
  summary: string;
}

export interface EvaluationRunRecord {
  run_id: string;
  task_id: string;
  title: string;
  suite: TaskSuite;
  category: TaskCategory;
  mode: EvaluationMode;
  /** System under measurement; absent in pre-2.2 records (= daedalus, or single-shot when mode says so). */
  system?: EvaluationSystem;
  /** 1-based repetition index within its task×model cell; absent = 1. */
  repetition?: number;
  /** Provider-reported token usage summed over the run, when present. */
  tokens?: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
  /** Fase 3.2: cost from user-configured prices only; unknown = BELUM ADA. */
  cost?: CostEstimate;
  outcome: string;
  state_status: string;
  last_error?: string;
  failure_taxonomy: string;
  turns: number;
  iterations: number;
  tool_calls: number;
  tool_calls_by_name: Record<string, number>;
  wall_clock_ms: number;
  retries: number;
  recovery_events: number;
  replans: number;
  approvals: number;
  events: number;
  files_changed: number;
  commands: number;
  validation: ValidationEvidence[];
  checks_passed: number;
  checks_failed: number;
  final_diff: string;
  provider: { name: string; id?: string; model?: string; models?: string[]; modelStrategy?: ModelStrategy };
  config: EvaluationConfig;
  workspace: string;
  event_log: string;
  started_at: string;
  finished_at: string;
}

export interface RunEvaluationOptions {
  mode: EvaluationMode;
  outputRoot: string;
  suite?: SuiteSelection;
  taskIds?: string[];
  category?: TaskCategory;
  limit?: number;
  providerId?: string;
  model?: string;
  models?: string[];
  modelStrategy?: ModelStrategy;
  seed?: number;
  tasksFile?: string;
  /** Run each task N times (default 1); aggregation reports mean±sd per cell. */
  repetitions?: number;
  /** Per-task watchdog: cancel a run that exceeds this budget instead of hanging the dataset (e.g. on an approval card nobody will answer in headless mode). */
  taskTimeoutMs?: number;
  /** Sleep this long between task runs (live TPM pacing); default 0. */
  delayMs?: number;
  /** Backoff schedule after transient provider failures; forwarded to TaskRunner/AgentLoop. */
  providerBackoff?: EvaluationPacing['providerBackoff'];
  /**
   * Consecutive-error budget per task (default 3). Raising it together
   * with a real backoff is what lets a 429 window pass: at the default,
   * three failures with core-default 0.5s/1s sleeps exhaust the budget
   * in ~2s, before a 1-2s reset hint plus a ~20k-token turn can clear.
   */
  maxErrors?: number;
  /** Sleep injection for deterministic pacing tests. */
  sleep?: (ms: number) => Promise<void>;
}

/** Validate/normalize pacing options; throws on anything unusable instead of silently unpacing a live run. */
export function normalizePacing(options: Pick<RunEvaluationOptions, 'delayMs' | 'providerBackoff' | 'maxErrors'>): EvaluationPacing & { maxErrors: number } {
  const delayMs = options.delayMs ?? 0;
  if (!Number.isFinite(delayMs) || delayMs < 0) throw new Error(`delayMs must be a non-negative number, got ${options.delayMs}`);
  const maxErrors = options.maxErrors ?? 3;
  if (!Number.isInteger(maxErrors) || maxErrors < 1) throw new Error(`maxErrors must be a positive integer, got ${options.maxErrors}`);
  let providerBackoff: EvaluationPacing['providerBackoff'];
  if (options.providerBackoff) {
    providerBackoff = {};
    for (const key of ['baseMs', 'maxMs', 'retryAfterCapMs'] as const) {
      const value = options.providerBackoff[key];
      if (value === undefined) continue;
      if (!Number.isFinite(value) || value < 0) throw new Error(`providerBackoff.${key} must be a non-negative number, got ${value}`);
      providerBackoff[key] = value;
    }
    if (providerBackoff.baseMs !== undefined && providerBackoff.maxMs !== undefined && providerBackoff.maxMs < providerBackoff.baseMs) {
      throw new Error(`providerBackoff.maxMs (${providerBackoff.maxMs}) must be >= baseMs (${providerBackoff.baseMs})`);
    }
    if (Object.keys(providerBackoff).length === 0) providerBackoff = undefined;
  }
  return { delayMs, providerBackoff, maxErrors };
}

const EVALUATION_ROOT = fileURLToPath(new URL('..', import.meta.url));
const SUITE_FILES: Record<TaskSuite, string> = {
  core: 'tasks/tasks.json',
  hard: 'tasks/tasks-hard.json',
  terminal: 'tasks/tasks-terminal.json',
};

/** Absolute path of a task's held-out validator script (outside any task workspace). */
export function heldOutValidatorPath(task: EvaluationTask): string | null {
  if (!task.heldOutValidator) return null;
  assertSafeRelative(task.heldOutValidator, task.id);
  return join(EVALUATION_ROOT, task.heldOutValidator);
}

export async function loadEvaluationTasks(tasksFile?: string): Promise<EvaluationTask[]> {
  if (tasksFile) {
    const parsed = JSON.parse(await readFile(tasksFile, 'utf8')) as EvaluationTask[];
    validateTaskSuite(parsed, { partial: true });
    return parsed;
  }
  const tasks: EvaluationTask[] = [];
  for (const suite of Object.keys(SUITE_FILES) as TaskSuite[]) {
    const parsed = JSON.parse(await readFile(join(EVALUATION_ROOT, SUITE_FILES[suite]), 'utf8')) as EvaluationTask[];
    for (const task of parsed) tasks.push({ ...task, suite: task.suite ?? suite });
  }
  validateTaskSuite(tasks);
  return tasks;
}

export function validateTaskSuite(tasks: EvaluationTask[], options: { partial?: boolean } = {}): void {
  if (!Array.isArray(tasks) || tasks.length === 0) throw new Error(`evaluation suite must contain tasks, got ${Array.isArray(tasks) ? tasks.length : 'non-array'}`);
  const ids = new Set<string>();
  const coreCounts: Record<string, number> = { bug_fix: 0, feature_addition: 0, refactor: 0 };
  const suiteCounts: Record<TaskSuite, number> = { core: 0, hard: 0, terminal: 0 };
  for (const task of tasks) {
    if (!task.id || ids.has(task.id)) throw new Error(`duplicate or missing task id: ${task.id}`);
    ids.add(task.id);
    const suite = suiteOf(task);
    if (!(suite in suiteCounts)) throw new Error(`task ${task.id} has unknown suite ${suite}`);
    suiteCounts[suite]++;
    if (suite === 'core') {
      if (!(task.category in coreCounts)) throw new Error(`core task ${task.id} has unknown category ${task.category}`);
      coreCounts[task.category]++;
    } else if (suite === 'hard' && task.category !== 'multi_file_bug') {
      throw new Error(`hard task ${task.id} must have category multi_file_bug, got ${task.category}`);
    } else if (suite === 'terminal' && task.category !== 'terminal') {
      throw new Error(`terminal task ${task.id} must have category terminal, got ${task.category}`);
    }
    if (!task.goal || task.doneCriteria.length === 0) throw new Error(`task ${task.id} needs a goal and done criteria`);
    if (task.doneCriteria.length !== task.deterministicScript.length) {
      throw new Error(`task ${task.id} deterministic script length (${task.deterministicScript.length}) must equal done criteria (${task.doneCriteria.length}) so scripted completion cannot spin`);
    }
    for (const path of Object.keys(task.setupFiles)) assertSafeRelative(path, task.id);
    if (suite === 'core') {
      if (task.validationCommands.length === 0) throw new Error(`task ${task.id} needs validation commands`);
    } else {
      // Held-out principle: the validator must exist outside the fixture,
      // must not be copied into setupFiles, and must not be named in the prompt.
      const validatorPath = heldOutValidatorPath(task);
      if (!validatorPath) throw new Error(`task ${task.id} (${suite}) needs a heldOutValidator`);
      if (!existsSync(validatorPath)) throw new Error(`task ${task.id} held-out validator not found: ${task.heldOutValidator}`);
      if (Object.keys(task.setupFiles).some((path) => path.endsWith('.mjs') && path.includes('valid'))) {
        throw new Error(`task ${task.id} fixture must not contain a validator script`);
      }
      if (task.goal.includes(task.heldOutValidator!) || task.doneCriteria.some((criterion) => criterion.includes(task.heldOutValidator!))) {
        throw new Error(`task ${task.id} prompt must not name its held-out validator`);
      }
      if (!task.mutationScript || task.mutationScript.length === 0) throw new Error(`task ${task.id} needs a mutationScript for mutation checking`);
      if (suite === 'hard' && Object.keys(task.setupFiles).filter((path) => path.endsWith('.js')).length < 2) {
        throw new Error(`hard task ${task.id} must span at least 2 source files`);
      }
    }
    for (const setup of task.setupCommands ?? []) {
      if (!setup.command || !Array.isArray(setup.args)) throw new Error(`task ${task.id} has a malformed setupCommand`);
    }
  }
  if (!options.partial) {
    if (suiteCounts.core !== 12) throw new Error(`core suite must contain exactly 12 tasks, got ${suiteCounts.core}`);
    for (const [category, count] of Object.entries(coreCounts)) {
      if (count !== 4) throw new Error(`core suite needs exactly 4 ${category} tasks, got ${count}`);
    }
    if (suiteCounts.hard < 12 || suiteCounts.hard > 20) throw new Error(`hard suite must contain 12-20 tasks, got ${suiteCounts.hard}`);
    if (suiteCounts.terminal < 15 || suiteCounts.terminal > 30) throw new Error(`terminal suite must contain 15-30 tasks, got ${suiteCounts.terminal}`);
  }
}

function assertSafeRelative(path: string, taskId: string): void {
  if (path.startsWith('/') || path.split(/[\\/]+/).includes('..')) throw new Error(`task ${taskId} has unsafe setup path: ${path}`);
}

export function selectTasks(tasks: EvaluationTask[], options: Pick<RunEvaluationOptions, 'suite' | 'taskIds' | 'category' | 'limit'>): EvaluationTask[] {
  let selected = tasks;
  if (options.suite && options.suite !== 'all') selected = selected.filter((task) => suiteOf(task) === options.suite);
  if (options.category) selected = selected.filter((task) => task.category === options.category);
  if (options.taskIds && options.taskIds.length > 0) {
    const wanted = new Set(options.taskIds);
    selected = selected.filter((task) => wanted.has(task.id));
    const found = new Set(selected.map((task) => task.id));
    for (const id of wanted) if (!found.has(id)) throw new Error(`unknown evaluation task id: ${id}`);
  }
  if (options.limit !== undefined) selected = selected.slice(0, options.limit);
  if (selected.length === 0) throw new Error('no evaluation tasks selected');
  return selected;
}

export async function createFixture(task: EvaluationTask, workspace: string): Promise<void> {
  await rm(workspace, { recursive: true, force: true });
  await mkdir(workspace, { recursive: true });
  const root = resolve(workspace);
  for (const [path, content] of Object.entries(task.setupFiles)) {
    assertSafeRelative(path, task.id);
    const absolute = resolve(root, path);
    if (absolute !== root && !absolute.startsWith(root + sep)) throw new Error(`fixture path escapes workspace: ${path}`);
    await mkdir(dirname(absolute), { recursive: true });
    await writeFile(absolute, content, 'utf8');
  }
}

/**
 * Harness-side fixture setup (e.g. `git init` + initial commit for
 * terminal tasks). Runs unsandboxed in the fixture workspace before the
 * agent starts, with fixed git identity/dates so fixtures are
 * reproducible. The agent never sees these commands.
 */
export function runSetupCommands(task: EvaluationTask, workspace: string): void {
  for (const setup of task.setupCommands ?? []) {
    const result = spawnSync(setup.command, setup.args, {
      cwd: workspace,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z',
        GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
      },
    });
    if (result.status !== 0) {
      throw new Error(`task ${task.id} setup command failed: ${setup.command} ${setup.args.join(' ')}: ${result.stderr || result.stdout}`);
    }
  }
}

export async function createFixtureWithSetup(task: EvaluationTask, workspace: string): Promise<void> {
  await createFixture(task, workspace);
  runSetupCommands(task, workspace);
}

/**
 * Apply deterministic/mutation steps directly to a workspace, harness-side.
 * Used by mutation-check to prove validators fail on untouched and
 * wrongly-fixed fixtures and pass on the reference solution, without
 * running the agent loop. `run_command` steps execute the same allowlisted
 * commands the agent would use (node/python3/git/ls/cat/echo); they run
 * unsandboxed here because this is harness code, not agent code — the
 * commands themselves need no network and write only inside the workspace.
 */
export async function applySteps(steps: DeterministicStep[], workspace: string): Promise<void> {
  const root = resolve(workspace);
  for (const step of steps) {
    const args = step.args;
    if (step.tool === 'read_file' || step.tool === 'list_dir' || step.tool === 'grep' || step.tool === 'glob') continue;
    if (step.tool === 'write_file' || step.tool === 'edit_file' || step.tool === 'create_dir') {
      const path = String(args.path ?? '');
      assertSafeRelative(path, 'applySteps');
      const absolute = resolve(root, path);
      if (!absolute.startsWith(root + sep)) throw new Error(`step path escapes workspace: ${path}`);
      if (step.tool === 'create_dir') {
        await mkdir(absolute, { recursive: true });
      } else if (step.tool === 'write_file') {
        await mkdir(dirname(absolute), { recursive: true });
        await writeFile(absolute, String(args.content ?? ''), 'utf8');
      } else {
        const current = await readFile(absolute, 'utf8');
        const oldString = String(args.old_string ?? '');
        if (!current.includes(oldString)) throw new Error(`edit_file anchor not found in ${path}: ${oldString.slice(0, 80)}`);
        await writeFile(absolute, current.replace(oldString, String(args.new_string ?? '')), 'utf8');
      }
      continue;
    }
    if (step.tool === 'run_command') {
      const command = String(args.command ?? '');
      const commandArgs = Array.isArray(args.args) ? args.args.map(String) : [];
      const result = spawnSync(command, commandArgs, { cwd: root, encoding: 'utf8' });
      if (result.status !== 0) {
        throw new Error(`run_command step failed: ${command} ${commandArgs.join(' ')}: ${(result.stderr || result.stdout || '').slice(0, 400)}`);
      }
      continue;
    }
    throw new Error(`applySteps does not support tool: ${step.tool}`);
  }
}

/** Run a task's held-out validator against a workspace. Exit 0 = pass. */
export function runHeldOutValidator(task: EvaluationTask, workspace: string): { passed: boolean; output: string } {
  const validatorPath = heldOutValidatorPath(task);
  if (!validatorPath) throw new Error(`task ${task.id} has no held-out validator`);
  const result = spawnSync(process.execPath, [validatorPath, resolve(workspace)], { cwd: workspace, encoding: 'utf8' });
  return { passed: result.status === 0, output: `${result.stdout ?? ''}${result.stderr ?? ''}`.trim() };
}

class DeterministicProvider implements LLMProvider {
  readonly name = 'deterministic-scripted';
  #index = 0;
  readonly #script: DeterministicStep[];

  constructor(script: DeterministicStep[]) {
    this.#script = script;
  }

  async chat(): Promise<{ message: { role: 'assistant'; content: string; tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }> } }> {
    const step = this.#script[this.#index++];
    if (!step) return { message: { role: 'assistant', content: 'done: deterministic script complete' } };
    return {
      message: {
        role: 'assistant',
        content: '',
        tool_calls: [{ id: `eval-call-${this.#index}`, type: 'function', function: { name: step.tool, arguments: JSON.stringify(step.args) } }],
      },
    };
  }

  async *stream(): AsyncIterable<{ type: 'delta'; content: string }> {
    yield { type: 'delta', content: '' };
  }
}

export function goalForTask(task: EvaluationTask): string {
  return [task.goal, ...task.doneCriteria.map((criterion) => `done: ${criterion}`)].join('\n');
}

function countEvents(events: Event[], type: Event['type']): number {
  return events.filter((event) => event.type === type).length;
}

function toolCounts(events: Event[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const event of events) {
    if (event.type !== 'TOOL_CALL_STARTED') continue;
    const payload = event.payload as { call?: { tool?: string } };
    const tool = payload.call?.tool ?? 'unknown';
    counts[tool] = (counts[tool] ?? 0) + 1;
  }
  return counts;
}

export function systemOf(record: Pick<EvaluationRunRecord, 'system'> & { mode?: string }): EvaluationSystem {
  if (record.system) return record.system;
  // Pre-2.2 single-shot baseline records carry the system in `mode`.
  return record.mode === 'single-shot-baseline' ? 'single-shot' : 'daedalus';
}

/** Map a pre-2.2 taxonomy label onto the Fase 2.2 taxonomy. */
export function normalizeTaxonomy(label: string | undefined, outcome: string): FailureTaxonomy {
  if (outcome === 'success') return 'none';
  switch (label) {
    case 'provider_error': case 'validation_failed': case 'budget_exceeded':
    case 'loop_guard': case 'tool_error': case 'timeout': case 'approval_blocked':
      return label;
    case 'error_budget_exceeded': return 'budget_exceeded';
    case 'no_progress': case 'invalid_action': return 'loop_guard';
    default: return 'other';
  }
}

export function classifyFailure(record: Pick<EvaluationRunRecord, 'outcome' | 'state_status' | 'last_error' | 'validation'> & { events?: Event[] }): FailureTaxonomy {
  if (record.outcome === 'success') return 'none';
  const lastError = (record.last_error ?? '').toLowerCase();
  const events = record.events ?? [];
  if (/watchdog|timed?_?out|timeout/.test(lastError) && !lastError.includes('provider_timeout')) return 'timeout';
  if (lastError.includes('provider_timeout')) return 'timeout';
  const approvalsRequested = events.filter((event) => event.type === 'APPROVAL_REQUESTED').length;
  const approvalsDecided = events.filter((event) => event.type === 'APPROVAL_DECIDED').length;
  if (/approval/.test(lastError) || approvalsRequested > approvalsDecided) return 'approval_blocked';
  // Provider quota/5xx that burns the whole error budget ends as
  // last_error=max_errors; when no model request ever succeeded the root
  // cause is the provider, not the budget (live Fase 2.2, 2027-01-01:
  // deepseek 429 x36 recorded as budget_exceeded).
  const modelFailed = events.some((event) => event.type === 'MODEL_REQUEST_FAILED');
  const modelFinished = events.some((event) => event.type === 'MODEL_REQUEST_FINISHED');
  if (modelFailed && !modelFinished) return 'provider_error';
  if (/max_iterations|max_errors|budget/.test(lastError) || record.outcome === 'budget_exceeded') return 'budget_exceeded';
  if (/no_progress|loop|invalid_action|repeated/.test(lastError)
    || events.some((event) => event.type === 'LOOP_WARNING' && (event.payload as { kind?: string })?.kind === 'hard_pause')) return 'loop_guard';
  if (events.some((event) => event.type === 'MODEL_REQUEST_FAILED')
    || /provider|http 4\d\d|http 5\d\d|\b429\b|\b503\b|rate.?limit|econn|fetch failed|network/.test(lastError)) return 'provider_error';
  const toolFailed = events.some((event) => event.type === 'TOOL_CALL_FINISHED'
    && ['error', 'timeout'].includes(String((event.payload as { result?: { status?: string } })?.result?.status ?? '')));
  if (toolFailed && record.validation.length === 0) return 'tool_error';
  if (lastError.includes('validation') || record.validation.some((check) => check.status !== 'pass')
    || events.some((event) => event.type === 'VALIDATION_FAILED')) return 'validation_failed';
  if (toolFailed) return 'tool_error';
  return 'other';
}

/** Sum provider-reported usage from MODEL_REQUEST_FINISHED events; undefined when none reported. */
export function tokensFromEvents(events: Event[]): EvaluationRunRecord['tokens'] {
  let prompt = 0; let completion = 0; let total = 0; let seen = false;
  for (const event of events) {
    if (event.type !== 'MODEL_REQUEST_FINISHED') continue;
    const usage = (event.payload as { usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number } })?.usage;
    if (!usage) continue;
    seen = true;
    prompt += usage.prompt_tokens ?? 0;
    completion += usage.completion_tokens ?? 0;
    total += usage.total_tokens ?? ((usage.prompt_tokens ?? 0) + (usage.completion_tokens ?? 0));
  }
  return seen ? { prompt_tokens: prompt, completion_tokens: completion, total_tokens: total } : undefined;
}

function settingsForRun(base: Settings, home: string): Settings {
  return { ...base, daedalusHome: home };
}

async function makeRunner(options: {
  mode: EvaluationMode;
  task: EvaluationTask;
  workspace: string;
  home: string;
  config: EvaluationConfig;
  providerId?: string;
  model?: string;
  models?: string[];
  modelStrategy?: ModelStrategy;
}): Promise<{ runner: TaskRunner; providerInfo: { name: string; id?: string; model?: string; models?: string[]; modelStrategy?: ModelStrategy } }> {
  const baseSettings = loadSettings();
  const settings = settingsForRun(baseSettings, options.home);
  const commandValidator = new CommandValidator();
  const heldOutPath = heldOutValidatorPath(options.task);
  const validationCommands: ValidationCommand[] = [...options.task.validationCommands];
  if (heldOutPath) {
    validationCommands.push({
      name: 'held-out',
      // Bare 'node': run_command's allowlist rejects absolute binary paths.
      cmd: 'node',
      args: [heldOutPath, resolve(options.workspace)],
      // Redact the validator location from evidence the agent may see on a
      // recovery turn: name the check, never the path or assertion detail.
      parser: (output, exitCode) => ({
        name: 'held-out',
        cmd: 'node <held-out-validator> <workspace>',
        status: exitCode === 0 ? 'pass' : 'fail',
        exit_code: exitCode,
        summary: exitCode === 0 ? 'passed' : 'failed',
        diagnostics: exitCode === 0 ? [] : [{ message: 'held-out validation failed' }],
      }),
    });
  }
  const validator: Validator = {
    async validate(validateOptions) {
      return commandValidator.validate({ ...validateOptions, commands: validationCommands });
    },
  };

  if (options.mode === 'deterministic') {
    const provider = new DeterministicProvider(options.task.deterministicScript);
    return {
      runner: new TaskRunner({
        settings,
        workspaceRoot: options.workspace,
        provider,
        store: new TaskStore(options.home),
        validator,
        approvalPolicy: 'auto',
        maxIterations: options.config.maxIterations,
        ...(options.config.pacing?.providerBackoff ? { providerBackoff: options.config.pacing.providerBackoff } : {}),
      }),
      providerInfo: { name: provider.name, model: 'scripted' },
    };
  }

  const registryStore = new ProviderRegistryStore(baseSettings.daedalusHome);
  await registryStore.load(seedProviderFromSettings(baseSettings));
  const providerId = options.providerId ?? options.config.providerId;
  const selected = providerId ? registryStore.registry.get(providerId) : registryStore.registry.listInternal().find((provider) => provider.enabled);
  const models = options.models ?? options.config.models ?? (baseSettings.llm.models.length > 1 ? baseSettings.llm.models : undefined);
  const modelStrategy = options.modelStrategy ?? options.config.modelStrategy ?? baseSettings.llm.modelStrategy;
  const model = options.model ?? options.config.model ?? (models && models.length > 0 ? models[0] : undefined) ?? selected?.defaultModel ?? selected?.models[0] ?? baseSettings.llm.model;
  return {
    runner: new TaskRunner({
      settings,
      workspaceRoot: options.workspace,
      providerRegistry: registryStore.registry,
      providerId,
      model,
      models,
      modelStrategy,
      store: new TaskStore(options.home),
      validator,
      approvalPolicy: 'auto',
      maxIterations: options.config.maxIterations,
      ...(options.config.pacing?.providerBackoff ? { providerBackoff: options.config.pacing.providerBackoff } : {}),
    }),
    providerInfo: { name: selected ? `provider-registry:${selected.id}` : 'settings-openai-compatible', id: providerId ?? selected?.id, model, models, modelStrategy: models && models.length > 1 ? modelStrategy : undefined },
  };
}

export async function runEvaluation(options: RunEvaluationOptions): Promise<{ manifest: unknown; records: EvaluationRunRecord[]; outputRoot: string }> {
  const tasks = selectTasks(await loadEvaluationTasks(options.tasksFile), options);
  const outputRoot = resolve(options.outputRoot);
  const runsDir = join(outputRoot, 'runs');
  const workspacesDir = join(outputRoot, 'workspaces');
  const home = join(outputRoot, 'daedalus-home');
  await mkdir(runsDir, { recursive: true });
  await mkdir(workspacesDir, { recursive: true });
  await mkdir(home, { recursive: true });

  const repetitions = options.repetitions ?? 1;
  if (!Number.isInteger(repetitions) || repetitions < 1) throw new Error(`repetitions must be a positive integer, got ${options.repetitions}`);
  const pacing = normalizePacing(options);
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolveSleep) => setTimeout(resolveSleep, ms)));
  const config: EvaluationConfig = {
    mode: options.mode,
    system: 'daedalus',
    repetitions,
    providerName: options.mode === 'deterministic' ? 'deterministic-scripted' : 'configured-live-provider',
    providerId: options.providerId,
    model: options.model,
    models: options.models,
    modelStrategy: options.modelStrategy,
    seed: options.seed ?? 42,
    temperature: 0,
    maxIterations: 20,
    maxErrors: pacing.maxErrors,
    pacing: { delayMs: pacing.delayMs, providerBackoff: pacing.providerBackoff },
  };

  const manifest = {
    schema_version: 1,
    kind: 'daedalus-evaluation-dataset',
    mode: options.mode,
    label: options.mode === 'deterministic' ? 'Deterministic harness validation (scripted provider; not a live model evaluation)' : 'Live provider evaluation',
    generated_at: new Date().toISOString(),
    node: process.version,
    config,
    selected_tasks: tasks.map((task) => task.id),
    suites: [...new Set(tasks.map((task) => suiteOf(task)))],
    caveat: options.mode === 'deterministic'
      ? 'These runs validate the evaluation harness and Daedalus loop with a scripted provider. They must not be reported as live LLM performance.'
      : 'These runs use the configured live provider. Provider nondeterminism may still apply.',
  };
  await writeFile(join(outputRoot, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');

  const records: EvaluationRunRecord[] = [];
  let firstRun = true;
  for (const task of tasks) {
   for (let repetition = 1; repetition <= repetitions; repetition++) {
    // Inter-task pacing: let a per-minute token window drain between
    // runs. Never before the first run; repetitions pace like tasks.
    if (!firstRun && pacing.delayMs > 0) await sleep(pacing.delayMs);
    firstRun = false;
    // Repetition 1 of 1 keeps the pre-2.2 paths; repeated cells get -r<N>.
    const suffix = repetitions > 1 ? `-r${repetition}` : '';
    const workspace = join(workspacesDir, `${task.id}${suffix}`);
    await createFixtureWithSetup(task, workspace);
    const runId = `eval-${options.mode}-${task.id}${suffix}`;
    const startedAt = new Date();
    const start = performance.now();
    let record: EvaluationRunRecord;

    try {
      const taskConfig: EvaluationConfig = { ...config, maxIterations: suiteOf(task) === 'core' ? config.maxIterations : 40 };
      const { runner, providerInfo } = await makeRunner({ mode: options.mode, task, workspace, home, config: taskConfig, providerId: options.providerId, model: options.model, models: options.models, modelStrategy: options.modelStrategy });
      const taskTimeoutMs = options.taskTimeoutMs ?? (options.mode === 'deterministic' ? 120_000 : 900_000);
      const watchdog = setTimeout(() => runner.cancel(runId, 'watchdog'), taskTimeoutMs);
      // Deliberately ref'd: an approval wait holds no event-loop handles, so an unref'd timer would let the process exit silently before firing.
      let result;
      try {
        result = await runner.run({
        goal: goalForTask(task),
        taskId: runId,
        mode: 'auto',
        autoApprove: true,
        providerId: providerInfo.id,
        model: providerInfo.model,
        models: providerInfo.models,
        modelStrategy: providerInfo.modelStrategy,
        maxIterations: taskConfig.maxIterations,
        maxErrors: config.maxErrors,
        });
      } finally {
        clearTimeout(watchdog);
      }
      const wall = Math.round(performance.now() - start);
      const validation: ValidationEvidence[] = (result.validation?.checks ?? []).map((check) => ({
        name: check.name,
        cmd: check.cmd,
        status: check.status,
        exit_code: check.exit_code,
        summary: check.summary,
      }));
      const eventsFile = join(runsDir, `${task.id}${suffix}.events.jsonl`);
      await writeFile(eventsFile, result.events.map((event) => JSON.stringify(event)).join('\n') + (result.events.length ? '\n' : ''), 'utf8');
      const partial: Omit<EvaluationRunRecord, 'failure_taxonomy'> & { eventsForTaxonomy?: Event[] } = {
        run_id: runId,
        task_id: task.id,
        title: task.title,
        suite: suiteOf(task),
        category: task.category,
        mode: options.mode,
        system: 'daedalus',
        repetition,
        tokens: tokensFromEvents(result.events),
        cost: result.report.cost,
        outcome: result.outcome,
        state_status: result.state.status,
        last_error: result.state.last_error,
        turns: result.state.turns ?? countEvents(result.events, 'MODEL_REQUEST_STARTED'),
        iterations: countEvents(result.events, 'MODEL_REQUEST_STARTED'),
        tool_calls: countEvents(result.events, 'TOOL_CALL_STARTED'),
        tool_calls_by_name: toolCounts(result.events),
        wall_clock_ms: wall,
        retries: countEvents(result.events, 'RECOVERY_STARTED'),
        recovery_events: countEvents(result.events, 'RECOVERY_STARTED') + countEvents(result.events, 'REPLAN_CREATED'),
        replans: countEvents(result.events, 'REPLAN_CREATED'),
        approvals: countEvents(result.events, 'APPROVAL_REQUESTED'),
        events: result.events.length,
        files_changed: countEvents(result.events, 'FILE_CHANGED'),
        commands: countEvents(result.events, 'COMMAND_FINISHED'),
        validation,
        checks_passed: validation.filter((check) => check.status === 'pass').length,
        checks_failed: validation.filter((check) => check.status !== 'pass').length,
        final_diff: result.report.diff,
        provider: providerInfo,
        config: taskConfig,
        workspace,
        event_log: relative(outputRoot, eventsFile),
        started_at: startedAt.toISOString(),
        finished_at: new Date().toISOString(),
        eventsForTaxonomy: result.events,
      };
      record = { ...partial, failure_taxonomy: classifyFailure({ outcome: partial.outcome, state_status: partial.state_status, last_error: partial.last_error, validation, events: result.events }) };
      delete (record as unknown as Record<string, unknown>).eventsForTaxonomy;
    } catch (error) {
      const wall = Math.round(performance.now() - start);
      const eventsFile = join(runsDir, `${task.id}${suffix}.events.jsonl`);
      await writeFile(eventsFile, '', 'utf8');
      record = {
        run_id: runId,
        task_id: task.id,
        title: task.title,
        suite: suiteOf(task),
        category: task.category,
        mode: options.mode,
        system: 'daedalus',
        repetition,
        outcome: 'failed',
        state_status: 'runner_error',
        last_error: error instanceof Error ? error.message : String(error),
        failure_taxonomy: classifyFailure({ outcome: 'failed', state_status: 'runner_error', last_error: error instanceof Error ? error.message : String(error), validation: [] }),
        turns: 0,
        iterations: 0,
        tool_calls: 0,
        tool_calls_by_name: {},
        wall_clock_ms: wall,
        retries: 0,
        recovery_events: 0,
        replans: 0,
        approvals: 0,
        events: 0,
        files_changed: 0,
        commands: 0,
        validation: [],
        checks_passed: 0,
        checks_failed: 0,
        final_diff: '',
        provider: { name: config.providerName, id: options.providerId, model: options.model },
        config,
        workspace,
        event_log: relative(outputRoot, eventsFile),
        started_at: startedAt.toISOString(),
        finished_at: new Date().toISOString(),
      };
    }

    records.push(record);
    await writeFile(join(runsDir, `${task.id}${suffix}.json`), JSON.stringify(record, null, 2) + '\n', 'utf8');
   }
  }

  await writeDataset(outputRoot, manifest, records);
  return { manifest, records, outputRoot };
}

export async function writeDataset(outputRoot: string, manifest: unknown, records: EvaluationRunRecord[]): Promise<void> {
  await mkdir(outputRoot, { recursive: true });
  await writeFile(join(outputRoot, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  await writeFile(join(outputRoot, 'results.json'), JSON.stringify(records, null, 2) + '\n', 'utf8');
  await writeFile(join(outputRoot, 'results.csv'), toCsv(records), 'utf8');
  const aggregate = aggregateEvaluation(records);
  await writeFile(join(outputRoot, 'aggregate.json'), JSON.stringify(aggregate, null, 2) + '\n', 'utf8');
  await writeFile(join(outputRoot, 'report.md'), renderReport(aggregate, records), 'utf8');
}

/**
 * Normalize a record from any protocol participant (including pre-2.2
 * single-shot baseline output) into the shared record shape, so
 * aggregate.ts can combine daedalus / single-shot / minimal-loop
 * datasets. Unknown extra fields are preserved.
 */
export function normalizeRecord(raw: Record<string, unknown>): EvaluationRunRecord {
  const record = raw as unknown as EvaluationRunRecord & { model?: string; usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number }; error?: string };
  const system = systemOf(record);
  const usage = record.usage;
  return {
    ...record,
    run_id: record.run_id ?? `eval-${system}-${record.task_id}-r${record.repetition ?? 1}`,
    title: record.title ?? record.task_id,
    suite: record.suite ?? 'core',
    mode: (record.mode as string) === 'single-shot-baseline' ? 'live' : record.mode,
    system,
    repetition: record.repetition ?? 1,
    tokens: record.tokens ?? (usage && (usage.total_tokens || usage.prompt_tokens || usage.completion_tokens)
      ? { prompt_tokens: usage.prompt_tokens ?? 0, completion_tokens: usage.completion_tokens ?? 0, total_tokens: usage.total_tokens ?? ((usage.prompt_tokens ?? 0) + (usage.completion_tokens ?? 0)) }
      : undefined),
    state_status: record.state_status ?? (record.outcome === 'success' ? 'done' : 'failed'),
    last_error: record.last_error ?? record.error,
    failure_taxonomy: normalizeTaxonomy(record.failure_taxonomy, record.outcome),
    turns: record.turns ?? (system === 'single-shot' ? 1 : 0),
    iterations: record.iterations ?? record.turns ?? (system === 'single-shot' ? 1 : 0),
    tool_calls: record.tool_calls ?? 0,
    tool_calls_by_name: record.tool_calls_by_name ?? {},
    retries: record.retries ?? 0,
    recovery_events: record.recovery_events ?? 0,
    replans: record.replans ?? 0,
    approvals: record.approvals ?? 0,
    events: record.events ?? 0,
    files_changed: record.files_changed ?? 0,
    commands: record.commands ?? 0,
    validation: record.validation ?? [],
    checks_passed: record.checks_passed ?? 0,
    checks_failed: record.checks_failed ?? 0,
    final_diff: record.final_diff ?? '',
    provider: record.provider ?? { name: system, model: record.model },
    workspace: record.workspace ?? '',
    event_log: record.event_log ?? '',
    started_at: record.started_at ?? '',
    finished_at: record.finished_at ?? '',
  };
}

export async function readRecords(input: string): Promise<EvaluationRunRecord[]> {
  const resolved = resolve(input);
  const candidates = [resolved, join(resolved, 'results.json')];
  let lastError: unknown;
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(await readFile(candidate, 'utf8')) as unknown;
      if (Array.isArray(parsed)) return parsed.map((entry) => normalizeRecord(entry as Record<string, unknown>));
      if (parsed && typeof parsed === 'object' && Array.isArray((parsed as { records?: unknown }).records)) return (parsed as { records: Array<Record<string, unknown>> }).records.map(normalizeRecord);
      if (parsed && typeof parsed === 'object' && 'task_id' in parsed) return [normalizeRecord(parsed as Record<string, unknown>)];
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error(`cannot read evaluation records from ${input}`);
}

function csvEscape(value: unknown): string {
  const text = value === undefined || value === null ? '' : typeof value === 'string' ? value : JSON.stringify(value);
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function toCsv(records: EvaluationRunRecord[]): string {
  const headers = ['run_id', 'task_id', 'category', 'mode', 'outcome', 'state_status', 'failure_taxonomy', 'turns', 'iterations', 'tool_calls', 'wall_clock_ms', 'retries', 'recovery_events', 'replans', 'approvals', 'events', 'files_changed', 'commands', 'checks_passed', 'checks_failed', 'provider_name', 'provider_id', 'model', 'validation_summary', 'event_log', 'suite', 'system', 'repetition', 'total_tokens'];
  const lines = [headers.join(',')];
  for (const record of records) {
    const row: Record<string, unknown> = {
      ...record,
      provider_name: record.provider.name,
      provider_id: record.provider.id,
      model: record.provider.model,
      validation_summary: record.validation.map((check) => `${check.name}:${check.status}`).join(';'),
      system: systemOf(record),
      repetition: record.repetition ?? 1,
      total_tokens: record.tokens?.total_tokens,
    };
    lines.push(headers.map((header) => csvEscape(row[header])).join(','));
  }
  return lines.join('\n') + '\n';
}

export interface ModeSummary {
  mode: EvaluationMode | 'all';
  status: 'recorded' | 'not_run';
  total: number;
  success: number;
  partial: number;
  failed: number;
  stopped: number;
  success_rate: number;
  avg_turns: number;
  avg_tool_calls: number;
  avg_wall_clock_ms: number;
  total_recovery_events: number;
}

export interface MetricStats { n: number; mean: number; sd: number; min: number; max: number }

/** Mean, sample sd (n-1; 0 when n<2), min, max. Empty input -> zeros with n=0. */
export function metricStats(values: number[]): MetricStats {
  const round = (value: number) => Math.round(value * 100) / 100;
  if (values.length === 0) return { n: 0, mean: 0, sd: 0, min: 0, max: 0 };
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const variance = values.length < 2 ? 0 : values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (values.length - 1);
  return { n: values.length, mean: round(mean), sd: round(Math.sqrt(variance)), min: round(Math.min(...values)), max: round(Math.max(...values)) };
}

export interface GroupSummary {
  system: EvaluationSystem;
  mode: EvaluationMode;
  model: string;
  suite: TaskSuite;
  runs: number;
  tasks: number;
  repetitions: number;
  success: number;
  /** Per-repetition success rate (%) stats: mean±sd across repetitions. */
  success_rate: MetricStats;
  turns: MetricStats;
  wall_clock_ms: MetricStats;
  /** Only over runs that reported usage; n says how many did. */
  total_tokens: MetricStats;
  /** Estimated cost stats over runs with a priced model; n=0 = BELUM ADA. */
  cost_amount: MetricStats;
  cost_currency?: string;
  failure_taxonomy: Record<string, number>;
}

export function summarizeGroups(records: EvaluationRunRecord[]): GroupSummary[] {
  const groups = new Map<string, EvaluationRunRecord[]>();
  for (const record of records) {
    const key = [systemOf(record), record.mode, record.provider?.model ?? 'unknown', record.suite ?? 'core'].join('|');
    groups.set(key, [...(groups.get(key) ?? []), record]);
  }
  return [...groups.values()].map((selected) => {
    const byRepetition = new Map<number, EvaluationRunRecord[]>();
    for (const record of selected) {
      const repetition = record.repetition ?? 1;
      byRepetition.set(repetition, [...(byRepetition.get(repetition) ?? []), record]);
    }
    const taxonomy: Record<string, number> = {};
    for (const record of selected) {
      if (record.outcome === 'success') continue;
      const label = normalizeTaxonomy(record.failure_taxonomy, record.outcome);
      taxonomy[label] = (taxonomy[label] ?? 0) + 1;
    }
    return {
      system: systemOf(selected[0]!),
      mode: selected[0]!.mode,
      model: selected[0]!.provider?.model ?? 'unknown',
      suite: selected[0]!.suite ?? 'core',
      runs: selected.length,
      tasks: new Set(selected.map((record) => record.task_id)).size,
      repetitions: byRepetition.size,
      success: selected.filter((record) => record.outcome === 'success').length,
      success_rate: metricStats([...byRepetition.values()].map((cell) => (cell.filter((record) => record.outcome === 'success').length / cell.length) * 100)),
      turns: metricStats(selected.map((record) => record.turns)),
      wall_clock_ms: metricStats(selected.map((record) => record.wall_clock_ms)),
      total_tokens: metricStats(selected.filter((record) => record.tokens).map((record) => record.tokens!.total_tokens)),
      cost_amount: metricStats(selected.filter((record) => record.cost?.status === 'estimated').map((record) => (record.cost as { amount: number }).amount)),
      cost_currency: selected.find((record) => record.cost?.status === 'estimated')?.cost?.status === 'estimated'
        ? (selected.find((record) => record.cost?.status === 'estimated')!.cost as { currency: string }).currency
        : undefined,
      failure_taxonomy: taxonomy,
    };
  }).sort((a, b) => `${a.system}|${a.model}|${a.suite}`.localeCompare(`${b.system}|${b.model}|${b.suite}`));
}

export interface EvaluationAggregate {
  generated_at: string;
  total_runs: number;
  by_mode: ModeSummary[];
  comparison: ModeSummary[];
  by_category: Array<{ category: TaskCategory; total: number; success: number; success_rate: number; avg_tool_calls: number; avg_wall_clock_ms: number }>;
  by_suite: Array<{ suite: TaskSuite; total: number; success: number; success_rate: number }>;
  failure_taxonomy: Record<string, number>;
  /** Fase 2.2 protocol cells: system × model × suite, mean±sd across repetitions. */
  by_group: GroupSummary[];
  caveats: string[];
}

function summarizeMode(records: EvaluationRunRecord[], mode: EvaluationMode | 'all'): ModeSummary {
  const selected = mode === 'all' ? records : records.filter((record) => record.mode === mode);
  const total = selected.length;
  const success = selected.filter((record) => record.outcome === 'success').length;
  const avg = (values: number[]) => total === 0 ? 0 : Math.round((values.reduce((a, b) => a + b, 0) / total) * 100) / 100;
  return {
    mode,
    status: total === 0 ? 'not_run' : 'recorded',
    total,
    success,
    partial: selected.filter((record) => record.outcome === 'partial').length,
    failed: selected.filter((record) => record.outcome === 'failed').length,
    stopped: selected.filter((record) => record.outcome === 'stopped').length,
    success_rate: total === 0 ? 0 : Math.round((success / total) * 10000) / 100,
    avg_turns: avg(selected.map((record) => record.turns)),
    avg_tool_calls: avg(selected.map((record) => record.tool_calls)),
    avg_wall_clock_ms: avg(selected.map((record) => record.wall_clock_ms)),
    total_recovery_events: selected.reduce((sum, record) => sum + record.recovery_events, 0),
  };
}

export function aggregateEvaluation(records: EvaluationRunRecord[]): EvaluationAggregate {
  const categories: TaskCategory[] = ['bug_fix', 'feature_addition', 'refactor', 'multi_file_bug', 'terminal']
    .filter((category) => ['bug_fix', 'feature_addition', 'refactor'].includes(category) || records.some((record) => record.category === category)) as TaskCategory[];
  const byCategory = categories.map((category) => {
    const selected = records.filter((record) => record.category === category);
    const success = selected.filter((record) => record.outcome === 'success').length;
    return {
      category,
      total: selected.length,
      success,
      success_rate: selected.length === 0 ? 0 : Math.round((success / selected.length) * 10000) / 100,
      avg_tool_calls: selected.length === 0 ? 0 : Math.round((selected.reduce((sum, record) => sum + record.tool_calls, 0) / selected.length) * 100) / 100,
      avg_wall_clock_ms: selected.length === 0 ? 0 : Math.round(selected.reduce((sum, record) => sum + record.wall_clock_ms, 0) / selected.length),
    };
  });
  const failureTaxonomy: Record<string, number> = {};
  for (const record of records) {
    if (record.outcome === 'success') continue;
    const label = normalizeTaxonomy(record.failure_taxonomy, record.outcome);
    failureTaxonomy[label] = (failureTaxonomy[label] ?? 0) + 1;
  }
  const hasLive = records.some((record) => record.mode === 'live');
  const caveats = [
    'Deterministic runs use a scripted provider and validate the harness/loop; they are not live LLM performance.',
    hasLive ? 'Live runs are included in this aggregate.' : 'No live-provider runs are included; live evaluation remains pending and must not be inferred from deterministic results.',
    'Fixture tasks are small synthetic repositories; results do not generalize directly to large real-world projects.',
  ];
  return {
    generated_at: new Date().toISOString(),
    total_runs: records.length,
    by_mode: [summarizeMode(records, 'all'), summarizeMode(records, 'deterministic'), summarizeMode(records, 'live')],
    comparison: [summarizeMode(records, 'deterministic'), summarizeMode(records, 'live')],
    by_category: byCategory,
    by_suite: (['core', 'hard', 'terminal'] as TaskSuite[])
      .filter((suite) => records.some((record) => (record.suite ?? 'core') === suite))
      .map((suite) => {
        const selected = records.filter((record) => (record.suite ?? 'core') === suite);
        const success = selected.filter((record) => record.outcome === 'success').length;
        return { suite, total: selected.length, success, success_rate: selected.length === 0 ? 0 : Math.round((success / selected.length) * 10000) / 100 };
      }),
    failure_taxonomy: failureTaxonomy,
    by_group: summarizeGroups(records),
    caveats,
  };
}

function modeRow(summary: ModeSummary): string {
  if (summary.status === 'not_run') return `| ${summary.mode} | not run | 0 | - | - | - | - | - |`;
  return `| ${summary.mode} | recorded | ${summary.total} | ${summary.success} | ${summary.partial} | ${summary.failed} | ${summary.stopped} | ${summary.success_rate}% |`;
}

export function renderReport(aggregate: EvaluationAggregate, records: EvaluationRunRecord[]): string {
  const failureRows = Object.entries(aggregate.failure_taxonomy).sort(([a], [b]) => a.localeCompare(b));
  const runRows = records.map((record) => `| ${record.task_id} | ${record.category} | ${record.mode} | ${record.outcome} | ${record.turns} | ${record.tool_calls} | ${record.wall_clock_ms} | ${record.checks_passed}/${record.checks_passed + record.checks_failed} | ${normalizeTaxonomy(record.failure_taxonomy, record.outcome)} |`);
  const stat = (stats: MetricStats) => stats.n === 0 ? '-' : `${stats.mean}±${stats.sd} [${stats.min}..${stats.max}]`;
  const groupRows = aggregate.by_group.map((group) => `| ${group.system} | ${group.mode} | ${group.model} | ${group.suite} | ${group.tasks}×${group.repetitions} | ${group.success}/${group.runs} | ${stat(group.success_rate)} | ${stat(group.turns)} | ${stat(group.wall_clock_ms)} | ${group.total_tokens.n === 0 ? 'not reported' : `${stat(group.total_tokens)} (n=${group.total_tokens.n})`} | ${group.cost_amount.n === 0 ? 'BELUM ADA' : `${stat(group.cost_amount)} ${group.cost_currency ?? ''} (n=${group.cost_amount.n})`} | ${Object.entries(group.failure_taxonomy).map(([name, count]) => `${name}:${count}`).join(', ') || '-'} |`);
  return `# Daedalus Phase 10 Evaluation Report

Generated: ${aggregate.generated_at}

> Deterministic results use a scripted provider to validate the evaluation harness. They are **not** live LLM results. Live rows are included only when a dataset with \`mode: "live"\` records is aggregated.

## Summary

| Mode | Status | Runs | Success | Partial | Failed | Stopped | Success rate |
|---|---|---:|---:|---:|---:|---:|---:|
${aggregate.by_mode.map(modeRow).join('\n')}

## Deterministic vs live comparison

| Mode | Status | Runs | Success | Partial | Failed | Stopped | Success rate |
|---|---|---:|---:|---:|---:|---:|---:|
${aggregate.comparison.map(modeRow).join('\n')}

## By category

| Category | Runs | Success | Success rate | Avg tool calls | Avg wall-clock ms |
|---|---:|---:|---:|---:|---:|
${aggregate.by_category.map((row) => `| ${row.category} | ${row.total} | ${row.success} | ${row.success_rate}% | ${row.avg_tool_calls} | ${row.avg_wall_clock_ms} |`).join('\n')}

${aggregate.by_suite.length > 0 ? `## By suite

| Suite | Runs | Success | Success rate |
|---|---:|---:|---:|
${aggregate.by_suite.map((row) => `| ${row.suite} | ${row.total} | ${row.success} | ${row.success_rate}% |`).join('\n')}
` : ''}
## Measurement protocol (system × model × suite)

Success rate is mean±sd across repetitions (per-repetition rate, %); turns,
wall-clock and tokens are mean±sd [min..max] across runs. Tokens cover only
runs whose provider reported usage.

| System | Mode | Model | Suite | Tasks×reps | Success | Success rate % | Turns | Wall-clock ms | Total tokens | Cost (estimasi harga pengguna) | Failures |
|---|---|---|---|---:|---:|---|---|---|---|---|---|
${groupRows.join('\n')}

## Failure taxonomy

${failureRows.length === 0 ? 'No non-success runs were recorded in this aggregate.' : ['| Failure type | Count |', '|---|---:|', ...failureRows.map(([name, count]) => `| ${name} | ${count} |`)].join('\n')}

## Runs

| Task | Category | Mode | Outcome | Turns | Tool calls | Wall-clock ms | Validation passed/total | Failure taxonomy |
|---|---|---|---|---:|---:|---:|---:|---|
${runRows.join('\n')}

## Threats to validity

- Small synthetic fixture repositories limit external validity; they are designed to exercise specific bug-fix, feature, and refactor behaviours rather than represent full production codebases.
- Deterministic scripted-provider runs measure harness reliability, event recording, validation gating, and fixture reproducibility. They do not measure model reasoning quality, prompt quality, token cost, or live-provider latency.
- If live runs are absent, live model performance remains pending; no success rate for a real model should be inferred from this report.
- Wall-clock timings depend on the local machine, Node.js version, filesystem, and provider/network conditions for live runs.
- Validation is limited to the commands declared by each fixture (syntax plus a behaviour script). Passing fixtures does not prove absence of regressions outside those assertions.
- Provider/model configuration, temperature support, and provider-side nondeterminism must be recorded with any future live dataset; the current core forwards timeout configuration but not a universal temperature control through TaskRunner.

## Caveats

${aggregate.caveats.map((caveat) => `- ${caveat}`).join('\n')}
`;
}
