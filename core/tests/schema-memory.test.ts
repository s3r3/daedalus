import { afterEach, describe, expect, test } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  DefaultContextManager,
  MEMORY_TOOLS,
  SchemaMemoryStore,
  createPlan,
  estimateMemoryTokens,
  interpretTask,
  isSqliteMemoryAvailable,
  loadSettings,
  memorySectionForWorkspace,
  migrateMemoryFiles,
  migrateUserMemoryData,
  renderMemorySection,
  schemaMemoryPath,
  type TaskState,
} from '../src/index.ts';

/**
 * Fase 2.5 — schema memory. Both backends run the same behavioural
 * suite: SQLite FTS5 where node:sqlite exists, pure-JS BM25 JSON
 * everywhere (the Node >= 22 support floor cannot load node:sqlite).
 */

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'daedalus-schema-memory-'));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

const BACKENDS: Array<'sqlite' | 'json'> = isSqliteMemoryAvailable() ? ['sqlite', 'json'] : ['json'];

const FIXTURE: Array<{ content: string; kind: string; tags: string[] }> = [
  { content: 'Database migrations run with drizzle-kit; never edit a merged migration file', kind: 'rule', tags: ['database'] },
  { content: 'The user prefers Indonesian commit messages with a conventional-commits prefix', kind: 'preference', tags: ['git'] },
  { content: 'Payments use Stripe checkout sessions; webhooks must verify the signature header', kind: 'fact', tags: ['payments'] },
  { content: 'Decided to keep the monorepo on npm workspaces instead of pnpm for install simplicity', kind: 'decision', tags: ['tooling'] },
  { content: 'Deploy target is a single VPS behind Caddy; TLS certificates renew automatically', kind: 'fact', tags: ['deploy'] },
  { content: 'The flaky checkout test fails when the Stripe mock clock crosses midnight UTC', kind: 'note', tags: ['payments', 'tests'] },
  { content: 'API rate limit is 100 requests per minute per token, enforced in the gateway middleware', kind: 'fact', tags: ['api'] },
  { content: 'User corrected the invoice format: NPWP numbers use dots and dashes grouping', kind: 'correction', tags: ['invoice'] },
  { content: 'Search indexing uses BM25 ranking over titles and tags for the product catalogue', kind: 'fact', tags: ['search'] },
  { content: 'The design system font is Inter; headings use tight tracking and slate colours', kind: 'preference', tags: ['design'] },
  { content: 'Background jobs run through a Redis queue with three retry attempts and backoff', kind: 'fact', tags: ['jobs'] },
  { content: 'Never commit generated dist output; the build step regenerates it in CI', kind: 'rule', tags: ['git', 'build'] },
];

const QUERIES: Array<{ query: string; expectTopIncludes: string }> = [
  { query: 'stripe webhook signature payments', expectTopIncludes: 'Stripe checkout' },
  { query: 'database migration file edit', expectTopIncludes: 'drizzle-kit' },
  { query: 'commit messages language preference', expectTopIncludes: 'Indonesian commit' },
  { query: 'deploy VPS TLS certificates', expectTopIncludes: 'Caddy' },
  { query: 'invoice NPWP format correction', expectTopIncludes: 'NPWP' },
  { query: 'background jobs queue retry backoff', expectTopIncludes: 'Redis queue' },
  { query: 'api rate limit token gateway', expectTopIncludes: '100 requests' },
  { query: 'BM25 search ranking catalogue', expectTopIncludes: 'BM25 ranking' },
];

