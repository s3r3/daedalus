import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import {
  EventBus,
  ExecutionHarness,
  TaskStore,
  UserPermissionPolicy,
  evaluatePermission,
  loadUserPermissionRules,
  protectedPathClass,
  runCommandTool,
  shellUsageReason,
  writeFileTool,
  type AgentMode,
  type ApprovalRequestInfo,
} from '../src/index.ts';

let dir: string;
afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });
function tempDir(prefix: string): string { dir = mkdtempSync(join(tmpdir(), prefix)); return dir; }

const decide = (input: Parameters<typeof evaluatePermission>[0]) => evaluatePermission(input).decision;

describe('permission engine — mode × tool-class matrix (Fase 1.4)', () => {
  const cases: Array<[AgentMode, string, Record<string, unknown>, boolean, string]> = [
    // ask: read-only
    ['ask', 'read_file', { path: 'a.ts' }, false, 'auto'],
    ['ask', 'write_file', { path: 'a.ts', content: 'x' }, false, 'deny'],
    ['ask', 'run_command', { command: 'npm', args: ['test'] }, false, 'deny'],
    // plan: read-only + plan documents
    ['plan', 'read_file', { path: 'a.ts' }, false, 'auto'],
    ['plan', 'write_file', { path: '.daedalus/plans/x/plan.md', content: 'x' }, false, 'auto'],
    ['plan', 'write_file', { path: 'src/a.ts', content: 'x' }, false, 'deny'],
    ['plan', 'run_command', { command: 'npm', args: ['test'] }, false, 'deny'],
    // manual: reads free, mutations/commands ask
    ['manual', 'read_file', { path: 'a.ts' }, false, 'auto'],
    ['manual', 'write_file', { path: 'a.ts', content: 'x' }, false, 'ask'],
    ['manual', 'run_command', { command: 'npm', args: ['test'] }, false, 'ask'],
    // auto: edits free, commands gated by auto-approve
    ['auto', 'read_file', { path: 'a.ts' }, false, 'auto'],
    ['auto', 'write_file', { path: 'a.ts', content: 'x' }, false, 'auto'],
    ['auto', 'run_command', { command: 'npm', args: ['test'] }, false, 'ask'],
    ['auto', 'run_command', { command: 'npm', args: ['test'] }, true, 'auto'],
  ];
  test.each(cases)('%s %s autoApprove=%s → %s', (mode, tool, args, autoApprove, expected) => {
    expect(decide({ mode, tool, args, autoApprove })).toBe(expected);
  });
});

describe('permission engine — protected paths', () => {
  test('credential/config writes are denied even in Auto with auto-approve', () => {
    for (const path of ['.env', '.env.local', 'config/.env.production', '.ssh/authorized_keys', '.aws/credentials', 'providers.json', '.daedalus/daemon.json', '.daedalus/mcp.json', '.mcp.json', '.git/config', '.git/hooks/pre-commit']) {
      const result = evaluatePermission({ mode: 'auto', autoApprove: true, tool: 'write_file', args: { path, content: 'x' } });
      expect(result.decision, path).toBe('deny');
      expect(result.details.reason).toContain('protected path');
    }
  });

  test('credential reads ask; env templates and normal files are free', () => {
    expect(decide({ mode: 'auto', autoApprove: true, tool: 'read_file', args: { path: '.env' } })).toBe('ask');
    expect(decide({ mode: 'auto', autoApprove: true, tool: 'write_file', args: { path: '.env.example', content: 'X=' } })).toBe('auto');
    expect(decide({ mode: 'auto', autoApprove: true, tool: 'write_file', args: { path: 'src/env.ts', content: 'x' } })).toBe('auto');
    expect(protectedPathClass('.daedalus/plans/x/plan.md')).toBeUndefined();
    expect(protectedPathClass('.daedalus/documents/active.json')).toBeUndefined();
  });

  test('.github/workflows writes ask even in Auto; reads stay free', () => {
    expect(decide({ mode: 'auto', autoApprove: true, tool: 'write_file', args: { path: '.github/workflows/ci.yml', content: 'x' } })).toBe('ask');
    expect(decide({ mode: 'auto', autoApprove: true, tool: 'read_file', args: { path: '.github/workflows/ci.yml' } })).toBe('auto');
  });

  test('run_command referencing a protected path asks, auto-approve does not bypass', () => {
    const result = evaluatePermission({ mode: 'auto', autoApprove: true, tool: 'run_command', args: { command: 'cat', args: ['.env'] } });
    expect(result.decision).toBe('ask');
    expect(result.details.escalated).toBe(true);
    expect(result.details.touchedPaths).toContain('.env');
    expect(decide({ mode: 'auto', autoApprove: true, tool: 'run_command', args: { command: 'git', args: ['config', 'user.email', 'a@b.c'] } })).toBe('ask');
  });

  test('allow rules cannot override a protected-path deny', () => {
    expect(decide({
      mode: 'auto', autoApprove: true, tool: 'write_file', args: { path: '.env', content: 'x' },
      userRules: { allow: ['write_file'], ask: [], deny: [] },
      toolRules: { allow: ['*'], ask: [], deny: [] },
    })).toBe('deny');
  });
});

