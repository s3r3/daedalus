/**
 * Repetition / token-burn circuit breaker (closing package step 1).
 *
 * Incident pinned: Zed GUI via ACP (2027-01-02), a weak model repeated
 * the same answer dozens of times on a trivial task and burned ~260k
 * tokens to max_turn_requests. The old loop guard only watched tool
 * calls; identical assistant text was invisible to it.
 *
 * Deterministic proof required: a mock repeating model stops BEFORE a
 * fixture token threshold, and a normal varying model never trips
 * (a false positive here is a failure, not a trade-off).
 */
import { afterEach, describe, expect, test } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AgentLoop,
  AuditLog,
  EventBus,
  RepetitionBreaker,
  TaskRunner,
  TaskStore,
  TaskTokenCap,
  deriveTaskStatusLabel,
  loadSettings,
  normalizeAssistantText,
  type ChatResponse,
  type LLMProvider,
} from '../src/index.ts';

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()?.();
});

function temp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

type Reply = { content?: string; toolCalls?: Array<{ id: string; name: string; args: unknown }>; usage?: ChatResponse['usage'] };

function scriptedProvider(replies: Reply[]): { provider: LLMProvider; requests: () => number } {
  let index = 0;
  const provider: LLMProvider = {
    name: 'fake',
    async chat(): Promise<ChatResponse> {
      const reply = replies[index] ?? { content: `done: script exhausted at ${index}` };
      index += 1;
      if (reply.toolCalls?.length) {
        return {
          message: {
            role: 'assistant',
            content: reply.content ?? '',
            tool_calls: reply.toolCalls.map((t) => ({ id: t.id, type: 'function' as const, function: { name: t.name, arguments: JSON.stringify(t.args) } })),
          },
          finish_reason: 'tool_calls',
          ...(reply.usage ? { usage: reply.usage } : {}),
        };
      }
      return { message: { role: 'assistant', content: reply.content ?? 'done: finished' }, finish_reason: 'stop', ...(reply.usage ? { usage: reply.usage } : {}) };
    },
    async *stream() {
      yield { type: 'delta', content: 'done' };
    },
  };
  return { provider, requests: () => index };
}

function loopWith(replies: Reply[], extra: Record<string, unknown> = {}) {
  const home = temp('daedalus-repetition-home-');
  const ws = temp('daedalus-repetition-ws-');
  const { provider, requests } = scriptedProvider(replies);
  const store = new TaskStore(home);
  let executions = 0;
  const loop = new AgentLoop({
    provider,
    bus: new EventBus(),
    store,
    executeTool: async (call) => {
      executions += 1;
      return call.tool === 'write_file'
        ? { call_id: call.id, status: 'ok', output: 'wrote', truncated: false, meta: { mutating: true } }
        : { call_id: call.id, status: 'ok', output: `body of ${JSON.stringify(call.args)}`, truncated: false, meta: { mutating: false } };
    },
    stopPolicy: { max_iterations: 25, max_errors: 10 },
    ...extra,
  });
  return { loop, store, home, ws, requests, executions: () => executions };
}

const REPEATED = 'Saya sudah memeriksa file tersebut dan hasilnya sama seperti sebelumnya, tidak ada perubahan.';

