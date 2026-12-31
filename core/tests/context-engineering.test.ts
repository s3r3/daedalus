import { afterEach, describe, expect, test } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AgentLoop,
  DefaultContextManager,
  EventBus,
  TaskStore,
  clearToolResults,
  clearedStatsInMessages,
  estimateMessageTokens,
  isClearedToolOutput,
  loadSettings,
  loadTaskNotes,
  recordToolCallInNotes,
  renderTaskNotes,
  saveTaskNotes,
  summarizeToolArgs,
  type Event,
  type LLMProvider,
  type Message,
  type Observation,
  type TaskState,
  type ToolCall,
  type ToolResult,
} from '../src/index.ts';

/**
 * Fase 2.3 — context engineering: tool-result clearing + structured
 * task notes. The long-task fixture at the bottom is the measured
 * proof: identical scripted task, clearing+notes on vs off, exact
 * per-request chars/tokens compared.
 */

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function assistantCall(id: string, tool: string, args: unknown): Message {
  return {
    role: 'assistant',
    content: '',
    tool_calls: [{ id, type: 'function', function: { name: tool, arguments: JSON.stringify(args) } }],
  };
}

function toolMessage(id: string, content: string): Message {
  return { role: 'tool', content, tool_call_id: id };
}

/** system + goal + N read_file turns of `size` chars each. */
function readHistory(count: number, size: number): Message[] {
  const messages: Message[] = [
    { role: 'system', content: 'system prompt' },
    { role: 'user', content: 'goal' },
  ];
  for (let i = 1; i <= count; i++) {
    messages.push(assistantCall(`c${i}`, 'read_file', { path: `src/file-${i}.ts` }));
    messages.push(toolMessage(`c${i}`, `file-${i}\n${'x'.repeat(size)}`));
  }
  return messages;
}

