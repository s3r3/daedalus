import { afterEach, describe, expect, test } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  DefaultContextManager,
  RepoMapCache,
  createPlan,
  generateRepoMap,
  interpretTask,
  loadSettings,
  localizeTask,
  planLocalizationSection,
  renderRepoMap,
  type TaskState,
} from '../src/index.ts';

/**
 * Fase 2.4 — repo map + Plan localization. Fixture repo with known
 * symbols/edges; cache invalidation by mtime+hash; deterministic
 * ranking with reasons; Plan-mode prompt carries exact paths/symbols.
 */

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function fixtureRepo(): string {
  const root = mkdtempSync(join(tmpdir(), 'daedalus-repo-map-'));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const write = (rel: string, content: string) => {
    const full = join(root, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  };
  write('src/auth/session.ts', [
    'export interface SessionToken { value: string }',
    'export class SessionStore {',
    '  refreshSession(token: SessionToken): SessionToken { return token; }',
    '}',
    'export function validateSession(token: string): boolean { return token.length > 0; }',
    'const internalHelper = () => 1;',
    '',
  ].join('\n'));
  write('src/auth/login.ts', [
    "import { SessionStore, validateSession } from './session.ts';",
    'export function loginUser(name: string): boolean { return validateSession(name); }',
    'export const loginStore = new SessionStore();',
    '',
  ].join('\n'));
  write('src/billing/invoice.py', [
    'class InvoiceBuilder:',
    '    pass',
    '',
    'def build_invoice(customer):',
    '    return customer',
    '',
    'def _private_helper():',
    '    return 1',
    '',
  ].join('\n'));
  write('src/main.ts', [
    "import { loginUser } from './auth/login.ts';",
    'export function main(): boolean { return loginUser("farid"); }',
    '',
  ].join('\n'));
  write('node_modules/junk/index.ts', 'export function shouldNotAppear() {}\n');
  write('README.md', '# not source\n');
  return root;
}

describe('repo map generation (Fase 2.4)', () => {
  test('maps files, exported symbols, and resolved import edges; skips node_modules', async () => {
    const root = fixtureRepo();
    const map = await generateRepoMap(root);
    expect(map.files.map((f) => f.path)).toEqual([
      'src/auth/login.ts',
      'src/auth/session.ts',
      'src/billing/invoice.py',
      'src/main.ts',
    ]);
    const session = map.byPath.get('src/auth/session.ts')!;
    expect(session.symbols).toContainEqual(expect.objectContaining({ name: 'SessionStore', kind: 'class', exported: true }));
    expect(session.symbols).toContainEqual(expect.objectContaining({ name: 'validateSession', kind: 'function', exported: true }));
    expect(session.symbols).toContainEqual(expect.objectContaining({ name: 'SessionToken', kind: 'interface', exported: true }));
    expect(session.importedBy).toEqual(['src/auth/login.ts']);
    const login = map.byPath.get('src/auth/login.ts')!;
    expect(login.imports[0]).toMatchObject({ specifier: './session.ts', resolved: 'src/auth/session.ts' });
    expect(login.imports[0]!.names).toEqual(expect.arrayContaining(['SessionStore', 'validateSession']));
    // Graceful non-TS fallback (regex): Python class + function found.
    const invoice = map.byPath.get('src/billing/invoice.py')!;
    expect(invoice.language).toBe('python');
    expect(invoice.symbols.map((s) => s.name)).toEqual(expect.arrayContaining(['InvoiceBuilder', 'build_invoice']));
    expect(map.stats.files).toBe(4);
    expect(map.stats.resolvedEdges).toBe(2);
    expect(map.stats.exportedSymbols).toBeGreaterThanOrEqual(6);
  });

  test('regex fallback extracts the same core symbols when the TS compiler is not used', async () => {
    const root = fixtureRepo();
    const map = await generateRepoMap(root, { forceRegex: true });
    expect(map.stats.parser).toBe('regex');
    const session = map.byPath.get('src/auth/session.ts')!;
    expect(session.symbols).toContainEqual(expect.objectContaining({ name: 'SessionStore', kind: 'class', exported: true }));
    expect(session.symbols).toContainEqual(expect.objectContaining({ name: 'validateSession', kind: 'function', exported: true }));
    expect(map.byPath.get('src/auth/login.ts')!.imports[0]).toMatchObject({ resolved: 'src/auth/session.ts' });
  });

  test('incremental cache: unchanged files reused, touched-but-identical reused, edited file re-parsed', async () => {
    const root = fixtureRepo();
    const cache = new RepoMapCache();
    const first = await generateRepoMap(root, { cache });
    expect(first.stats.parsed).toBe(4);
    expect(first.stats.reused).toBe(0);

    const second = await generateRepoMap(root, { cache });
    expect(second.stats.parsed).toBe(0);
    expect(second.stats.reused).toBe(4);

    // Touch (mtime moves, content identical) → hash check reuses the parse.
    const touched = join(root, 'src/main.ts');
    const later = new Date(Date.now() + 60_000);
    utimesSync(touched, later, later);
    const third = await generateRepoMap(root, { cache });
    expect(third.stats.parsed).toBe(0);
    expect(third.stats.reused).toBe(4);

    // Real edit → exactly that file re-parses and the new symbol appears.
    writeFileSync(join(root, 'src/auth/session.ts'), 'export function brandNewSymbol(): number { return 7; }\n');
    const fourth = await generateRepoMap(root, { cache });
    expect(fourth.stats.parsed).toBe(1);
    expect(fourth.stats.reused).toBe(3);
    expect(fourth.byPath.get('src/auth/session.ts')!.symbols.map((s) => s.name)).toContain('brandNewSymbol');

    // Deleted file leaves the map and the cache.
    rmSync(join(root, 'src/billing/invoice.py'));
    const fifth = await generateRepoMap(root, { cache });
    expect(fifth.byPath.has('src/billing/invoice.py')).toBe(false);
    expect(cache.records.has('src/billing/invoice.py')).toBe(false);
  });

  test('rendering is size-bounded and honest about truncation', async () => {
    const root = fixtureRepo();
    const map = await generateRepoMap(root);
    const full = renderRepoMap(map, { tokenBudget: 10_000 });
    expect(full).toContain('src/auth/session.ts');
    expect(full).toContain('class SessionStore');
    const tiny = renderRepoMap(map, { tokenBudget: 100 });
    expect(tiny.length).toBeLessThanOrEqual(100 * 4 + 120);
    expect(tiny).toContain('more files not shown');
  });
});

describe('plan localization (Fase 2.4)', () => {
  test('ranks the known target first with explainable reasons, deterministically', async () => {
    const root = fixtureRepo();
    const map = await generateRepoMap(root);
    const hits = localizeTask(map, 'Fix session token validation so expired sessions are rejected');
    expect(hits[0]!.entry.path).toBe('src/auth/session.ts');
    expect(hits[0]!.reasons.join(' ')).toMatch(/session/);
    expect(hits[0]!.matchedSymbols.map((s) => s.name)).toContain('validateSession');
    // Deterministic: same input, byte-identical ranking.
    const again = localizeTask(map, 'Fix session token validation so expired sessions are rejected');
    expect(again.map((h) => [h.entry.path, h.score])).toEqual(hits.map((h) => [h.entry.path, h.score]));
  });

  test('exact symbol and exact path mentions dominate', async () => {
    const root = fixtureRepo();
    const map = await generateRepoMap(root);
    expect(localizeTask(map, 'Change build_invoice to include tax')[0]!.entry.path).toBe('src/billing/invoice.py');
    expect(localizeTask(map, 'Edit src/main.ts entry point')[0]!.entry.path).toBe('src/main.ts');
  });

  test('plan section names exact paths/symbols and orders steps to cite them', async () => {
    const root = fixtureRepo();
    const map = await generateRepoMap(root);
    const section = planLocalizationSection(map, 'Fix session token validation');
    expect(section).toContain('src/auth/session.ts');
    expect(section).toContain('validateSession');
    expect(section).toContain('exact workspace-relative file path');
    expect(section).toContain('candidates, not proof');
  });

  test('Plan mode prompt carries the localization section; Auto mode and repoMap=off do not', async () => {
    const root = fixtureRepo();
    const spec = await interpretTask('Fix session token validation so expired sessions are rejected', { id: 't-repo-map' });
    const plan = await createPlan(spec);
    const planState: TaskState = { ...spec, plan, steps: plan.steps, status: 'active', mode: 'plan', repo_path: root };
    const messages = await new DefaultContextManager({ workspaceRoot: root }).buildMessages(planState, []);
    const joined = messages.map((m) => (typeof m.content === 'string' ? m.content : '')).join('\n');
    expect(joined).toContain('## repo-map');
    expect(joined).toContain('src/auth/session.ts');
    expect(joined).toContain('validateSession');

    const autoState: TaskState = { ...planState, mode: 'auto' };
    const autoJoined = (await new DefaultContextManager({ workspaceRoot: root }).buildMessages(autoState, []))
      .map((m) => (typeof m.content === 'string' ? m.content : '')).join('\n');
    expect(autoJoined).not.toContain('## repo-map');

    const offJoined = (await new DefaultContextManager({ workspaceRoot: root, repoMap: false }).buildMessages(planState, []))
      .map((m) => (typeof m.content === 'string' ? m.content : '')).join('\n');
    expect(offJoined).not.toContain('## repo-map');
  });

  test('settings toggle: DAEDALUS_REPO_MAP / DAEDALUS_REPO_MAP_TOKENS', () => {
    expect(loadSettings({}).context.repoMap).toBe(true);
    expect(loadSettings({}).context.repoMapTokenBudget).toBe(1200);
    expect(loadSettings({ DAEDALUS_REPO_MAP: 'off' }).context.repoMap).toBe(false);
    expect(loadSettings({ DAEDALUS_REPO_MAP_TOKENS: '600' }).context.repoMapTokenBudget).toBe(600);
  });
});