describe('RepetitionBreaker unit', () => {
  test('identical responses trip at the default threshold of 3, cosmetic variants included', () => {
    const breaker = new RepetitionBreaker();
    expect(breaker.observeResponse(REPEATED)?.tripped).toBe(false);
    expect(breaker.observeResponse(`  ${REPEATED.toUpperCase()}  `)?.tripped).toBe(false);
    const third = breaker.observeResponse(REPEATED.replace('.', '!'));
    expect(third?.tripped).toBe(true);
    expect(third?.kind).toBe('response');
    expect(third?.streak).toBe(3);
  });

  test('near-identical responses (one word changed) count toward the streak', () => {
    const breaker = new RepetitionBreaker();
    const base = 'the configuration file already contains the correct database connection settings for production use today';
    expect(breaker.observeResponse(base)?.streak).toBe(1);
    expect(breaker.observeResponse(base.replace('production', 'staging'))?.streak).toBe(2);
    expect(breaker.observeResponse(base.replace('today', 'now'))?.tripped).toBe(true);
  });

  test('varying responses never trip and reset the streak', () => {
    const breaker = new RepetitionBreaker();
    const answers = [
      'First I will inspect the configuration loader module carefully.',
      'The loader reads environment variables before applying defaults.',
      'Next I check how the server wires those settings at startup.',
      'Startup wiring looks correct; now verifying the test coverage.',
      'Coverage exists for defaults but not for invalid values.',
    ];
    for (const answer of answers) expect(breaker.observeResponse(answer)?.tripped).toBe(false);
    // A repeat after variation starts a fresh streak, not a trip.
    expect(breaker.observeResponse(answers[4]!)?.streak).toBe(2);
    expect(breaker.observeResponse('A completely different closing summary of the work.')?.streak).toBe(1);
  });

  test('a repeated long chunk inside one response trips; short structural lines do not', () => {
    const breaker = new RepetitionBreaker();
    const line = 'This paragraph explains the same migration step in exactly the same words again.';
    const degenerate = Array.from({ length: 5 }, () => line).join('\n');
    const observation = breaker.observeResponse(degenerate);
    expect(observation?.tripped).toBe(true);
    expect(observation?.kind).toBe('chunk');

    const normal = new RepetitionBreaker();
    const structured = ['- item', '- item', '- item', '- item', '- item', '- item', 'A closing sentence that is long enough to count as a response.'].join('\n');
    expect(normal.observeResponse(structured)?.tripped).toBe(false);
  });

  test('normalized tool-call variants trip past the ladder; polling is exempt; reset re-arms', () => {
    const breaker = new RepetitionBreaker();
    let last;
    for (let i = 0; i < 6; i += 1) {
      last = breaker.observeToolCall('read_file', { path: i % 2 ? ' page.txt ' : 'page.txt' });
    }
    expect(last?.tripped).toBe(true);
    expect(last?.kind).toBe('tool_call');
    expect(last?.streak).toBe(6);

    const polling = new RepetitionBreaker();
    for (let i = 0; i < 10; i += 1) expect(polling.observeToolCall('command_status', { id: 'job-1' })).toBeUndefined();

    breaker.resetToolStreak();
    expect(breaker.observeToolCall('read_file', { path: 'page.txt' })?.streak).toBe(1);
  });

  test('threshold 0 disables; normalization is cosmetic-only', () => {
    const breaker = new RepetitionBreaker(0);
    for (let i = 0; i < 5; i += 1) expect(breaker.observeResponse(REPEATED)).toBeUndefined();
    expect(normalizeAssistantText('  Done:  Selesai!!\n\nBaris   kedua. ')).toBe('done selesai baris kedua');
  });
});

describe('RepetitionBreaker window (alternating loop, live closing verify)', () => {
  test('same answer interleaved with paraphrases trips at threshold+1 in window', () => {
    const breaker = new RepetitionBreaker();
    const seq = [
      'done: BANANA42',
      'The magic word BANANA42 is confirmed in README.md. No changes needed.',
      'done: BANANA42',
      'The README.md contains the magic word. The magic word is BANANA42.',
      'done: BANANA42',
      'The magic word BANANA42 is confirmed in README.md. Task complete.',
    ];
    for (const text of seq) expect(breaker.observeResponse(text)?.tripped).toBe(false);
    const tripped = breaker.observeResponse('done: BANANA42');
    expect(tripped?.tripped).toBe(true);
    expect(tripped?.streak).toBe(4);
  });
});

describe('TaskTokenCap unit', () => {
  test('warns once at 80%, exceeds at 100%, 0 disables', () => {
    const cap = new TaskTokenCap(1000);
    expect(cap.observe(500)).toMatchObject({ total: 500, warning: false, exceeded: false });
    expect(cap.observe(300)).toMatchObject({ total: 800, warning: true, exceeded: false });
    expect(cap.observe(100)).toMatchObject({ total: 900, warning: false, exceeded: false });
    expect(cap.observe(100)).toMatchObject({ total: 1000, exceeded: true });
    expect(new TaskTokenCap(0).observe(10_000_000).exceeded).toBe(false);
    // One response jumping past both marks still warns (then stops).
    expect(new TaskTokenCap(1000).observe(1500)).toMatchObject({ warning: true, exceeded: true });
  });
});