describe('tool-result clearing (unit)', () => {
  test('under threshold: input returned untouched (same reference)', () => {
    const messages = readHistory(3, 2_000);
    const result = clearToolResults(messages, { limitTokens: 100_000 });
    expect(result.messages).toBe(messages);
    expect(result.cleared).toEqual([]);
  });

  test('over threshold: oldest large results become informative placeholders, recent 6 verbatim', () => {
    const messages = readHistory(10, 4_000);
    const result = clearToolResults(messages, { limitTokens: 8_000 });
    expect(result.cleared.length).toBeGreaterThan(0);
    expect(result.tokensAfter).toBeLessThan(result.tokensBefore);
    const tools = result.messages.filter((m) => m.role === 'tool');
    // Most recent 6 untouched.
    expect(tools.slice(-6).every((m) => typeof m.content === 'string' && m.content.length > 4_000)).toBe(true);
    // Cleared placeholders name tool, args, removed size, re-read path.
    const cleared = tools.filter((m) => isClearedToolOutput(m.content));
    expect(cleared.length).toBe(result.cleared.length);
    expect(cleared[0]?.content).toContain('[tool result cleared to save context: read_file(path="src/file-1.ts")');
    expect(cleared[0]?.content).toContain('4,007 chars removed');
    expect(cleared[0]?.content).toContain('preserved in the task event log');
    expect(cleared[0]?.content).toContain('re-read it with read_file(path="src/file-1.ts")');
    // Structure preserved: every tool message keeps its call id.
    expect(tools.every((m) => typeof m.tool_call_id === 'string')).toBe(true);
    // Stats helper reads the placeholders back.
    const stats = clearedStatsInMessages(result.messages);
    expect(stats.count).toBe(cleared.length);
    expect(stats.removedChars).toBe(result.cleared.reduce((sum, entry) => sum + entry.removedChars, 0));
  });

  test('clearing stops once under the threshold — no more than needed', () => {
    // 8 × ~1,000 tokens of tool output; limit 10k, threshold 0.7 → only
    // enough oldest results clear to get back under 7k.
    const messages = readHistory(8, 4_000);
    const result = clearToolResults(messages, { limitTokens: 10_000, keepRecentToolMessages: 2 });
    expect(result.cleared.length).toBe(2);
    expect(result.tokensAfter).toBeLessThanOrEqual(7_000);
  });

  test('errors, ask_user answers, protected ids, and small results are never cleared', () => {
    const messages: Message[] = [
      { role: 'system', content: 's' },
      { role: 'user', content: 'g' },
      assistantCall('err', 'run_command', { command: 'npm', args: ['test'] }),
      toolMessage('err', `FAIL ${'e'.repeat(5_000)}`),
      assistantCall('ask', 'ask_user', { question: 'Which style?' }),
      toolMessage('ask', `answer ${'a'.repeat(5_000)}`),
      assistantCall('prot', 'read_file', { path: 'keep.ts' }),
      toolMessage('prot', 'p'.repeat(5_000)),
      assistantCall('small', 'read_file', { path: 'tiny.ts' }),
      toolMessage('small', 'tiny content'),
      ...readHistory(8, 4_000).slice(2),
    ];
    const callInfo = new Map([
      ['err', { tool: 'run_command', args: { command: 'npm', args: ['test'] }, status: 'error' }],
      ['ask', { tool: 'ask_user', status: 'ok' }],
    ]);
    const result = clearToolResults(messages, {
      limitTokens: 3_000,
      keepRecentToolMessages: 2,
      protectedCallIds: new Set(['prot']),
      callInfo,
    });
    const byId = new Map(result.messages.filter((m) => m.role === 'tool').map((m) => [m.tool_call_id, m.content]));
    expect(byId.get('err')).toContain('FAIL');
    expect(String(byId.get('err')).length).toBeGreaterThan(5_000);
    expect(String(byId.get('ask')).length).toBeGreaterThan(5_000);
    expect(String(byId.get('prot')).length).toBe(5_000);
    expect(byId.get('small')).toBe('tiny content');
    expect(result.cleared.length).toBeGreaterThan(0);
    expect(result.cleared.every((entry) => entry.tool === 'read_file')).toBe(true);
  });

  test('spill path is named in the placeholder; arg summary never echoes payload fields', () => {
    const messages = readHistory(8, 4_000);
    const callInfo = new Map([
      ['c1', { tool: 'read_file', args: { path: 'src/file-1.ts' }, status: 'ok', spillPath: '/home/.daedalus/tasks/t/tool-output/1-read_file.txt', originalChars: 40_000 }],
    ]);
    const result = clearToolResults(messages, { limitTokens: 3_000, callInfo });
    const first = result.messages.find((m) => m.tool_call_id === 'c1');
    expect(first?.content).toContain('/home/.daedalus/tasks/t/tool-output/1-read_file.txt');
    expect(first?.content).toContain('full output 40,000 chars');

    expect(summarizeToolArgs('write_file', { path: 'a.ts', content: 'secret bulk '.repeat(100) })).toBe('path="a.ts"');
    expect(summarizeToolArgs('run_command', { command: 'npm', args: ['run', 'test'] })).toContain('command="npm"');
    expect(summarizeToolArgs('edit_file', { path: 'b.ts', old_text: 'x', new_text: 'y' })).toBe('path="b.ts"');
  });

  test('hard budget: recent window shrinks to last 2 rather than dropping units whole', () => {
    // Recent 6 alone (6k tokens) exceed the 4k limit: pass 2 clears
    // older recent reads, the last 2 stay verbatim.
    const messages = readHistory(10, 4_000);
    const result = clearToolResults(messages, { limitTokens: 4_000 });
    const tools = result.messages.filter((m) => m.role === 'tool');
    expect(tools.slice(-2).every((m) => typeof m.content === 'string' && m.content.length > 4_000)).toBe(true);
    expect(result.tokensAfter).toBeLessThanOrEqual(4_000);
    expect(result.cleared.length).toBe(7); // stops as soon as the hard limit fits
  });

  test('threshold is configurable', () => {
    const messages = readHistory(6, 4_000); // ~6k tokens of tool output
    const strict = clearToolResults(messages, { limitTokens: 10_000, threshold: 0.3, keepRecentToolMessages: 1 });
    const lax = clearToolResults(messages, { limitTokens: 10_000, threshold: 0.95, keepRecentToolMessages: 1 });
    expect(strict.cleared.length).toBeGreaterThan(0);
    expect(lax.cleared).toEqual([]);
    expect(lax.messages).toBe(messages);
  });
});

