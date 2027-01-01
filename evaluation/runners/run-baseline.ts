/**
 * Fase 2.2 baselines — deliberately minimal, honest comparison systems.
 *
 * single-shot:  one model call, goal + fixture files in, JSON file map out.
 *               No tools, no loop, no recovery. (TS twin of
 *               run-baseline-singleshot.py; both emit protocol records.)
 * minimal-loop: plain ReAct loop over the SAME core ToolRegistry and the
 *               SAME provider/model as a Daedalus run, but none of
 *               Daedalus itself: no planning, memory, loop guards,
 *               approval layer, recovery/replan, or validation feedback.
 *               The model stops when it answers without tool calls (or
 *               the turn budget runs out); validators run once, after.
 *
 * Both write the shared protocol dataset (manifest/results/aggregate/
 * report) so aggregate.ts can combine them with Daedalus datasets.
 * Deterministic mode uses the scripted provider and is harness
 * validation only, never live performance.
 */
import { spawnSync } from 'node:child_process';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  ProviderRegistryStore,
  createDefaultRegistry,
  isTransientLLMError,
  createProviderForConfig,
  loadSettings,
  seedProviderFromSettings,
  type LLMProvider,
  type Message,
} from '../../core/src/index.ts';
import {
  applySteps,
  classifyFailure,
  createFixtureWithSetup,
  goalForTask,
  heldOutValidatorPath,
  loadEvaluationTasks,
  normalizePacing,
  selectTasks,
  suiteOf,
  writeDataset,
  type EvaluationMode,
  type EvaluationPacing,
  type EvaluationRunRecord,
  type EvaluationSystem,
  type EvaluationTask,
  type SuiteSelection,
  type TaskCategory,
  type ValidationEvidence,
} from './evaluation-core.ts';

export type BaselineSystem = Extract<EvaluationSystem, 'single-shot' | 'minimal-loop'>;

export interface RunBaselineOptions {
  system: BaselineSystem;
  mode: EvaluationMode;
  outputRoot: string;
  suite?: SuiteSelection;
  taskIds?: string[];
  category?: TaskCategory;
  limit?: number;
  repetitions?: number;
  providerId?: string;
  model?: string;
  maxTurns?: number;
  tasksFile?: string;
  /** Sleep between task runs (live TPM pacing); default 0. Same flag as run-evaluation. */
  delayMs?: number;
  /**
   * Backoff after transient provider failures (429/5xx). When set, a failed
   * provider call is retried after baseMs doubling to maxMs (Retry-After
   * honoured up to retryAfterCapMs), up to maxErrors attempts. Unset keeps
   * the historical baseline behaviour: first provider failure ends the run.
   */
  providerBackoff?: EvaluationPacing['providerBackoff'];
  /** Provider-failure retry budget when providerBackoff is set (default 3). */
  maxErrors?: number;
  /** Sleep injection for deterministic pacing tests. */
  sleep?: (ms: number) => Promise<void>;
}

class ScriptedBaselineProvider implements LLMProvider {
  readonly name = 'deterministic-scripted';
  #index = 0;
  readonly #task: EvaluationTask;
  readonly #system: BaselineSystem;
  #singleShotFiles: Record<string, string> | null = null;

  constructor(task: EvaluationTask, system: BaselineSystem) {
    this.#task = task;
    this.#system = system;
  }