describe('permission engine — shell escalation', () => {
  test('shell shapes ask in Auto even with auto-approve', () => {
    const shellCalls: Array<[string, string[]]> = [
      ['npm', ['run', 'build', '&&', 'npm', 'test']],
      ['cat', ['a.txt', '|', 'grep', 'x']],
      ['echo', ['hi', '>', 'out.txt']],
      ['echo', ['$(whoami)']],
      ['sh', ['-c', 'echo hi']],
    ];
    for (const [command, args] of shellCalls) {
      const result = evaluatePermission({ mode: 'auto', autoApprove: true, tool: 'run_command', args: { command, args } });
      expect(result.decision, `${command} ${args.join(' ')}`).toBe('ask');
      expect(result.details.escalated).toBe(true);
      expect(result.details.argv).toEqual([command, ...args]);
    }
  });

  test('plain argv commands and metachars inside one argument do not escalate', () => {
    expect(shellUsageReason('grep', ['foo|bar', 'src/'])).toBeUndefined();
    expect(shellUsageReason('git', ['commit', '-m', 'fix; polish'])).toBeUndefined();
    expect(decide({ mode: 'auto', autoApprove: true, tool: 'run_command', args: { command: 'npm', args: ['test'] } })).toBe('auto');
    expect(decide({ mode: 'auto', autoApprove: true, tool: 'run_command', args: { command: 'npx', args: ['create-next-app', 'app'] } })).toBe('auto');
    // Inline interpreter code is an ordinary argv command under the matrix.
    expect(decide({ mode: 'auto', autoApprove: true, tool: 'run_command', args: { command: 'node', args: ['-e', 'console.log(1)'] } })).toBe('auto');
    expect(decide({ mode: 'auto', autoApprove: false, tool: 'run_command', args: { command: 'node', args: ['-e', 'console.log(1)'] } })).toBe('ask');
  });
});

describe('permission engine — structured rules and precedence', () => {
  test('deny beats allow across scopes', () => {
    expect(decide({
      mode: 'auto', autoApprove: true, tool: 'run_command', args: { command: 'npm', args: ['test'] },
      userRules: { allow: [{ tool: 'run_command', command: ['npm'] }], ask: [], deny: [{ tool: 'run_command', command: ['npm', 'test'] }] },
    })).toBe('deny');
    expect(decide({
      mode: 'manual', tool: 'write_file', args: { path: 'src/a.ts', content: 'x' },
      toolRules: { allow: ['write_file'], ask: [], deny: ['write_file'] },
    })).toBe('deny');
  });

  test('structured command/path/domain matching', () => {
    const rules = {
      allow: [{ tool: 'run_command', command: ['npm', 'test'] }, { tool: 'write_file', path: 'docs/**' }],
      ask: [{ tool: 'fetch_url', domain: '*.example.com' }],
      deny: [{ tool: 'run_command', command: ['docker'] }],
    };
    expect(decide({ mode: 'manual', tool: 'run_command', args: { command: 'npm', args: ['test', '--', '--watch'] }, userRules: rules })).toBe('auto');
    expect(decide({ mode: 'manual', tool: 'run_command', args: { command: 'npm', args: ['install'] }, userRules: rules })).toBe('ask');
    expect(decide({ mode: 'manual', tool: 'write_file', args: { path: 'docs/guide/intro.md', content: 'x' }, userRules: rules })).toBe('auto');
    expect(decide({ mode: 'manual', tool: 'write_file', args: { path: 'src/a.ts', content: 'x' }, userRules: rules })).toBe('ask');
    expect(decide({ mode: 'auto', autoApprove: true, tool: 'fetch_url', args: { url: 'https://api.example.com/x' }, userRules: rules })).toBe('ask');
    expect(decide({ mode: 'auto', autoApprove: true, tool: 'run_command', args: { command: 'docker', args: ['ps'] }, userRules: rules })).toBe('deny');
  });

  test('ask escalation beats allow rules; allow downgrades only the mode baseline', () => {
    expect(decide({
      mode: 'auto', autoApprove: true, tool: 'run_command', args: { command: 'npm', args: ['test', '&&', 'echo', 'ok'] },
      userRules: { allow: ['run_command'], ask: [], deny: [] },
    })).toBe('ask');
    expect(decide({
      mode: 'manual', tool: 'write_file', args: { path: 'a.ts', content: 'x' },
      toolRules: { allow: ['write_file'], ask: [], deny: [] },
    })).toBe('auto');
  });

  test('details carry argv, cwd, touched paths, domain, reason', () => {
    const result = evaluatePermission({
      mode: 'manual', tool: 'run_command',
      args: { command: 'npm', args: ['test'], cwd: 'packages/web' },
    });
    expect(result.details.argv).toEqual(['npm', 'test']);
    expect(result.details.cwd).toBe('packages/web');
    expect(result.details.reason).toContain('manual mode');
    const fetchResult = evaluatePermission({ mode: 'auto', tool: 'fetch_url', args: { url: 'https://docs.example.com/page' } });
    expect(fetchResult.details.domain).toBe('docs.example.com');
  });
});