describe('clearing inside DefaultContextManager (before compact)', () => {
  function state(workspace: string): TaskState {
    return {
      id: 'ctx-task',
      goal: 'inspect the files',
      constraints: [],
      done_criteria: ['done'],
      repo_path: workspace,
      status: 'active',
      plan: { id: 'p', task_id: 'ctx-task', steps: [], version: 1, status: 'active' },
      steps: [],
    } as TaskState;
  }

  function observations(): Observation[] {
    const obs: Observation[] = [];
    const push = (id: string, tool: string, args: unknown, result: Partial<ToolResult> & { output: string }) => {
      obs.push({ kind: 'assistant', message: assistantCall(id, tool, args) });
      obs.push({
        kind: 'tool_result',
        result: { call_id: id, status: 'ok', truncated: false, meta: { tool }, ...result },
      });
    };
    push('err', 'run_command', { command: 'npm', args: ['test'] }, { status: 'error', output: `FAIL ${'e'.repeat(3_500)}` });
    for (let i = 1; i <= 8; i++) {
      push(`c${i}`, 'read_file', { path: `file-${i}.ts` }, { output: `file-${i}\n${'x'.repeat(3_500)}` });
    }
    return obs;
  }

  test('old reads clear, the error survives, structure stays valid', async () => {
    const workspace = tempDir('daedalus-ctxeng-ws-');
    const ctx = new DefaultContextManager({ budget: 6_000, workspaceRoot: workspace });
    const messages = await ctx.buildMessages(state(workspace), observations());
    const tools = messages.filter((m) => m.role === 'tool');
    const error = tools.find((m) => m.tool_call_id === 'err');
    expect(error?.content).toContain('FAIL');
    expect(String(error?.content).length).toBeGreaterThan(1_000); // rescued by compact (head+tail if tight), never dropped whole
    const cleared = tools.filter((m) => isClearedToolOutput(m.content));
    expect(cleared.length).toBeGreaterThan(0);
    expect(cleared[0]?.content).toContain('read_file(path="file-');
    // Every assistant tool_call still has its tool result (no orphans).
    const callIds = messages.flatMap((m) => m.tool_calls?.map((c) => c.id) ?? []);
    const resultIds = new Set(tools.map((m) => m.tool_call_id));
    expect(callIds.every((id) => resultIds.has(id))).toBe(true);
  });

  test('clearToolResults: false restores the old behaviour (compact drops units whole)', async () => {
    const workspace = tempDir('daedalus-ctxeng-ws-');
    const ctx = new DefaultContextManager({ budget: 6_000, workspaceRoot: workspace, clearToolResults: false });
    const messages = await ctx.buildMessages(state(workspace), observations());
    expect(messages.some((m) => isClearedToolOutput(m.content))).toBe(false);
  });
});

