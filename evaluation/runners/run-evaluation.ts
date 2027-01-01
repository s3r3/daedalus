import { resolve } from 'node:path';
import { aggregateEvaluation, loadEvaluationTasks, readRecords, runEvaluation, selectTasks, suiteOf, writeDataset, type EvaluationMode, type ModelStrategy, type SuiteSelection, type TaskCategory } from './evaluation-core.ts';

function usage(): string {
  return `Usage:
  node --experimental-strip-types evaluation/runners/run-evaluation.ts --mode deterministic [--suite core|hard|terminal|all] [--task <id> ...] [--category bug_fix|feature_addition|refactor|multi_file_bug|terminal] [--limit <n>] [--repetitions <n>] [--output <dir>] [--validate-suite]
  node --experimental-strip-types evaluation/runners/run-evaluation.ts --mode live [--suite core|hard|terminal|all] [--provider-id <id>] [--model <model>] [--models <a,b,c>] [--model-strategy failover|round-robin] [--task <id> ...] [--repetitions <n>] [--output <dir>] [--delay-ms <ms>] [--backoff-base-ms <ms>] [--backoff-max-ms <ms>] [--retry-after-cap-ms <ms>] [--max-errors <n>]

Pacing (live, rate-limited providers):
  --delay-ms <ms>          Sleep between task runs (not before the first).
  --backoff-base-ms <ms>   First sleep after a transient provider failure (429/5xx); doubles per consecutive failure.
  --backoff-max-ms <ms>    Cap for that doubling (a Retry-After/reset hint overrides, capped by --retry-after-cap-ms).
  --retry-after-cap-ms <ms> Cap on honouring a provider Retry-After/reset hint (core default 60000).
  --max-errors <n>         Consecutive-error budget per task (default 3). With backoff, raise it so a 429 window can pass.

Modes:
  deterministic  Scripted-provider harness validation. Never label this as live.
  live           Uses LLM_* env settings and/or <DAEDALUS_HOME>/providers.json provider registry.

Suites:
  core      Original 12 tasks (default when no --suite/--task/--category is given).
  hard      Multi-file synthesized-bug tasks with held-out validators.
  terminal  Shell/file/git final-state tasks with held-out validators.
  all       Every suite. Implied when --task or --category is given without --suite.
`;
}

function parseArgs(argv: string[]): Record<string, string | boolean | string[]> {
  const args: Record<string, string | boolean | string[]> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--help' || arg === '-h') args.help = true;
    else if (arg === '--validate-suite') args.validateSuite = true;
    else if (arg === '--task') {
      const current = Array.isArray(args.task) ? args.task : [];
      current.push(argv[++i] ?? '');
      args.task = current;
    } else if (arg.startsWith('--')) {
      const key = arg.slice(2);
      args[key] = argv[++i] ?? '';
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return args;
}

function parseModels(value: string | undefined): string[] | undefined {
  if (value === undefined) return undefined;
  const models = [...new Set(value.split(',').map((model) => model.trim()).filter(Boolean))];
  if (models.length === 0) throw new Error('--models expects a comma-separated list of model ids');
  return models;
}

function parseNonNegativeMs(flag: string, value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) throw new Error(`--${flag} expects a non-negative number of milliseconds, got ${value}`);
  return parsed;
}

function parseModelStrategy(value: string | undefined): ModelStrategy | undefined {
  if (value === undefined) return undefined;
  const normalized = value.trim().toLowerCase() as ModelStrategy;
  if (normalized !== 'failover' && normalized !== 'round-robin') throw new Error(`--model-strategy expects failover or round-robin, got ${value}`);
  return normalized;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(usage());
    return;
  }

  const tasks = await loadEvaluationTasks(typeof args.tasks === 'string' ? args.tasks : undefined);
  if (args.validateSuite) {
    const count = (suite: string) => tasks.filter((task) => suiteOf(task) === suite).length;
    console.log(`suite ok: ${tasks.length} tasks (core ${count('core')}: ${tasks.filter((task) => task.category === 'bug_fix').length} bug_fix, ${tasks.filter((task) => task.category === 'feature_addition').length} feature_addition, ${tasks.filter((task) => task.category === 'refactor').length} refactor; hard ${count('hard')} multi_file_bug; terminal ${count('terminal')} terminal)`);
    return;
  }

  const mode = (typeof args.mode === 'string' ? args.mode : 'deterministic') as EvaluationMode;
  if (mode !== 'deterministic' && mode !== 'live') throw new Error(`--mode must be deterministic or live, got ${mode}`);
  const suiteArg = typeof args.suite === 'string' ? args.suite as SuiteSelection : undefined;
  if (suiteArg !== undefined && !['core', 'hard', 'terminal', 'all'].includes(suiteArg)) throw new Error(`--suite must be core, hard, terminal, or all, got ${suiteArg}`);
  const suite: SuiteSelection = suiteArg ?? (Array.isArray(args.task) || typeof args.category === 'string' ? 'all' : 'core');
  const selected = selectTasks(tasks, {
    suite,
    taskIds: Array.isArray(args.task) ? args.task : undefined,
    category: typeof args.category === 'string' ? args.category as TaskCategory : undefined,
    limit: typeof args.limit === 'string' ? Number(args.limit) : undefined,
  });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const outputRoot = resolve(typeof args.output === 'string' ? args.output : `evaluation/reports/${mode}-${stamp}`);
  const { records } = await runEvaluation({
    mode,
    suite,
    outputRoot,
    taskIds: selected.map((task) => task.id),
    providerId: typeof args['provider-id'] === 'string' ? args['provider-id'] : undefined,
    model: typeof args.model === 'string' ? args.model : undefined,
    models: parseModels(typeof args.models === 'string' ? args.models : undefined),
    modelStrategy: parseModelStrategy(typeof args['model-strategy'] === 'string' ? args['model-strategy'] : undefined),
    seed: typeof args.seed === 'string' ? Number(args.seed) : undefined,
    repetitions: typeof args.repetitions === 'string' ? Number(args.repetitions) : undefined,
    delayMs: parseNonNegativeMs('delay-ms', typeof args['delay-ms'] === 'string' ? args['delay-ms'] : undefined),
    providerBackoff: {
      baseMs: parseNonNegativeMs('backoff-base-ms', typeof args['backoff-base-ms'] === 'string' ? args['backoff-base-ms'] : undefined),
      maxMs: parseNonNegativeMs('backoff-max-ms', typeof args['backoff-max-ms'] === 'string' ? args['backoff-max-ms'] : undefined),
      retryAfterCapMs: parseNonNegativeMs('retry-after-cap-ms', typeof args['retry-after-cap-ms'] === 'string' ? args['retry-after-cap-ms'] : undefined),
    },
    maxErrors: typeof args['max-errors'] === 'string' ? Number(args['max-errors']) : undefined,
    tasksFile: typeof args.tasks === 'string' ? args.tasks : undefined,
  });
  console.log(JSON.stringify({ mode, output: outputRoot, total: records.length, success: records.filter((record) => record.outcome === 'success').length, outcomes: Object.fromEntries(Object.entries(Object.groupBy(records, (record) => record.outcome)).map(([key, value]) => [key, value?.length ?? 0])) }, null, 2));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}

export { aggregateEvaluation, readRecords, writeDataset };