for (const backend of BACKENDS) {
  describe(`schema memory (${backend})`, () => {
    function openStore(root: string): SchemaMemoryStore {
      return new SchemaMemoryStore(join(root, '.daedalus', 'schema-memory.sqlite'), { backend });
    }

    test('relevance fixture: expected memory is top-1 and top-3', () => {
      const store = openStore(tempRoot());
      store.addMany(FIXTURE.map((f, i) => ({
        ...f,
        sourceType: 'task' as const,
        sourceRef: `task-${i}`,
        confidence: 0.9,
      })));
      let top1 = 0;
      let top3 = 0;
      for (const { query, expectTopIncludes } of QUERIES) {
        const hits = store.search(query, { limit: 3 });
        expect(hits.length, query).toBeGreaterThan(0);
        if (hits[0].memory.content.includes(expectTopIncludes)) top1 += 1;
        if (hits.some((h) => h.memory.content.includes(expectTopIncludes))) top3 += 1;
      }
      // Measured hit rates are printed for the phase report; the
      // assertions are the gate (fixture is designed for exact top-1).
      console.info(`[schema-memory:${backend}] relevance top1=${top1}/${QUERIES.length} top3=${top3}/${QUERIES.length}`);
      expect(top1).toBe(QUERIES.length);
      expect(top3).toBe(QUERIES.length);
      store.close();
    });

    test('provenance, CRUD, filtering, and sensitive-content refusal', () => {
      const store = openStore(tempRoot());
      const { record, created } = store.add({
        content: 'The staging database resets every Sunday night',
        kind: 'fact', sourceType: 'user', sourceRef: 'user:farid', confidence: 0.95, tags: ['Database', 'staging'],
      });
      expect(created).toBe(true);
      expect(record.tags).toEqual(['database', 'staging']);
      expect(store.get(record.id)).toMatchObject({
        kind: 'fact', sourceType: 'user', sourceRef: 'user:farid', confidence: 0.95,
      });
      // Identical re-add is a no-write upsert (idempotence).
      const again = store.add({
        content: 'The staging database resets every Sunday night',
        kind: 'fact', sourceType: 'user', sourceRef: 'user:farid', confidence: 0.95, tags: ['database', 'staging'],
      });
      expect(again.created).toBe(false);
      expect(again.record.updatedAt).toBe(record.updatedAt);
      expect(store.count()).toBe(1);

      store.add({ content: 'Staging deploys are manual on Fridays', kind: 'decision', sourceType: 'task', sourceRef: 't-1', confidence: 0.4, tags: ['staging'] });
      expect(store.search('staging', { kind: 'fact' })).toHaveLength(1);
      expect(store.search('staging', { minConfidence: 0.9 })).toHaveLength(1);
      expect(store.search('staging', { tags: ['database'] })).toHaveLength(1);
      expect(store.search('staging')).toHaveLength(2);
      expect(store.search('')).toEqual([]);
      expect(store.search('nonexistentterm')).toEqual([]);

      const updated = store.update(record.id, { confidence: 0.6 });
      expect(updated?.confidence).toBe(0.6);
      expect(updated?.createdAt).toBe(record.createdAt);
      expect(store.update('mem_missing', { confidence: 0.1 })).toBeUndefined();

      expect(() => store.add({ content: 'the api_key: hunter2 for staging' })).toThrow(/credential/);
      expect(() => store.add({ content: 'x', confidence: 2 })).toThrow(/confidence/);
      expect(store.count()).toBe(2);

      expect(store.delete(record.id)).toBe(true);
      expect(store.delete(record.id)).toBe(false);
      expect(store.search('staging database resets')).toHaveLength(1); // only the Friday one may match "staging"
      store.close();
    });

    test('persistence across restart (close + reopen)', () => {
      const root = tempRoot();
      const first = openStore(root);
      first.add({ content: 'Persisted memory about the release checklist', kind: 'note', sourceType: 'session', sourceRef: 'sess-9', confidence: 0.85 });
      const statsBefore = first.stats();
      first.close();
      const second = openStore(root);
      expect(second.count()).toBe(1);
      const hits = second.search('release checklist');
      expect(hits[0].memory).toMatchObject({ sourceType: 'session', sourceRef: 'sess-9', confidence: 0.85 });
      expect(statsBefore.bytes).toBeGreaterThan(0);
      expect(second.stats().backend).toBe(backend === 'sqlite' ? 'sqlite-fts5' : 'json-bm25');
      second.close();
    });

    test('migration from memory files is idempotent and non-destructive', () => {
      const root = tempRoot();
      const memoryMd = [
        '# Project memory',
        '',
        '## Deployment',
        '',
        'Production deploys happen from the main branch after CI passes.',
        '',
        '## Conventions',
        '',
        '- Prefer small pull requests with one concern each.',
        '- Screenshots are required for UI changes in review.',
        '',
        '```sh',
        'echo this code block is not a memory',
        '```',
        '',
      ].join('\n');
      writeFileSync(join(root, 'MEMORY.md'), memoryMd);
      mkdirSync(join(root, '.daedalus', 'memory'), { recursive: true });
      writeFileSync(join(root, '.daedalus', 'memory', 'people.md'), '# People\n\nBudi reviews backend changes; Sari owns the design system.\n');
      writeFileSync(join(root, 'AGENTS.md'), '# Rules\n\nAlways run the full test suite before merging anything.\n');

      const store = openStore(root);
      const first = migrateMemoryFiles(store, root);
      expect(first.files).toEqual(['MEMORY.md', join('.daedalus', 'memory', 'people.md')]);
      expect(first.created).toBe(first.chunks);
      expect(first.chunks).toBeGreaterThanOrEqual(3);
      // AGENTS.md is rules (already injected verbatim), not auto-migrated.
      expect(store.search('full test suite merging')).toEqual([]);
      const hits = store.search('production deploys main branch');
      expect(hits[0].memory.sourceType).toBe('file');
      expect(hits[0].memory.sourceRef).toContain('MEMORY.md');
      expect(hits[0].memory.confidence).toBe(0.9);

      const second = migrateMemoryFiles(store, root);
      expect(second.created).toBe(0);
      expect(second.existing).toBe(second.chunks);
      expect(store.count()).toBe(first.chunks);
      // Files untouched.
      expect(readFileSync(join(root, 'MEMORY.md'), 'utf8')).toBe(memoryMd);

      // Opt-in rules import works when explicitly requested.
      const withRules = migrateMemoryFiles(store, root, { includeRulesFiles: true });
      expect(withRules.created).toBeGreaterThan(0);
      expect(store.search('full test suite merging')[0].memory.kind).toBe('rule');
      store.close();
    });

    test('user-memory JSON import preserves kinds and provenance', () => {
      const store = openStore(tempRoot());
      const result = migrateUserMemoryData(store, {
        userId: 'default',
        preferences: { template: 'corporate-blue' },
        facts: { project: 'LicenSentry billing' },
        patterns: [{ kind: 'correction', pattern: '[dokumen] format NPWP', value: '12.345.678.9-012.345', updatedAt: '2026-12-01T00:00:00.000Z' }],
        updatedAt: '2026-12-01T00:00:00.000Z',
      });
      expect(result.created).toBe(3);
      expect(store.search('NPWP')[0].memory).toMatchObject({ kind: 'correction', sourceType: 'user', sourceRef: 'user:default' });
      expect(store.search('corporate-blue template')[0].memory.kind).toBe('preference');
      const again = migrateUserMemoryData(store, {
        userId: 'default',
        preferences: { template: 'corporate-blue' },
        facts: { project: 'LicenSentry billing' },
        patterns: [{ kind: 'correction', pattern: '[dokumen] format NPWP', value: '12.345.678.9-012.345', updatedAt: '2026-12-01T00:00:00.000Z' }],
        updatedAt: '2026-12-01T00:00:00.000Z',
      });
      expect(again.created).toBe(0);
      store.close();
    });

    test('measured: search latency and index size on 1000 memories', () => {
      const store = openStore(tempRoot());
      const topics = ['billing', 'auth', 'deploy', 'search', 'invoice', 'queue', 'cache', 'metrics', 'storage', 'routing'];
      const inputs = Array.from({ length: 1000 }, (_, i) => ({
        content: `Memory ${i} about ${topics[i % topics.length]} subsystem detail number ${i} with operational notes and context words alpha beta gamma`,
        kind: 'fact',
        sourceType: 'task' as const,
        sourceRef: `seed-${i}`,
        confidence: 0.8,
        tags: [topics[i % topics.length]],
      }));
      const seedStart = performance.now();
      store.addMany(inputs);
      const seedMs = performance.now() - seedStart;
      expect(store.count()).toBe(1000);

      const latencies: number[] = [];
      for (let q = 0; q < 50; q += 1) {
        const start = performance.now();
        const hits = store.search(`${topics[q % topics.length]} subsystem operational`, { limit: 10 });
        latencies.push(performance.now() - start);
        expect(hits.length).toBe(10);
      }
      latencies.sort((a, b) => a - b);
      const avg = latencies.reduce((s, v) => s + v, 0) / latencies.length;
      const p95 = latencies[Math.floor(latencies.length * 0.95)];
      const stats = store.stats();
      console.info(`[schema-memory:${backend}] seed1000=${seedMs.toFixed(1)}ms search avg=${avg.toFixed(2)}ms p95=${p95.toFixed(2)}ms indexBytes=${stats.bytes}`);
      // Generous CI bound; measured values above are the report evidence.
      expect(avg).toBeLessThan(50);
      expect(stats.bytes).toBeGreaterThan(0);
      store.close();
    });
  });
}