describe('structured task notes', () => {
  const call = (tool: string, args: unknown): ToolCall => ({
    id: `id-${tool}`, task_id: 't', turn_id: 'turn', tool, args, started_at: new Date().toISOString(),
  });
  const result = (partial: Partial<ToolResult>): ToolResult => ({
    call_id: 'id', status: 'ok', output: '', truncated: false, meta: {}, ...partial,
  });

  test('deterministic extraction: decisions, files, findings, errors; deduped and capped', () => {
    let notes = { decisions: [], filesTouched: [], findings: [], errors: [] };
    notes = recordToolCallInNotes(notes, call('ask_user', { question: 'Which style?' }),
      result({ output: 'Minimal', meta: { outcome: 'answered' } }));
    notes = recordToolCallInNotes(notes, call('write_file', { path: 'src/a.ts', content: 'x' }),
      result({ output: 'written', meta: { mutating: true } }));
    notes = recordToolCallInNotes(notes, call('write_file', { path: 'src/a.ts', content: 'y' }),
      result({ output: 'written', meta: { mutating: true } }));
    notes = recordToolCallInNotes(notes, call('read_file', { path: 'src/b.ts' }),
      result({ output: 'z'.repeat(2_000) }));
    notes = recordToolCallInNotes(notes, call('run_command', { command: 'npm', args: ['test'] }),
      result({ status: 'error', output: 'FAIL src/a.test.ts\nmore' }));
    expect(notes.decisions).toEqual(['"Which style?" → Minimal']);
    expect(notes.filesTouched).toEqual(['src/a.ts']);
    expect(notes.findings).toContain('write_file src/a.ts');
    expect(notes.findings.some((f) => f.startsWith('read_file(path="src/b.ts")'))).toBe(true);
    expect(notes.errors[0]).toContain('run_command');
    expect(notes.errors[0]).toContain('FAIL src/a.test.ts');
    // No-op fold returns the same reference (caller skips the disk write).
    expect(recordToolCallInNotes(notes, call('list_dir', { path: '.' }), result({ output: 'a\nb' }))).not.toBe(notes);
    const rendered = renderTaskNotes(notes, ['Write tests']);
    expect(rendered).toContain('[task notes');
    expect(rendered).toContain('Files touched:\n- src/a.ts');
    expect(rendered).toContain('TODO (unfinished plan steps):\n- Write tests');
    expect(rendered!.length).toBeLessThanOrEqual(1_400);
  });

  test('persistence round-trip: notes.json + notes.md, resume loads them back', () => {
    const dir = join(tempDir('daedalus-notes-'), 'tasks', 't1');
    const notes = { decisions: ['"Q" → A'], filesTouched: ['src/a.ts'], findings: ['read_file x'], errors: [] };
    saveTaskNotes(dir, 't1', notes);
    expect(existsSync(join(dir, 'notes.json'))).toBe(true);
    expect(readFileSync(join(dir, 'notes.md'), 'utf8')).toContain('src/a.ts');
    expect(loadTaskNotes(dir)).toEqual(notes);
    expect(loadTaskNotes(join(dir, 'missing'))).toEqual({ decisions: [], filesTouched: [], findings: [], errors: [] });
  });

  test('settings: threshold + notes env knobs parse, invalid threshold fails fast', () => {
    const clean = loadSettings({});
    expect(clean.context.condenseThreshold).toBe(0.7);
    expect(clean.context.taskNotes).toBe(true);
    expect(loadSettings({ DAEDALUS_CONDENSE_THRESHOLD: '0.5' }).context.condenseThreshold).toBe(0.5);
    expect(loadSettings({ DAEDALUS_TASK_NOTES: 'off' }).context.taskNotes).toBe(false);
    expect(() => loadSettings({ DAEDALUS_CONDENSE_THRESHOLD: '1.5' })).toThrow(/DAEDALUS_CONDENSE_THRESHOLD/);
    expect(() => loadSettings({ DAEDALUS_CONDENSE_THRESHOLD: 'soon' })).toThrow(/DAEDALUS_CONDENSE_THRESHOLD/);
  });
});