describe('repetition breaker integration (mock models)', () => {
  test('repeating model stops as repetition_stalled before the fixture token threshold', async () => {
    const usage = { prompt_tokens: 1000, completion_tokens: 100, total_tokens: 1100 };
    const { loop, store, home, ws, requests } = loopWith(
      Array.from({ length: 25 }, () => ({ content: REPEATED, usage })),
    );
    const state = await loop.run({ id: 'repetition-stop', goal: 'periksa file itu', constraints: [], done_criteria: ['hasil dilaporkan'], repo_path: ws, status: 'draft' });
    expect(state.status).toBe('failed');
    expect(state.last_error).toBe('repetition_stalled');
    // Stopped on the 3rd identical answer: 3 requests × 1,100 reported
    // tokens = 3,300, far below the fixture threshold of 10,000 (the
    // incident burned ~260k). Provenance: scripted usage above.
    expect(requests()).toBe(3);
    expect(requests() * usage.total_tokens).toBeLessThan(10_000);
    const events = store.replay('repetition-stop');
    expect(events.some((event) => event.type === 'TASK_STALLED'
      && (event.payload as { reason?: string }).reason === 'repetition_stalled')).toBe(true);
    expect(events.some((event) => event.type === 'LOOP_WARNING'
      && (event.payload as { kind?: string }).kind === 'repetition_breaker')).toBe(true);
    expect(events.some((event) => event.type === 'LOOP_WARNING'
      && (event.payload as { kind?: string }).kind === 'repetition_warning')).toBe(true);
    const audit = new AuditLog(home).entries().filter((entry) => entry.type === 'task.repetition_breaker');
    expect(audit).toHaveLength(1);
    expect(audit[0]?.task_id).toBe('repetition-stop');
    expect(audit[0]?.detail).toMatchObject({ reason: 'repetition_stalled', streak: 3 });
    // Canonical status label: stalled, not generic failed/partial.
    expect(deriveTaskStatusLabel({ status: state.status, outcome: 'partial', lastError: state.last_error })).toBe('stalled');
  });

  test('normal varying model completes with no false positive', async () => {
    const preamble = 'Saya akan memeriksa file berikutnya sekarang juga.';
    const { loop, store, ws } = loopWith([
      { content: preamble, toolCalls: [{ id: 'c1', name: 'read_file', args: { path: 'a.txt' } }] },
      { content: preamble, toolCalls: [{ id: 'c2', name: 'read_file', args: { path: 'b.txt' } }] },
      { content: preamble, toolCalls: [{ id: 'c3', name: 'write_file', args: { path: 'out.txt', content: 'hasil\n' } }] },
      { content: 'done: kedua file sudah dibandingkan dan hasilnya ditulis ke out.txt' },
    ]);
    const state = await loop.run({ id: 'repetition-normal', goal: 'bandingkan dua file', constraints: [], done_criteria: ['out.txt tertulis'], repo_path: ws, status: 'draft' });
    expect(state.status).toBe('done');
    const events = store.replay('repetition-normal');
    expect(events.some((event) => event.type === 'TASK_STALLED')).toBe(false);
    expect(events.some((event) => event.type === 'LOOP_WARNING'
      && String((event.payload as { kind?: string }).kind ?? '').startsWith('repetition'))).toBe(false);
  });

  test('whitespace-variant tool calls evading the exact-signature ladder stop as stalled', async () => {
    const { loop, ws, executions } = loopWith(
      Array.from({ length: 12 }, (_, i) => ({
        toolCalls: [{ id: `c${i}`, name: 'read_file', args: { path: i % 2 ? ' page.txt ' : 'page.txt' } }],
      })),
    );
    const state = await loop.run({ id: 'repetition-tool', goal: 'baca file itu', constraints: [], done_criteria: ['hasil dilaporkan'], repo_path: ws, status: 'draft' });
    expect(state.last_error).toBe('repetition_stalled');
    expect(executions()).toBeLessThan(6);
  });

  test('disabled breaker (threshold 0) does not stop a repeating model', async () => {
    const { loop, store, ws } = loopWith(
      Array.from({ length: 25 }, () => ({ content: REPEATED })),
      { repetitionThreshold: 0, stopPolicy: { max_iterations: 25, max_errors: 3 } },
    );
    const state = await loop.run({ id: 'repetition-disabled', goal: 'periksa file itu', constraints: [], done_criteria: ['hasil dilaporkan'], repo_path: ws, status: 'draft' });
    expect(state.last_error).not.toBe('repetition_stalled');
    expect(store.replay('repetition-disabled').some((event) => event.type === 'TASK_STALLED')).toBe(false);
  });

  test('token cap warns visibly at 80% then stops as budget_exhausted', async () => {
    const usage = { prompt_tokens: 1000, completion_tokens: 40_000, total_tokens: 41_000 };
    const { loop, store, home, ws, requests } = loopWith(
      [
        { content: 'Jawaban pertama yang cukup panjang untuk dihitung sebagai respons.', usage },
        { content: 'Jawaban kedua dengan isi yang berbeda dari jawaban sebelumnya.', usage },
        { content: 'Jawaban ketiga yang juga berbeda dan tidak mengulang isi lama.', usage },
        { content: 'Jawaban keempat yang seharusnya tidak pernah diminta lagi.', usage },
      ],
      { taskTokenCap: 100_000 },
    );
    const state = await loop.run({ id: 'token-cap-stop', goal: 'jawab pertanyaan itu', constraints: [], done_criteria: ['jawaban diberikan'], repo_path: ws, status: 'draft' });
    expect(state.last_error).toBe('budget_exhausted');
    expect(requests()).toBeLessThanOrEqual(3);
    const warnings = store.replay('token-cap-stop')
      .filter((event) => event.type === 'LOOP_WARNING')
      .map((event) => event.payload as { kind?: string; detail?: string });
    const warningAt = warnings.findIndex((warning) => warning.kind === 'token_cap_warning');
    const stopAt = warnings.findIndex((warning) => warning.kind === 'token_cap');
    expect(warningAt).toBeGreaterThanOrEqual(0);
    expect(stopAt).toBeGreaterThan(warningAt);
    expect(warnings[warningAt]?.detail).toContain('DAEDALUS_TASK_TOKEN_CAP');
    expect(new AuditLog(home).entries().some((entry) => entry.type === 'task.token_cap')).toBe(true);
  });

  test('TaskRunner reports a repetition stop as partial with the reason as evidence', async () => {
    const home = temp('daedalus-repetition-runner-home-');
    const ws = temp('daedalus-repetition-runner-ws-');
    const { provider, requests } = scriptedProvider(Array.from({ length: 25 }, () => ({ content: REPEATED })));
    const runner = new TaskRunner({ workspaceRoot: ws, store: new TaskStore(home), provider, approvalPolicy: 'auto', maxIterations: 25 });
    const result = await runner.run({ goal: 'periksa file itu', cwd: ws });
    expect(result.state.last_error).toBe('repetition_stalled');
    expect(result.report.outcome).toBe('partial');
    expect(result.report.evidence.join('\n')).toContain('mengulang jawaban');
    expect(requests()).toBe(3);
  });
});