describe('schema memory injection + tools + settings', () => {
  test('renderMemorySection respects the token budget and shows provenance', () => {
    const root = tempRoot();
    const store = new SchemaMemoryStore(schemaMemoryPath(root), { backend: 'json' });
    store.addMany(Array.from({ length: 20 }, (_, i) => ({
      content: `Deployment note ${i}: ${'rollback procedure details '.repeat(10)}`,
      kind: 'note', sourceType: 'file' as const, sourceRef: 'MEMORY.md', confidence: 0.9,
    })));
    const hits = store.search('deployment rollback', { limit: 20 });
    const section = renderMemorySection(hits, 200);
    expect(section).toBeDefined();
    expect(estimateMemoryTokens(section ?? '')).toBeLessThanOrEqual(200);
    expect(section).toContain('source: file:MEMORY.md');
    expect(section).toContain('confidence 0.90');
    expect(renderMemorySection([], 200)).toBeUndefined();
    expect(renderMemorySection(hits, 0)).toBeUndefined();
    store.close();
  });

  test('context injection: section appears only when enabled and present; nothing created otherwise', async () => {
    const root = tempRoot();
    const spec = await interpretTask('Fix the deployment rollback procedure', { id: 't-schema-memory' });
    const plan = await createPlan(spec);
    const state: TaskState = { ...spec, plan, steps: plan.steps, status: 'active', mode: 'auto', repo_path: root };
    const joined = async (options: ConstructorParameters<typeof DefaultContextManager>[0]) =>
      (await new DefaultContextManager(options).buildMessages(state, []))
        .map((m) => (typeof m.content === 'string' ? m.content : '')).join('\n');

    // Enabled but no store/files: no section, no .daedalus created.
    expect(await joined({ workspaceRoot: root, schemaMemory: true })).not.toContain('## schema-memory');
    expect(existsSync(join(root, '.daedalus'))).toBe(false);
    expect(memorySectionForWorkspace(root, 'deployment')).toBeUndefined();
    expect(existsSync(join(root, '.daedalus'))).toBe(false);

    writeFileSync(join(root, 'MEMORY.md'), '# Memory\n\nDeployment rollback uses the previous container image tag and drains the queue first.\n');
    const enabled = await joined({ workspaceRoot: root, schemaMemory: true });
    expect(enabled).toContain('## schema-memory');
    expect(enabled).toContain('previous container image tag');
    expect(enabled).toContain('source: file:MEMORY.md');
    // Default (option absent) and explicit off: byte-identical absence.
    expect(await joined({ workspaceRoot: root })).not.toContain('## schema-memory');
    expect(await joined({ workspaceRoot: root, schemaMemory: false })).not.toContain('## schema-memory');
  });

  test('remember/recall/forget tools round-trip with provenance', async () => {
    const root = tempRoot();
    const [remember, recall, forget] = MEMORY_TOOLS;
    const context = { workspaceRoot: root, taskId: 'task-42' };
    const remembered = await remember.execute(
      { content: 'The export pipeline writes CSV with semicolon separators for Excel locales', kind: 'fact', tags: ['export'] },
      context,
    );
    expect(remembered.status).toBe('ok');
    expect(remembered.output).toContain('source: task:task-42');
    const id = String(remembered.meta.id);

    const recalled = await recall.execute({ query: 'export CSV semicolon Excel' }, context);
    expect(recalled.status).toBe('ok');
    expect(recalled.output).toContain('semicolon separators');
    expect(recalled.output).toContain(id);

    const secret = await remember.execute({ content: 'password: correct-horse-battery' }, context);
    expect(secret.status).toBe('error');

    const forgotten = await forget.execute({ id }, context);
    expect(forgotten.meta.deleted).toBe(true);
    const after = await recall.execute({ query: 'export CSV semicolon' }, context);
    expect(after.output).toContain('No memories matched');
  });

  test('settings toggle: DAEDALUS_SCHEMA_MEMORY / DAEDALUS_SCHEMA_MEMORY_TOKENS', () => {
    expect(loadSettings({}).context.schemaMemory).toBe(true);
    expect(loadSettings({}).context.schemaMemoryTokenBudget).toBe(800);
    expect(loadSettings({ DAEDALUS_SCHEMA_MEMORY: 'off' }).context.schemaMemory).toBe(false);
    expect(loadSettings({ DAEDALUS_SCHEMA_MEMORY_TOKENS: '300' }).context.schemaMemoryTokenBudget).toBe(300);
  });
});