describe('long-task fixture: measured context reduction (scripted provider)', () => {
  const READS = 24;

  async function runLongTask(clearing: boolean): Promise<{
    status: string;
    requests: Message[][];
    totalChars: number;
    totalTokens: number;
    events: Event[];
    notesJsonExists: boolean;
  }> {
    const home = tempDir('daedalus-longtask-home-');
    const workspace = tempDir('daedalus-longtask-ws-');
    const store = new TaskStore(home);
    const bus = new EventBus();
    const events: Event[] = [];
    bus.on('*', (event) => events.push(event));
    const requests: Message[][] = [];
    let turn = 0;
    const provider: LLMProvider = {
      name: 'scripted',
      async chat(messages) {
        requests.push(messages);
        turn++;
        if (turn <= READS) {
          return { message: assistantCall(`r${turn}`, 'read_file', { path: `src/file-${turn}.ts` }) };
        }
        if (turn === READS + 1) {
          return { message: assistantCall('w1', 'write_file', { path: 'out.txt', content: 'done' }) };
        }
        return { message: { role: 'assistant' as const, content: 'done: read all files and wrote out.txt' } };
      },
      async *stream() { yield { type: 'delta' as const, content: '' }; },
    };
    const loop = new AgentLoop({
      provider,
      bus,
      store,
      context: new DefaultContextManager({ budget: 16_000, workspaceRoot: workspace, clearToolResults: clearing }),
      executeTool: async (call) => {
        if (call.tool === 'write_file') {
          return { call_id: call.id, status: 'ok' as const, output: 'written out.txt', truncated: false, meta: { tool: call.tool, mutating: true } };
        }
        const path = String((call.args as { path?: string }).path ?? 'file');
        // Distinct large body per file: progress each turn, no stubbing.
        return {
          call_id: call.id,
          status: 'ok' as const,
          output: `${path}\n${`content of ${path} `.repeat(300)}`,
          truncated: false,
          meta: { tool: call.tool, mutating: false },
        };
      },
      stopPolicy: { max_iterations: 30, max_errors: 5 },
      contextLimitTokens: 16_000,
      condense: clearing,
      taskNotes: clearing,
    });
    const state = await loop.run({
      id: clearing ? 'longtask-on' : 'longtask-off',
      goal: 'Read every src file then write out.txt',
      constraints: [],
      done_criteria: Array.from({ length: READS + 1 }, (_, i) => `step ${i + 1}`),
      repo_path: workspace,
      status: 'draft',
    });
    const charsOf = (messages: Message[]) => messages.reduce(
      (sum, m) => sum + (typeof m.content === 'string' ? m.content.length : JSON.stringify(m.content).length)
        + (m.tool_calls ? JSON.stringify(m.tool_calls).length : 0),
      0,
    );
    return {
      status: state.status,
      requests,
      totalChars: requests.reduce((sum, r) => sum + charsOf(r), 0),
      totalTokens: requests.reduce((sum, r) => sum + estimateMessageTokens(r), 0),
      events,
      notesJsonExists: existsSync(join(store.taskDir(state.id), 'notes.json')),
    };
  }

  test('clearing+notes ON vs OFF: task succeeds both ways, ON sends far less context', async () => {
    const off = await runLongTask(false);
    const on = await runLongTask(true);
    expect(off.status).toBe('done');
    expect(on.status).toBe('done');
    expect(on.requests.length).toBe(off.requests.length);

    const reduction = 1 - on.totalChars / off.totalChars;
    // Measured evidence line (exact numbers for the Fase 2.3 report).
    console.log(
      `[context-engineering fixture] requests=${on.requests.length} `
      + `chars off=${off.totalChars} on=${on.totalChars} reduction=${(reduction * 100).toFixed(1)}% `
      + `tokens(est) off=${off.totalTokens} on=${on.totalTokens} `
      + `final-request chars off=${off.requests.at(-1)!.reduce((s, m) => s + String(m.content).length, 0)} `
      + `on=${on.requests.at(-1)!.reduce((s, m) => s + String(m.content).length, 0)}`,
    );
    expect(reduction).toBeGreaterThan(0.18);
    const finalChars = (r: Message[]) => r.reduce((sum, m) => sum + String(m.content).length, 0);
    expect(1 - finalChars(on.requests.at(-1)!) / finalChars(off.requests.at(-1)!)).toBeGreaterThan(0.25);

    // ON: placeholders + notes actually rode into later requests.
    const finalOn = on.requests.at(-1)!;
    expect(finalOn.some((m) => isClearedToolOutput(m.content))).toBe(true);
    const notesMessage = finalOn.find((m) => typeof m.content === 'string' && m.content.startsWith('[task notes'));
    expect(notesMessage).toBeDefined();
    expect(String(notesMessage?.content)).toContain('Files touched:\n- out.txt');
    expect(String(notesMessage?.content)).toContain('read_file(path="src/file-');
    expect(on.notesJsonExists).toBe(true);
    // Clearing metrics on the request events.
    const started = on.events.filter((e) => e.type === 'MODEL_REQUEST_STARTED');
    const maxCleared = Math.max(...started.map((e) => Number((e.payload as { cleared_tool_results?: number }).cleared_tool_results ?? 0)));
    expect(maxCleared).toBeGreaterThan(0);

    // OFF: old behaviour — no placeholders, no notes, no notes file.
    const finalOff = off.requests.at(-1)!;
    expect(finalOff.some((m) => isClearedToolOutput(m.content))).toBe(false);
    expect(finalOff.some((m) => typeof m.content === 'string' && m.content.startsWith('[task notes'))).toBe(false);
    expect(off.notesJsonExists).toBe(false);
  });
});