describe('user policy file — user directory only', () => {
  test('policy inside the workspace is ignored; same file outside is loaded', () => {
    const root = tempDir('daedalus-perm-ws-');
    const inside = join(root, '.daedalus', 'permissions.json');
    mkdirSync(join(root, '.daedalus'), { recursive: true });
    writeFileSync(inside, JSON.stringify({ allow: ['*'], ask: [], deny: [] }));
    expect(loadUserPermissionRules({ workspaceRoot: root, filePath: inside })).toBeUndefined();

    const home = tempDir('daedalus-perm-home-');
    const outside = join(home, '.daedalus', 'permissions.json');
    mkdirSync(join(home, '.daedalus'), { recursive: true });
    writeFileSync(outside, JSON.stringify({ allow: [], ask: [], deny: [{ tool: 'run_command', command: ['docker'] }] }));
    const rules = loadUserPermissionRules({ workspaceRoot: root, homeDir: home });
    expect(rules?.deny).toEqual([{ tool: 'run_command', command: ['docker'] }]);
  });

  test('invalid policy file yields no rules instead of widening permissions', () => {
    const home = tempDir('daedalus-perm-bad-');
    mkdirSync(join(home, '.daedalus'), { recursive: true });
    writeFileSync(join(home, '.daedalus', 'permissions.json'), '{not json');
    expect(loadUserPermissionRules({ homeDir: home })).toBeUndefined();
  });
});

describe('permission engine — harness enforcement', () => {
  const call = (tool: string, args: unknown, id = 'c1') => ({ id, task_id: 't1', turn_id: 'u1', tool, args, started_at: new Date().toISOString() });

  function harnessWith(mode: AgentMode, autoApprove: boolean, approval?: (info: ApprovalRequestInfo) => Promise<{ decision: 'grant' | 'deny'; remember?: boolean }>) {
    const root = tempDir('daedalus-perm-harness-');
    const bus = new EventBus();
    const store = new TaskStore(root);
    const h = new ExecutionHarness({
      policyFor: (key, tool, toolCall) => evaluatePermission({
        mode, autoApprove, tool: tool.name,
        args: (toolCall.args ?? {}) as Record<string, unknown>, action: key.action, workspaceRoot: root,
      }),
    }, { bus, store });
    if (approval) h.setApprovalCallback(approval as never);
    return { h, root };
  }

  test('protected write in Auto is denied by the harness without prompting', async () => {
    let prompted = false;
    const { h, root } = harnessWith('auto', true, async () => { prompted = true; return { decision: 'grant' }; });
    const result = await h.execute(call('write_file', { path: '.env', content: 'SECRET=1' }), writeFileTool, { workspaceRoot: root, taskId: 't1' });
    expect(result.status).toBe('denied');
    expect(result.output).toContain('protected path');
    expect(prompted).toBe(false);
  });

  test('shell command in Auto asks; approval info carries argv/cwd/reason', async () => {
    let requested: ApprovalRequestInfo | undefined;
    const { h, root } = harnessWith('auto', true, async (info) => { requested = info; return { decision: 'deny' }; });
    const result = await h.execute(
      call('run_command', { command: 'echo', args: ['hi', '|', 'cat'], cwd: '.' }),
      runCommandTool,
      { workspaceRoot: root, taskId: 't1' },
    );
    expect(result.status).toBe('denied');
    expect(requested?.details?.argv).toEqual(['echo', 'hi', '|', 'cat']);
    expect(requested?.details?.cwd).toBe('.');
    expect(requested?.details?.reason).toContain('shell usage');
    expect(requested?.details?.escalated).toBe(true);
  });

  test('remembered grant does not bypass an escalated ask', async () => {
    let prompts = 0;
    const { h, root } = harnessWith('manual', false, async () => { prompts++; return { decision: 'grant', remember: true }; });
    // Baseline manual ask, granted + remembered (pattern: run_command "echo").
    const first = await h.execute(call('run_command', { command: 'echo', args: ['hi'] }, 'c1'), runCommandTool, { workspaceRoot: root, taskId: 't1' });
    expect(first.status).toBe('ok');
    expect(prompts).toBe(1);
    // Same command prefix but shell usage: escalation must prompt again.
    const second = await h.execute(call('run_command', { command: 'echo', args: ['hi', '|', 'cat'] }, 'c2'), runCommandTool, { workspaceRoot: root, taskId: 't1' });
    expect(prompts).toBe(2);
    expect(second.status).not.toBe('denied');
  });
});

