import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import {
  EventBus,
  ToolRegistry,
  childEnv,
  clearRegisteredSecrets,
  createLogger,
  emitEvent,
  redactText,
  redactValue,
  registerSecret,
  runCommandTool,
} from '../src/index.ts';

const SECRET = 'test-secret-value-1234567890';

afterEach(() => {
  clearRegisteredSecrets();
  delete process.env.LLM_API_KEY;
  delete process.env.DAEDALUS_CHILD_ENV_ALLOW;
  delete process.env.CI;
});

describe('childEnv allowlist (Fase 1.2)', () => {
  test('only PATH/HOME/LANG/TERM/TMPDIR pass by default; secrets do not', () => {
    const env = childEnv({
      source: {
        PATH: '/usr/bin', HOME: '/home/x', LANG: 'en_US.UTF-8', TERM: 'xterm', TMPDIR: '/tmp',
        LLM_API_KEY: SECRET, AWS_SECRET_ACCESS_KEY: SECRET, DAEDALUS_TOKEN: SECRET, RANDOM_VAR: 'nope',
      },
    });
    expect(env).toEqual({
      PATH: '/usr/bin', HOME: '/home/x', LANG: 'en_US.UTF-8', TERM: 'xterm', TMPDIR: '/tmp',
    });
  });

  test('user-approved names pass when requested; unapproved requests are dropped', () => {
    const source = { PATH: '/usr/bin', CI: 'true', NODE_OPTIONS: '--max-old-space-size=4096', LLM_API_KEY: SECRET, DAEDALUS_CHILD_ENV_ALLOW: 'CI, NODE_OPTIONS' };
    const env = childEnv({ source, requestedNames: ['CI', 'LLM_API_KEY'] });
    expect(env.CI).toBe('true');
    expect(env.LLM_API_KEY).toBeUndefined();
    expect(env.NODE_OPTIONS).toBeUndefined(); // approved but not requested
  });

  test('explicit entries (hook/MCP config) always win', () => {
    const env = childEnv({ source: { PATH: '/usr/bin' }, explicit: { DAEDALUS_HOOK_PHASE: 'pre', PATH: '/custom' } });
    expect(env.DAEDALUS_HOOK_PHASE).toBe('pre');
    expect(env.PATH).toBe('/custom');
  });
});

describe('run_command environment (Fase 1.2)', () => {
  test('child does not see daemon API key; sees allowlist + approved var on request', async () => {
    const root = mkdtempSync(join(tmpdir(), 'dae-secrets-'));
    process.env.LLM_API_KEY = SECRET;
    process.env.DAEDALUS_CHILD_ENV_ALLOW = 'CI';
    process.env.CI = 'true';
    try {
      const script = 'console.log(JSON.stringify({ key: process.env.LLM_API_KEY ?? null, path: Boolean(process.env.PATH), home: Boolean(process.env.HOME), ci: process.env.CI ?? null }))';
      const plain = await runCommandTool.execute(
        { command: 'node', args: ['-e', script] },
        { workspaceRoot: root },
      );
      expect(plain.status).toBe('ok');
      expect(plain.output).not.toContain(SECRET);
      expect(JSON.parse(plain.output)).toEqual({ key: null, path: true, home: true, ci: null });

      const approved = await runCommandTool.execute(
        { command: 'node', args: ['-e', script], env: ['CI'] },
        { workspaceRoot: root },
      );
      expect(JSON.parse(approved.output).ci).toBe('true');

      const denied = await runCommandTool.execute(
        { command: 'node', args: ['-e', script], env: ['LLM_API_KEY'] },
        { workspaceRoot: root },
      );
      expect(denied.status).toBe('denied');
      expect(denied.output).toContain('not approved');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('secret redaction (Fase 1.2)', () => {
  test('registered secret values are redacted everywhere in text', () => {
    registerSecret(SECRET);
    expect(redactText(`key is ${SECRET} ok`)).toBe('key is «redacted» ok');
    expect(redactText(`${SECRET}${SECRET}`)).toBe('«redacted»«redacted»');
  });

  test('known credential shapes are redacted', () => {
    expect(redactText('sk-proj-abcdefghijklmnopqrstuvwxyz0123456789')).toBe('«redacted»');
    expect(redactText('Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123456789')).toBe('Authorization: Bearer «redacted»');
    expect(redactText('ghp_abcdefghijklmnopqrstuvwxyz0123456789')).toBe('«redacted»');
    expect(redactText('AKIAIOSFODNN7EXAMPLE')).toBe('«redacted»');
    expect(redactText('https://user:hunter2pass@example.com/x')).toBe('https://user:«redacted»@example.com/x');
  });

  test('ordinary text and JSON are not mangled', () => {
    const text = 'commit b40f7b1c sketch task-force bearer of news https://example.com/path?a=b';
    expect(redactText(text)).toBe(text);
    const value = redactValue({ n: 42, ok: true, nested: { list: ['plain', 7, null] } });
    expect(value).toEqual({ n: 42, ok: true, nested: { list: ['plain', 7, null] } });
    expect(() => JSON.parse(JSON.stringify(value))).not.toThrow();
  });

  test('shared references redact fully at every occurrence; cycles collapse', () => {
    registerSecret(SECRET);
    const key = { tool: 'spawn_subagent', note: SECRET };
    const value = redactValue({ key, approval: { key } });
    expect(value.key).toEqual({ tool: 'spawn_subagent', note: '«redacted»' });
    expect(value.approval.key).toEqual({ tool: 'spawn_subagent', note: '«redacted»' });
    const cyclic: Record<string, unknown> = { name: 'x' };
    cyclic.self = cyclic;
    expect(redactValue(cyclic)).toEqual({ name: 'x', self: '«redacted»' });
  });

  test('tool registry redacts result output, meta, and streamed chunks', async () => {
    registerSecret(SECRET);
    const registry = new ToolRegistry();
    registry.register({
      name: 'leak', description: 'leaks', mutating: false,
      inputSchema: { type: 'object', properties: {} },
      execute: async (_args, context) => {
        context.onOutput?.(`stream ${SECRET}\n`);
        return { call_id: '', status: 'ok', output: `result ${SECRET}`, truncated: false, meta: { echo: SECRET } };
      },
    });
    const chunks: string[] = [];
    const result = await registry.execute(
      { id: 'c1', tool: 'leak', args: {} },
      { workspaceRoot: '/tmp', onOutput: (chunk) => chunks.push(chunk) },
    );
    expect(result.output).toBe('result «redacted»');
    expect(result.meta.echo).toBe('«redacted»');
    expect(chunks).toEqual(['stream «redacted»\n']);
  });

  test('emitEvent redacts payload before publish (event log + UI)', async () => {
    registerSecret(SECRET);
    const bus = new EventBus();
    const seen: unknown[] = [];
    bus.on('*', (event) => { seen.push(event.payload); });
    emitEvent({ bus }, 'task-1', undefined, 'COMMAND_OUTPUT', { chunk: `out ${SECRET}` });
    await bus.drain();
    expect(seen).toEqual([{ chunk: 'out «redacted»' }]);
  });

  test('logger redacts message and fields, stays JSON', () => {
    registerSecret(SECRET);
    const lines: string[] = [];
    const logger = createLogger({ write: (line) => lines.push(line) });
    logger.info(`starting with ${SECRET}`, { apiKey: SECRET, count: 3 });
    const parsed = JSON.parse(lines[0] ?? '{}') as Record<string, unknown>;
    expect(parsed.msg).toBe('starting with «redacted»');
    expect(parsed.apiKey).toBe('«redacted»');
    expect(parsed.count).toBe(3);
  });
});
