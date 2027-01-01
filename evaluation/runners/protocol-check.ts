/**
 * Fase 2.2 measurement-protocol proof (deterministic, scripted data).
 *
 * Proves, without any live provider: repetitions run and aggregate as
 * mean±sd per system×model×suite cell, both baselines emit protocol
 * records combinable with Daedalus datasets, legacy single-shot records
 * normalize, and every failure-taxonomy class maps from its evidence.
 * Runs inside scripts/check.sh. This is harness validation, never a
 * live model result.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  aggregateEvaluation,
  classifyFailure,
  metricStats,
  normalizePacing,
  normalizeRecord,
  runEvaluation,
  summarizeGroups,
  type EvaluationRunRecord,
} from './evaluation-core.ts';
import { runBaseline } from './run-baseline.ts';

let checks = 0;
function assert(condition: unknown, label: string): void {
  checks++;
  if (!condition) throw new Error(`protocol-check FAILED: ${label}`);
}
function close(actual: number, expected: number, label: string): void {
  assert(Math.abs(actual - expected) < 0.01, `${label}: expected ${expected}, got ${actual}`);
}

// --- metricStats: known values ---
const stats = metricStats([80, 100, 90]);
close(stats.mean, 90, 'mean');
close(stats.sd, 10, 'sample sd');
assert(stats.min === 80 && stats.max === 100 && stats.n === 3, 'min/max/n');
assert(metricStats([]).n === 0 && metricStats([5]).sd === 0, 'empty/singleton sd');

// --- taxonomy: one scripted case per class ---
const base = { state_status: 'failed', validation: [] as EvaluationRunRecord['validation'] };
assert(classifyFailure({ ...base, outcome: 'success' }) === 'none', 'success -> none');
assert(classifyFailure({ ...base, outcome: 'failed', last_error: 'provider_error: HTTP 503' }) === 'provider_error', '503 -> provider_error');
assert(classifyFailure({ ...base, outcome: 'failed', events: [{ type: 'MODEL_REQUEST_FAILED' }] as never }) === 'provider_error', 'MODEL_REQUEST_FAILED -> provider_error');
assert(classifyFailure({ ...base, outcome: 'partial', validation: [{ name: 'held-out', cmd: 'node', status: 'fail', exit_code: 1, summary: 'failed' }] }) === 'validation_failed', 'failed check -> validation_failed');
assert(classifyFailure({ ...base, outcome: 'failed', last_error: 'max_iterations' }) === 'budget_exceeded', 'max_iterations -> budget_exceeded');
assert(classifyFailure({ ...base, outcome: 'budget_exceeded', last_error: 'budget_exhausted' }) === 'budget_exceeded', 'token budget -> budget_exceeded');
assert(classifyFailure({ ...base, outcome: 'failed', last_error: 'no_progress' }) === 'loop_guard', 'no_progress -> loop_guard');
assert(classifyFailure({ ...base, outcome: 'partial', events: [{ type: 'LOOP_WARNING', payload: { kind: 'hard_pause' } }] as never }) === 'loop_guard', 'loop hard_pause -> loop_guard');
assert(classifyFailure({ ...base, outcome: 'failed', events: [{ type: 'TOOL_CALL_FINISHED', payload: { result: { status: 'error' } } }] as never }) === 'tool_error', 'tool error, no validation -> tool_error');
assert(classifyFailure({ ...base, outcome: 'failed', last_error: 'watchdog timeout' }) === 'timeout', 'watchdog -> timeout');
assert(classifyFailure({ ...base, outcome: 'failed', events: [{ type: 'APPROVAL_REQUESTED' }] as never }) === 'approval_blocked', 'undecided approval -> approval_blocked');
assert(classifyFailure({ ...base, outcome: 'failed', last_error: 'parse_error: not json' }) === 'other', 'parse error -> other');
// Precedence: provider failure that burns the error budget is provider_error,
// not budget_exceeded (no model request ever succeeded).
assert(classifyFailure({
  ...base, outcome: 'stopped', last_error: 'max_errors',
  events: [{ type: 'MODEL_REQUEST_FAILED' }, { type: 'MODEL_REQUEST_FAILED' }] as never,
}) === 'provider_error', 'max_errors from provider 429 -> provider_error');
assert(classifyFailure({
  ...base, outcome: 'stopped', last_error: 'max_errors',
  events: [{ type: 'MODEL_REQUEST_FINISHED' }, { type: 'MODEL_REQUEST_FAILED' }] as never,
}) === 'budget_exceeded', 'max_errors after a successful model request -> budget_exceeded');
// Precedence: provider failure outranks downstream validation failure.
assert(classifyFailure({
  ...base, outcome: 'failed', last_error: 'provider_error: HTTP 503',
  validation: [{ name: 'held-out', cmd: 'node', status: 'fail', exit_code: 1, summary: 'failed' }],
}) === 'provider_error', 'provider 503 + failed validation -> provider_error');

// --- legacy single-shot record normalization ---
const legacy = normalizeRecord({
  task_id: 'bug-fallback-greeting', category: 'bug_fix', model: 'cbai/deepseek-v4.1-flash',
  mode: 'single-shot-baseline', outcome: 'failed', failure_taxonomy: 'provider_error',
  error: 'HTTP Error 503: Service Unavailable', wall_clock_ms: 1200, validation: [],
  checks_passed: 0, checks_failed: 0, usage: {},
});
assert(legacy.system === 'single-shot' && legacy.mode === 'live' && legacy.suite === 'core'
  && legacy.repetition === 1 && legacy.failure_taxonomy === 'provider_error'
  && legacy.provider.model === 'cbai/deepseek-v4.1-flash', 'legacy single-shot 503 record normalizes');
const legacyParse = normalizeRecord({ task_id: 'x', category: 'bug_fix', model: 'm', mode: 'single-shot-baseline', outcome: 'failed', failure_taxonomy: 'parse_error', wall_clock_ms: 1 });
assert(legacyParse.failure_taxonomy === 'other', 'legacy parse_error -> other');

// --- aggregation over scripted repetitions (varying success) ---
function scriptedRecord(repetition: number, task: string, success: boolean, tokens?: number): EvaluationRunRecord {
  return normalizeRecord({
    task_id: task, category: 'bug_fix', suite: 'core', mode: 'live', system: 'daedalus',
    repetition, outcome: success ? 'success' : 'failed',
    failure_taxonomy: success ? 'none' : 'validation_failed',
    turns: repetition + 1, wall_clock_ms: repetition * 1000,
    provider: { name: 'p', model: 'm1' },
    ...(tokens ? { tokens: { prompt_tokens: tokens, completion_tokens: 0, total_tokens: tokens } } : {}),
  });
}
const scripted = [
  scriptedRecord(1, 'a', true, 100), scriptedRecord(1, 'b', true),
  scriptedRecord(2, 'a', true, 300), scriptedRecord(2, 'b', false),
  scriptedRecord(3, 'a', false), scriptedRecord(3, 'b', false),
];
const [group] = summarizeGroups(scripted);
assert(group !== undefined && group.runs === 6 && group.tasks === 2 && group.repetitions === 3, 'group shape 2 tasks x 3 reps');
close(group!.success_rate.mean, 50, 'success rate mean (100/50/0)');
close(group!.success_rate.sd, 50, 'success rate sd');
assert(group!.success_rate.min === 0 && group!.success_rate.max === 100, 'success rate min/max');
assert(group!.total_tokens.n === 2, 'tokens only over reporting runs');
close(group!.total_tokens.mean, 200, 'token mean');
assert(group!.failure_taxonomy.validation_failed === 3, 'taxonomy counts per group');

// --- end-to-end deterministic: 3 systems x 2 tasks x 3 repetitions ---
const root = await mkdtemp(join(tmpdir(), 'daedalus-protocol-check-'));
try {
  const taskIds = ['bug-fallback-greeting', 'feature-clamp-number'];
  const daedalus = await runEvaluation({ mode: 'deterministic', suite: 'core', taskIds, repetitions: 3, outputRoot: join(root, 'daedalus') });
  const minimal = await runBaseline({ system: 'minimal-loop', mode: 'deterministic', suite: 'core', taskIds, repetitions: 3, outputRoot: join(root, 'minimal-loop') });
  const single = await runBaseline({ system: 'single-shot', mode: 'deterministic', suite: 'core', taskIds, repetitions: 3, outputRoot: join(root, 'single-shot') });
  const all = [...daedalus.records, ...minimal.records, ...single.records];
  assert(all.length === 18 && all.every((record) => record.outcome === 'success'), '18/18 deterministic runs success');
  assert(all.every((record) => record.repetition !== undefined && record.repetition >= 1 && record.repetition <= 3), 'repetition stamped');
  const aggregate = aggregateEvaluation(all);
  assert(aggregate.by_group.length === 3, 'three system cells');
  for (const cell of aggregate.by_group) {
    assert(cell.tasks === 2 && cell.repetitions === 3 && cell.success === 6, `${cell.system} cell 2x3 all success`);
    close(cell.success_rate.mean, 100, `${cell.system} success mean`);
    close(cell.success_rate.sd, 0, `${cell.system} success sd`);
  }
  assert(aggregate.failure_taxonomy && Object.keys(aggregate.failure_taxonomy).length === 0, 'no failures recorded');
} finally {
  await rm(root, { recursive: true, force: true });
}

// --- pacing: normalization, validation, inter-task delay (injected sleep) ---
const defaultPacing = normalizePacing({});
assert(defaultPacing.delayMs === 0 && defaultPacing.maxErrors === 3 && defaultPacing.providerBackoff === undefined, 'pacing defaults: no delay, maxErrors 3, core backoff');
const paced = normalizePacing({ delayMs: 5000, maxErrors: 8, providerBackoff: { baseMs: 5000, maxMs: 60000 } });
assert(paced.delayMs === 5000 && paced.maxErrors === 8 && paced.providerBackoff?.baseMs === 5000, 'pacing values pass through');
for (const bad of [{ delayMs: -1 }, { maxErrors: 0 }, { providerBackoff: { baseMs: 10, maxMs: 5 } }, { providerBackoff: { baseMs: -1 } }]) {
  let threw = false;
  try { normalizePacing(bad); } catch { threw = true; }
  assert(threw, `invalid pacing rejected: ${JSON.stringify(bad)}`);
}
const pacingRoot = await mkdtemp(join(tmpdir(), 'daedalus-pacing-check-'));
try {
  const sleeps: number[] = [];
  const pacedRun = await runEvaluation({
    mode: 'deterministic', suite: 'core',
    taskIds: ['bug-fallback-greeting', 'feature-clamp-number'], repetitions: 2,
    outputRoot: join(pacingRoot, 'paced'),
    delayMs: 1234, maxErrors: 8, providerBackoff: { baseMs: 5000, maxMs: 60000, retryAfterCapMs: 60000 },
    sleep: async (ms) => { sleeps.push(ms); },
  });
  assert(pacedRun.records.length === 4 && pacedRun.records.every((record) => record.outcome === 'success'), 'paced deterministic 2 tasks x 2 reps success');
  assert(sleeps.length === 3 && sleeps.every((ms) => ms === 1234), `delay between runs only (3 sleeps of 1234, got ${JSON.stringify(sleeps)})`);
  assert(pacedRun.records.every((record) => record.config.maxErrors === 8
    && record.config.pacing?.delayMs === 1234
    && record.config.pacing?.providerBackoff?.baseMs === 5000), 'pacing recorded in run config');
} finally {
  await rm(pacingRoot, { recursive: true, force: true });
}

// --- baseline pacing parity: --delay-ms between runs, recorded in config ---
const baselinePacingRoot = await mkdtemp(join(tmpdir(), 'daedalus-baseline-pacing-check-'));
try {
  const sleeps: number[] = [];
  const pacedBaseline = await runBaseline({
    system: 'single-shot', mode: 'deterministic', suite: 'core',
    taskIds: ['bug-fallback-greeting', 'feature-clamp-number'], repetitions: 2,
    outputRoot: join(baselinePacingRoot, 'paced'),
    delayMs: 4321, maxErrors: 5, providerBackoff: { baseMs: 1000, maxMs: 8000 },
    sleep: async (ms) => { sleeps.push(ms); },
  });
  assert(pacedBaseline.records.length === 4 && pacedBaseline.records.every((record) => record.outcome === 'success'), 'paced baseline 2 tasks x 2 reps success');
  assert(sleeps.length === 3 && sleeps.every((ms) => ms === 4321), `baseline delay between runs only (3 sleeps of 4321, got ${JSON.stringify(sleeps)})`);
  assert(pacedBaseline.records.every((record) => record.config.maxErrors === 5
    && record.config.pacing?.delayMs === 4321
    && record.config.pacing?.providerBackoff?.baseMs === 1000), 'baseline pacing recorded in run config');
} finally {
  await rm(baselinePacingRoot, { recursive: true, force: true });
}

console.log(`protocol check: ${checks} assertions passed (repetitions, mean±sd aggregation, taxonomy, baselines, legacy normalization, pacing, baseline pacing)`);