describe('user policy hot-reload (no daemon restart)', () => {
  let tick = 0;
  function writePolicy(file: string, content: string): void {
    writeFileSync(file, content);
    // Bump mtime deterministically: same-millisecond rewrites must
    // still register as a new file state.
    tick += 2;
    const when = new Date(Date.now() + tick * 1000);
    utimesSync(file, when, when);
  }
  const writeDecision = (policy: UserPermissionPolicy) =>
    decide({ mode: 'auto', autoApprove: true, tool: 'write_file', args: { path: 'src/a.ts', content: 'x' }, userRules: policy.rules() });

  test('edits take effect on the next evaluation in the same process', () => {
    const home = tempDir('daedalus-perm-hot-');
    mkdirSync(join(home, '.daedalus'), { recursive: true });
    const file = join(home, '.daedalus', 'permissions.json');
    const policy = new UserPermissionPolicy({ homeDir: home });

    // No file yet: mode baseline (Auto edit = auto).
    expect(writeDecision(policy)).toBe('auto');
    // File created after start with a deny: next evaluation denies.
    writePolicy(file, JSON.stringify({ allow: [], ask: [], deny: ['write_file'] }));
    expect(writeDecision(policy)).toBe('deny');
    // Rule removed (valid empty lists): allowed again, no restart.
    writePolicy(file, JSON.stringify({ allow: [], ask: [], deny: [] }));
    expect(writeDecision(policy)).toBe('auto');
    // Deny added again, then file deleted: rules clear.
    writePolicy(file, JSON.stringify({ allow: [], ask: [], deny: ['write_file'] }));
    expect(writeDecision(policy)).toBe('deny');
    rmSync(file);
    expect(writeDecision(policy)).toBe('auto');
  });

  test('corrupt file keeps the last good rules and reports once; fixing resumes reload', () => {
    const home = tempDir('daedalus-perm-corrupt-');
    mkdirSync(join(home, '.daedalus'), { recursive: true });
    const file = join(home, '.daedalus', 'permissions.json');
    const errors: string[] = [];
    const policy = new UserPermissionPolicy({ homeDir: home, onError: (m) => errors.push(m) });

    writePolicy(file, JSON.stringify({ allow: [], ask: [], deny: ['write_file'] }));
    expect(writeDecision(policy)).toBe('deny');

    // Corrupt edit: last good (deny) stays, never silently allow-all.
    writePolicy(file, '{not json');
    expect(writeDecision(policy)).toBe('deny');
    expect(writeDecision(policy)).toBe('deny');
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('keeping the last good rules');

    // Invalid shape is corruption too.
    writePolicy(file, JSON.stringify({ deny: 'write_file' }));
    expect(writeDecision(policy)).toBe('deny');
    expect(errors).toHaveLength(2);

    // Fixed file: reload resumes.
    writePolicy(file, JSON.stringify({ allow: [], ask: [], deny: [] }));
    expect(writeDecision(policy)).toBe('auto');
  });
});

describe('host seam vs Manual mode (closing Step 4)', () => {
  test('host auto (server approval-type defaults) never downgrades Manual', () => {
    expect(decide({ mode: 'manual', autoApprove: false, tool: 'write_file', args: { path: 'a.ts', content: 'x' }, action: 'write', hostDecision: 'auto' })).toBe('ask');
    expect(decide({ mode: 'manual', autoApprove: false, tool: 'run_command', args: { command: 'npm', args: ['test'] }, action: 'execute', hostDecision: 'auto' })).toBe('ask');
  });
  test('host auto still applies outside Manual; host ask still escalates', () => {
    expect(decide({ mode: 'auto', autoApprove: false, tool: 'run_command', args: { command: 'npm', args: ['test'] }, action: 'execute', hostDecision: 'auto' })).toBe('auto');
    expect(decide({ mode: 'auto', autoApprove: true, tool: 'write_file', args: { path: 'a.ts', content: 'x' }, action: 'write', hostDecision: 'ask' })).toBe('ask');
  });
});