describe('settings env wiring', () => {
  test('defaults: threshold 3, cap 200000; 0 disables both; invalid values fail fast', () => {
    const defaults = loadSettings({ DAEDALUS_HOME: temp('daedalus-repetition-settings-') });
    expect(defaults.context.repetitionThreshold).toBe(3);
    expect(defaults.context.taskTokenCap).toBe(200_000);
    expect(defaults.context.inputTokenBudget).toBe(100_000);

    const disabled = loadSettings({
      DAEDALUS_HOME: temp('daedalus-repetition-settings-'),
      DAEDALUS_REPETITION_THRESHOLD: '0',
      DAEDALUS_TASK_TOKEN_CAP: '0',
      DAEDALUS_INPUT_TOKEN_BUDGET: '0',
    });
    expect(disabled.context.repetitionThreshold).toBe(0);
    expect(disabled.context.taskTokenCap).toBe(0);
    expect(disabled.context.inputTokenBudget).toBe(0);

    const custom = loadSettings({
      DAEDALUS_HOME: temp('daedalus-repetition-settings-'),
      DAEDALUS_REPETITION_THRESHOLD: '5',
      DAEDALUS_TASK_TOKEN_CAP: '50000',
    });
    expect(custom.context.repetitionThreshold).toBe(5);
    expect(custom.context.taskTokenCap).toBe(50_000);

    expect(() => loadSettings({ DAEDALUS_REPETITION_THRESHOLD: '1' })).toThrow(/DAEDALUS_REPETITION_THRESHOLD/);
    expect(() => loadSettings({ DAEDALUS_TASK_TOKEN_CAP: '-5' })).toThrow(/DAEDALUS_TASK_TOKEN_CAP/);
  });
});