  async chat(): Promise<{ message: Message }> {
    if (this.#system === 'single-shot') {
      if (!this.#singleShotFiles) {
        // Harness-side: apply the reference script to a scratch fixture and
        // answer with the changed files, like a perfect one-shot model.
        const scratch = join(process.cwd(), `.baseline-scratch-${this.#task.id}`);
        await createFixtureWithSetup(this.#task, scratch);
        try {
          await applySteps(this.#task.deterministicScript, scratch);
          const files: Record<string, string> = {};
          const walk = async (dir: string): Promise<void> => {
            for (const entry of await readdir(dir, { withFileTypes: true })) {
              if (entry.name === '.git') continue;
              const path = join(dir, entry.name);
              if (entry.isDirectory()) await walk(path);
              else {
                const rel = relative(scratch, path);
                const content = await readFile(path, 'utf8');
                if (this.#task.setupFiles[rel] !== content) files[rel] = content;
              }
            }
          };
          await walk(scratch);
          this.#singleShotFiles = files;
        } finally {
          await rm(scratch, { recursive: true, force: true });
        }
      }
      return { message: { role: 'assistant', content: JSON.stringify(this.#singleShotFiles) } };
    }
    const step = this.#task.deterministicScript[this.#index++];
    if (!step) return { message: { role: 'assistant', content: 'done: deterministic script complete' } };
    return {
      message: {
        role: 'assistant',
        content: '',
        tool_calls: [{ id: `baseline-call-${this.#index}`, type: 'function', function: { name: step.tool, arguments: JSON.stringify(step.args) } }],
      },
    };
  }

  async *stream(): AsyncIterable<{ type: 'delta'; content: string }> {
    yield { type: 'delta', content: '' };
  }
}

async function liveProvider(options: RunBaselineOptions): Promise<{ provider: LLMProvider; providerInfo: EvaluationRunRecord['provider'] }> {
  const settings = loadSettings();
  const registryStore = new ProviderRegistryStore(settings.daedalusHome);
  await registryStore.load(seedProviderFromSettings(settings));
  const selected = options.providerId
    ? registryStore.registry.get(options.providerId)
    : registryStore.registry.listInternal().find((provider) => provider.enabled);
  const model = options.model ?? selected?.defaultModel ?? selected?.models[0] ?? settings.llm.model;
  if (!model) throw new Error('live baseline needs --model (no provider default model configured)');
  return {
    provider: createProviderForConfig(selected, model),
    providerInfo: { name: selected ? `provider-registry:${selected.id}` : 'settings-openai-compatible', id: options.providerId ?? selected?.id, model },
  };
}

function validateWorkspace(task: EvaluationTask, workspace: string): ValidationEvidence[] {
  const evidence: ValidationEvidence[] = [];
  for (const command of task.validationCommands) {
    const result = spawnSync(command.cmd, command.args ?? [], { cwd: workspace, encoding: 'utf8', timeout: 30_000 });
    evidence.push({
      name: command.name,
      cmd: [command.cmd, ...(command.args ?? [])].join(' '),
      status: result.status === 0 ? 'pass' : 'fail',
      exit_code: result.status,
      summary: (`${result.stdout ?? ''}${result.stderr ?? ''}`.trim().slice(-300)) || 'passed',
    });
  }
  const heldOut = heldOutValidatorPath(task);
  if (heldOut) {
    const result = spawnSync(process.execPath, [heldOut, resolve(workspace)], { cwd: workspace, encoding: 'utf8', timeout: 30_000 });
    evidence.push({
      name: 'held-out',
      cmd: 'node <held-out-validator> <workspace>',
      status: result.status === 0 ? 'pass' : 'fail',
      exit_code: result.status,
      summary: result.status === 0 ? 'passed' : 'failed',
    });
  }
  return evidence;
}

function singleShotPrompt(task: EvaluationTask): string {
  const files = Object.entries(task.setupFiles).map(([name, content]) => `### FILE: ${name}\n${content}`).join('\n\n');
  const criteria = task.doneCriteria.map((criterion) => `- ${criterion}`).join('\n');
  return `You are fixing a small Node.js project. Do the task in ONE response.\n\nTask: ${task.goal}\nDone criteria:\n${criteria}\n\nCurrent files:\n${files}\n\nReturn ONLY a JSON object mapping relative file paths to their FULL new contents. Example: {"src/file.js": "..."}. Include only files you change.`;
}

function parseFileMap(text: string): Record<string, string> | null {
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const candidate = fence ? fence[1]! : text;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    const parsed = JSON.parse(candidate.slice(start, end + 1)) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
  } catch {
    return null;
  }
}

interface BaselineRunOutcome {
  turns: number;
  toolCalls: number;
  toolCallsByName: Record<string, number>;
  filesChanged: number;
  tokens?: EvaluationRunRecord['tokens'];
  lastError?: string;
  providerFailed: boolean;
  budgetExhausted: boolean;
  toolFailed: boolean;
  log: string[];
}


type Pacing = ReturnType<typeof normalizePacing>;

/** One provider call with optional pacing backoff (see RunBaselineOptions.providerBackoff). */
async function chatWithPacing(
  provider: LLMProvider,
  messages: Message[],
  tools: Parameters<LLMProvider['chat']>[1],
  pacing: Pacing,
  sleep: (ms: number) => Promise<void>,
): Promise<Awaited<ReturnType<LLMProvider['chat']>>> {
  const backoff = pacing.providerBackoff;
  let attempt = 0;
  for (;;) {
    try {
      return await provider.chat(messages, tools, { temperature: 0 });
    } catch (error) {
      attempt++;
      if (!backoff || attempt >= pacing.maxErrors || !isTransientLLMError(error)) throw error;
      const base = backoff.baseMs ?? 500;
      const cap = backoff.maxMs ?? 8000;
      let delay = Math.min(cap, base * 2 ** (attempt - 1));
      const retryAfter = (error as { retryAfterMs?: unknown }).retryAfterMs;
      if (typeof retryAfter === 'number' && Number.isFinite(retryAfter)) {
        delay = Math.max(delay, Math.min(retryAfter, backoff.retryAfterCapMs ?? 60_000));
      }
      if (delay > 0) await sleep(delay);
    }
  }
}

async function runSingleShot(task: EvaluationTask, workspace: string, provider: LLMProvider, pacing: Pacing, sleep: (ms: number) => Promise<void>): Promise<BaselineRunOutcome> {
  const outcome: BaselineRunOutcome = { turns: 1, toolCalls: 0, toolCallsByName: {}, filesChanged: 0, providerFailed: false, budgetExhausted: false, toolFailed: false, log: [] };
  let response;
  try {
    response = await chatWithPacing(provider, [
      { role: 'system', content: 'You are a careful software engineer. Reply with JSON only.' },
      { role: 'user', content: singleShotPrompt(task) },
    ], undefined, pacing, sleep);
  } catch (error) {
    outcome.providerFailed = true;
    outcome.lastError = `provider_error: ${error instanceof Error ? error.message : String(error)}`;
    return outcome;
  }
  if (response.usage) outcome.tokens = response.usage;
  const content = typeof response.message.content === 'string' ? response.message.content : '';
  outcome.log.push(content.slice(0, 4000));
  const files = parseFileMap(content);
  if (!files) {
    outcome.lastError = 'parse_error: response was not a JSON file map';
    return outcome;
  }
  const root = resolve(workspace);
  for (const [path, text] of Object.entries(files)) {
    const absolute = resolve(root, path);
    if (absolute !== root && !absolute.startsWith(root + sep)) continue;
    await mkdir(dirname(absolute), { recursive: true });
    await writeFile(absolute, text, 'utf8');
    outcome.filesChanged++;
  }
  return outcome;
}

async function runMinimalLoop(task: EvaluationTask, workspace: string, provider: LLMProvider, maxTurns: number, pacing: Pacing, sleep: (ms: number) => Promise<void>): Promise<BaselineRunOutcome> {
  const outcome: BaselineRunOutcome = { turns: 0, toolCalls: 0, toolCallsByName: {}, filesChanged: 0, providerFailed: false, budgetExhausted: false, toolFailed: false, log: [] };
  const registry = createDefaultRegistry();
  const messages: Message[] = [
    { role: 'system', content: 'You are a coding agent working in a workspace. Use the tools to complete the task, then reply with a short summary and no tool calls.' },
    { role: 'user', content: goalForTask(task) },
  ];
  let promptTokens = 0; let completionTokens = 0; let totalTokens = 0; let sawUsage = false;
  for (let turn = 1; turn <= maxTurns; turn++) {
    outcome.turns = turn;
    let response;
    try {
      response = await chatWithPacing(provider, messages, registry.schemas(), pacing, sleep);
    } catch (error) {
      outcome.providerFailed = true;
      outcome.lastError = `provider_error: ${error instanceof Error ? error.message : String(error)}`;
      break;
    }
    if (response.usage) {
      sawUsage = true;
      promptTokens += response.usage.prompt_tokens ?? 0;
      completionTokens += response.usage.completion_tokens ?? 0;
      totalTokens += response.usage.total_tokens ?? 0;
    }
    messages.push(response.message);
    const calls = response.message.tool_calls ?? [];
    if (calls.length === 0) break;
    if (turn === maxTurns) outcome.budgetExhausted = true;
    for (const call of calls) {
      outcome.toolCalls++;
      outcome.toolCallsByName[call.function.name] = (outcome.toolCallsByName[call.function.name] ?? 0) + 1;
      let args: unknown = {};
      try { args = JSON.parse(call.function.arguments || '{}'); } catch { args = {}; }
      let output: string;
      try {
        const result = await registry.execute(
          { id: call.id, task_id: task.id, turn_id: `turn-${turn}`, tool: call.function.name, args, started_at: new Date().toISOString() },
          { workspaceRoot: workspace },
        );
        if (result.status !== 'ok') outcome.toolFailed = true;
        if (result.meta?.mutating === true && result.status === 'ok') outcome.filesChanged++;
        output = result.output;
      } catch (error) {
        outcome.toolFailed = true;
        output = `tool error: ${error instanceof Error ? error.message : String(error)}`;
      }
      outcome.log.push(`${call.function.name}: ${output.slice(0, 500)}`);
      messages.push({ role: 'tool', tool_call_id: call.id, name: call.function.name, content: output.slice(0, 8000) });
    }
  }
  if (sawUsage) outcome.tokens = { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: totalTokens };
  if (outcome.budgetExhausted && !outcome.lastError) outcome.lastError = `max_iterations: minimal-loop turn budget ${maxTurns} exhausted`;
  return outcome;
}

export async function runBaseline(options: RunBaselineOptions): Promise<{ manifest: unknown; records: EvaluationRunRecord[]; outputRoot: string }> {
  const repetitions = options.repetitions ?? 1;
  if (!Number.isInteger(repetitions) || repetitions < 1) throw new Error(`repetitions must be a positive integer, got ${options.repetitions}`);
  const pacing = normalizePacing(options);
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolveSleep) => setTimeout(resolveSleep, ms)));
  const tasks = selectTasks(await loadEvaluationTasks(options.tasksFile), options);
  const outputRoot = resolve(options.outputRoot);
  const runsDir = join(outputRoot, 'runs');
  const workspacesDir = join(outputRoot, 'workspaces');
  await mkdir(runsDir, { recursive: true });
  await mkdir(workspacesDir, { recursive: true });

  const config = {
    mode: options.mode,
    system: options.system,
    repetitions,
    providerName: options.mode === 'deterministic' ? 'deterministic-scripted' : 'configured-live-provider',
    providerId: options.providerId,
    model: options.model,
    seed: 42,
    temperature: 0,
    maxIterations: options.maxTurns ?? 20,
    maxErrors: pacing.maxErrors,
    pacing: { delayMs: pacing.delayMs, providerBackoff: pacing.providerBackoff },
  };
  const manifest = {
    schema_version: 2,
    kind: 'daedalus-evaluation-dataset',
    mode: options.mode,
    system: options.system,
    label: options.mode === 'deterministic'
      ? `Deterministic harness validation (${options.system} baseline, scripted provider; not a live model evaluation)`
      : `Live provider evaluation (${options.system} baseline)`,
    generated_at: new Date().toISOString(),
    node: process.version,
    config,
    selected_tasks: tasks.map((task) => task.id),
    suites: [...new Set(tasks.map((task) => suiteOf(task)))],
    caveat: options.system === 'single-shot'
      ? 'Non-agentic baseline: one model call per task, no tools, no recovery loop.'
      : 'Minimal ReAct baseline: same core ToolRegistry and provider/model as Daedalus, no planning/memory/guards/approval/recovery/validation feedback.',
  };
  await writeFile(join(outputRoot, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');

  const records: EvaluationRunRecord[] = [];
  let firstRun = true;
  for (const task of tasks) {
    for (let repetition = 1; repetition <= repetitions; repetition++) {
      if (!firstRun && pacing.delayMs > 0) await sleep(pacing.delayMs);
      firstRun = false;
      const suffix = repetitions > 1 ? `-r${repetition}` : '';
      const workspace = join(workspacesDir, `${task.id}${suffix}`);
      await createFixtureWithSetup(task, workspace);
      const startedAt = new Date();
      const start = performance.now();
      const maxTurns = options.maxTurns ?? (suiteOf(task) === 'core' ? 20 : 40);
      let provider: LLMProvider;
      let providerInfo: EvaluationRunRecord['provider'];
      if (options.mode === 'deterministic') {
        provider = new ScriptedBaselineProvider(task, options.system);
        providerInfo = { name: provider.name, model: 'scripted' };
      } else {
        ({ provider, providerInfo } = await liveProvider(options));
      }
      const outcome = options.system === 'single-shot'
        ? await runSingleShot(task, workspace, provider, pacing, sleep)
        : await runMinimalLoop(task, workspace, provider, maxTurns, pacing, sleep);
      const validation = outcome.providerFailed ? [] : validateWorkspace(task, workspace);
      const checksPassed = validation.filter((check) => check.status === 'pass').length;
      const checksFailed = validation.length - checksPassed;
      const success = !outcome.providerFailed && validation.length > 0 && checksFailed === 0;
      const eventsFile = join(runsDir, `${task.id}${suffix}.events.jsonl`);
      await writeFile(eventsFile, outcome.log.map((line) => JSON.stringify({ log: line })).join('\n') + (outcome.log.length ? '\n' : ''), 'utf8');
      const record: EvaluationRunRecord = {
        run_id: `eval-${options.system}-${options.mode}-${task.id}${suffix}`,
        task_id: task.id,
        title: task.title,
        suite: suiteOf(task),
        category: task.category,
        mode: options.mode,
        system: options.system,
        repetition,
        tokens: outcome.tokens,
        outcome: success ? 'success' : 'failed',
        state_status: success ? 'done' : 'failed',
        last_error: success ? undefined : outcome.lastError ?? (checksFailed > 0 ? 'validation_failed' : 'other'),
        failure_taxonomy: 'other',
        turns: outcome.turns,
        iterations: outcome.turns,
        tool_calls: outcome.toolCalls,
        tool_calls_by_name: outcome.toolCallsByName,
        wall_clock_ms: Math.round(performance.now() - start),
        retries: 0,
        recovery_events: 0,
        replans: 0,
        approvals: 0,
        events: outcome.log.length,
        files_changed: outcome.filesChanged,
        commands: outcome.toolCallsByName.run_command ?? 0,
        validation,
        checks_passed: checksPassed,
        checks_failed: checksFailed,
        final_diff: '',
        provider: providerInfo,
        config: { ...config, maxIterations: maxTurns },
        workspace,
        event_log: relative(outputRoot, eventsFile),
        started_at: startedAt.toISOString(),
        finished_at: new Date().toISOString(),
      };
      record.failure_taxonomy = classifyFailure({
        outcome: record.outcome,
        state_status: record.state_status,
        last_error: record.last_error,
        validation,
        events: [
          ...(outcome.providerFailed ? [{ type: 'MODEL_REQUEST_FAILED' }] : []),
          ...(outcome.toolFailed ? [{ type: 'TOOL_CALL_FINISHED', payload: { result: { status: 'error' } } }] : []),
        ] as never,
      });
      records.push(record);
      await writeFile(join(runsDir, `${task.id}${suffix}.json`), JSON.stringify(record, null, 2) + '\n', 'utf8');
      console.log(`${task.id}${suffix}: ${record.outcome} (${record.failure_taxonomy})`);
    }
  }
  await writeDataset(outputRoot, manifest, records);
  return { manifest, records, outputRoot };
}

function parseNonNegativeMs(flag: string, value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) throw new Error(`--${flag} expects a non-negative number of milliseconds, got ${value}`);
  return parsed;
}

function usage(): string {
  return `Usage:
  node --experimental-strip-types evaluation/runners/run-baseline.ts --system single-shot|minimal-loop --mode deterministic|live [--suite core|hard|terminal|all] [--task <id> ...] [--repetitions <n>] [--provider-id <id>] [--model <model>] [--max-turns <n>] [--output <dir>] [--delay-ms <ms>] [--backoff-base-ms <ms>] [--backoff-max-ms <ms>] [--retry-after-cap-ms <ms>] [--max-errors <n>]
`;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const args: Record<string, string | string[]> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--help' || arg === '-h') { console.log(usage()); return; }
    if (arg === '--task') {
      const current = Array.isArray(args.task) ? args.task : [];
      current.push(argv[++i] ?? '');
      args.task = current;
    } else if (arg.startsWith('--')) args[arg.slice(2)] = argv[++i] ?? '';
    else throw new Error(`unknown argument: ${arg}`);
  }
  const system = args.system as BaselineSystem;
  if (system !== 'single-shot' && system !== 'minimal-loop') throw new Error(`--system must be single-shot or minimal-loop, got ${String(args.system)}`);
  const mode = (typeof args.mode === 'string' ? args.mode : 'deterministic') as EvaluationMode;
  if (mode !== 'deterministic' && mode !== 'live') throw new Error(`--mode must be deterministic or live, got ${mode}`);
  const suiteArg = typeof args.suite === 'string' ? args.suite as SuiteSelection : undefined;
  if (suiteArg !== undefined && !['core', 'hard', 'terminal', 'all'].includes(suiteArg)) throw new Error(`--suite must be core, hard, terminal, or all, got ${suiteArg}`);
  const suite: SuiteSelection = suiteArg ?? (Array.isArray(args.task) || typeof args.category === 'string' ? 'all' : 'core');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const { records, outputRoot } = await runBaseline({
    system,
    mode,
    suite,
    outputRoot: resolve(typeof args.output === 'string' ? args.output : `evaluation/reports/baseline-${system}-${mode}-${stamp}`),
    taskIds: Array.isArray(args.task) ? args.task : undefined,
    category: typeof args.category === 'string' ? args.category as TaskCategory : undefined,
    limit: typeof args.limit === 'string' ? Number(args.limit) : undefined,
    repetitions: typeof args.repetitions === 'string' ? Number(args.repetitions) : undefined,
    providerId: typeof args['provider-id'] === 'string' ? args['provider-id'] : undefined,
    model: typeof args.model === 'string' ? args.model : undefined,
    maxTurns: typeof args['max-turns'] === 'string' ? Number(args['max-turns']) : undefined,
    delayMs: parseNonNegativeMs('delay-ms', typeof args['delay-ms'] === 'string' ? args['delay-ms'] : undefined),
    providerBackoff: {
      baseMs: parseNonNegativeMs('backoff-base-ms', typeof args['backoff-base-ms'] === 'string' ? args['backoff-base-ms'] : undefined),
      maxMs: parseNonNegativeMs('backoff-max-ms', typeof args['backoff-max-ms'] === 'string' ? args['backoff-max-ms'] : undefined),
      retryAfterCapMs: parseNonNegativeMs('retry-after-cap-ms', typeof args['retry-after-cap-ms'] === 'string' ? args['retry-after-cap-ms'] : undefined),
    },
    maxErrors: typeof args['max-errors'] === 'string' ? Number(args['max-errors']) : undefined,
    tasksFile: typeof args.tasks === 'string' ? args.tasks : undefined,
  });
  console.log(JSON.stringify({ system, mode, output: outputRoot, total: records.length, success: records.filter((record) => record.outcome === 'success').length }, null, 2));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
