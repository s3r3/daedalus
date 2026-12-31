import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  applySteps,
  createFixtureWithSetup,
  loadEvaluationTasks,
  runHeldOutValidator,
  suiteOf,
  type EvaluationTask,
  type SuiteSelection,
} from './evaluation-core.ts';

/**
 * Mutation proof for the hard/terminal suites.
 *
 * For every task with a held-out validator, three fixture copies are built:
 *   1. untouched fixture          -> validator must FAIL
 *   2. mutationScript applied     -> validator must FAIL (wrong/partial fix)
 *   3. deterministicScript applied -> validator must PASS (reference solution)
 *
 * This proves each validator actually discriminates: it cannot be passed by
 * doing nothing or by the most tempting partial fix, and the reference
 * solution really satisfies it. It says nothing about live model quality.
 *
 * Usage:
 *   node --experimental-strip-types evaluation/runners/mutation-check.ts [--suite hard|terminal|all] [--task <id> ...] [--json]
 */

interface MutationResult {
  task_id: string;
  suite: string;
  untouched: 'fail' | 'pass';
  mutation: 'fail' | 'pass';
  reference: 'fail' | 'pass';
  ok: boolean;
  detail?: string;
}

async function checkTask(task: EvaluationTask, scratch: string): Promise<MutationResult> {
  const phases: Array<{ name: 'untouched' | 'mutation' | 'reference'; steps: EvaluationTask['deterministicScript'] | null; expectPass: boolean }> = [
    { name: 'untouched', steps: null, expectPass: false },
    { name: 'mutation', steps: task.mutationScript ?? [], expectPass: false },
    { name: 'reference', steps: task.deterministicScript, expectPass: true },
  ];
  const result: MutationResult = {
    task_id: task.id,
    suite: suiteOf(task),
    untouched: 'fail',
    mutation: 'fail',
    reference: 'fail',
    ok: true,
  };
  for (const phase of phases) {
    const workspace = join(scratch, `${task.id}-${phase.name}`);
    try {
      await createFixtureWithSetup(task, workspace);
      if (phase.steps) await applySteps(phase.steps, workspace);
      const { passed, output } = runHeldOutValidator(task, workspace);
      result[phase.name] = passed ? 'pass' : 'fail';
      if (passed !== phase.expectPass) {
        result.ok = false;
        result.detail = `${phase.name}: expected validator to ${phase.expectPass ? 'PASS' : 'FAIL'} but it ${passed ? 'passed' : 'failed'}${output ? `: ${output.split('\n').slice(0, 4).join(' | ')}` : ''}`;
      }
    } catch (error) {
      result.ok = false;
      result.detail = `${phase.name}: ${error instanceof Error ? error.message : String(error)}`;
    }
  }
  return result;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  let suite: SuiteSelection = 'all';
  let json = false;
  const taskIds: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--suite') suite = argv[++i] as SuiteSelection;
    else if (arg === '--task') taskIds.push(argv[++i] ?? '');
    else if (arg === '--json') json = true;
    else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node --experimental-strip-types evaluation/runners/mutation-check.ts [--suite hard|terminal|all] [--task <id> ...] [--json]');
      return;
    } else throw new Error(`unknown argument: ${arg}`);
  }
  if (!['hard', 'terminal', 'all'].includes(suite)) throw new Error(`--suite must be hard, terminal, or all, got ${suite}`);

  const tasks = (await loadEvaluationTasks()).filter((task) => {
    if (!task.heldOutValidator) return false;
    if (suite !== 'all' && suiteOf(task) !== suite) return false;
    if (taskIds.length > 0 && !taskIds.includes(task.id)) return false;
    return true;
  });
  if (tasks.length === 0) throw new Error('no held-out tasks selected');

  const scratch = await mkdtemp(join(tmpdir(), 'daedalus-mutation-'));
  const results: MutationResult[] = [];
  try {
    for (const task of tasks) results.push(await checkTask(task, scratch));
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }

  const failed = results.filter((result) => !result.ok);
  if (json) {
    console.log(JSON.stringify({ total: results.length, ok: results.length - failed.length, failed: failed.length, results }, null, 2));
  } else {
    for (const result of results) {
      console.log(`${result.ok ? 'OK  ' : 'FAIL'} ${result.task_id} (${result.suite}) untouched=${result.untouched} mutation=${result.mutation} reference=${result.reference}${result.detail ? ` — ${result.detail}` : ''}`);
    }
    console.log(`mutation check: ${results.length - failed.length}/${results.length} tasks discriminate correctly (untouched FAIL, mutation FAIL, reference PASS)`);
  }
  if (failed.length > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
