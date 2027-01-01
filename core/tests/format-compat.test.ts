import { afterEach, describe, expect, test } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  loadHooksConfig,
  loadProjectRules,
  loadSkills,
  resolveSkillSearchDirs,
  runPostToolHooks,
  runPreToolHooks,
  translateClaudeMatcher,
} from '../src/index.ts';

const dirs: string[] = [];
function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'daedalus-compat-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('Fase 3.4 Claude Code skills format', () => {
  test('workspace .claude/skills loads; .daedalus/skills shadows same name', async () => {
    const workspace = temp();
    mkdirSync(join(workspace, '.claude', 'skills', 'greet'), { recursive: true });
    writeFileSync(join(workspace, '.claude', 'skills', 'greet', 'SKILL.md'),
      '---\nname: greet\ndescription: "Claude greet skill"\nallowed-tools: Read\n---\nSay hello from Claude skill.\n');
    mkdirSync(join(workspace, '.claude', 'skills', 'shared'), { recursive: true });
    writeFileSync(join(workspace, '.claude', 'skills', 'shared', 'SKILL.md'),
      '---\nname: shared\ndescription: claude copy\n---\nclaude body\n');
    mkdirSync(join(workspace, '.daedalus', 'skills', 'shared'), { recursive: true });
    writeFileSync(join(workspace, '.daedalus', 'skills', 'shared', 'SKILL.md'),
      '---\nname: shared\ndescription: daedalus copy\n---\ndaedalus body\n');

    const dirsResolved = resolveSkillSearchDirs(workspace, { homeDir: join(workspace, 'no-home'), env: {} });
    expect(dirsResolved[1]).toMatchObject({ origin: 'claude' });
    const registry = await loadSkills(dirsResolved);
    expect(registry.get('greet')).toMatchObject({ origin: 'claude', description: 'Claude greet skill' });
    expect(registry.get('shared')).toMatchObject({ origin: 'workspace', description: 'daedalus copy' });
  });
});

describe('Fase 3.4 Claude Code hooks format', () => {
  test('matcher translation maps Claude tool names', () => {
    expect(translateClaudeMatcher('Bash')).toBe('run_command');
    expect(translateClaudeMatcher('Edit|Write')).toBe('edit_file|write_file');
    expect(translateClaudeMatcher('.*')).toBe('*');
    expect(translateClaudeMatcher(undefined)).toBe('*');
  });

  test('.claude/settings.json PreToolUse exit-2 blocks with stdin JSON payload', async () => {
    const workspace = temp();
    mkdirSync(join(workspace, '.claude'), { recursive: true });
    writeFileSync(join(workspace, '.claude', 'settings.json'), JSON.stringify({
      hooks: {
        PreToolUse: [{
          matcher: 'Bash',
          hooks: [{ type: 'command', command: 'cat > hook-input.json; echo "no shell today" >&2; exit 2' }],
        }],
        PostToolUse: [{
          matcher: 'Write',
          hooks: [{ type: 'command', command: 'cat >/dev/null; echo \'{"hookSpecificOutput":{"hookEventName":"PostToolUse","additionalContext":"claude post note"}}\'' }],
        }],
      },
    }));
    const { hooks, warning } = await loadHooksConfig(workspace);
    expect(warning).toBeUndefined();
    expect(hooks.pre_tool).toHaveLength(1);
    expect(hooks.pre_tool[0]).toMatchObject({ match: 'run_command', format: 'claude' });

    const blocked = await runPreToolHooks({ workspaceRoot: workspace, hooks, tool: 'run_command', args: { command: 'ls' } });
    expect(blocked.blocked).toBe(true);
    expect(blocked.reason).toContain('no shell today');

    const allowed = await runPreToolHooks({ workspaceRoot: workspace, hooks, tool: 'read_file', args: { path: 'x' } });
    expect(allowed.blocked).toBe(false);

    const post = await runPostToolHooks({
      workspaceRoot: workspace, hooks, tool: 'write_file', args: { path: 'a.txt' },
      result: { call_id: '1', status: 'ok', output: 'written', truncated: false },
    });
    expect(post.notes).toEqual(['claude post note']);
  });

  test('decision JSON blocks; non-command hook types are skipped with warning', async () => {
    const workspace = temp();
    mkdirSync(join(workspace, '.claude'), { recursive: true });
    writeFileSync(join(workspace, '.claude', 'settings.local.json'), JSON.stringify({
      hooks: {
        PreToolUse: [{
          matcher: 'Edit',
          hooks: [
            { type: 'prompt', prompt: 'check this' },
            { type: 'command', command: 'cat >/dev/null; echo \'{"decision":"block","reason":"frozen file"}\'' },
          ],
        }],
      },
    }));
    const { hooks, warning } = await loadHooksConfig(workspace);
    expect(warning).toContain('not supported');
    const blocked = await runPreToolHooks({ workspaceRoot: workspace, hooks, tool: 'edit_file', args: {} });
    expect(blocked).toMatchObject({ blocked: true, reason: 'frozen file' });
  });
});

describe('Fase 3.4 nested AGENTS.md precedence', () => {
  test('root, then shallow, then deep; CLAUDE.md honoured; node_modules skipped', async () => {
    const workspace = temp();
    writeFileSync(join(workspace, 'AGENTS.md'), 'root rule');
    writeFileSync(join(workspace, 'CLAUDE.md'), 'root claude rule');
    mkdirSync(join(workspace, 'packages', 'api', 'src'), { recursive: true });
    writeFileSync(join(workspace, 'packages', 'AGENTS.md'), 'packages rule');
    writeFileSync(join(workspace, 'packages', 'api', 'CLAUDE.md'), 'api rule');
    writeFileSync(join(workspace, 'packages', 'api', 'src', 'AGENTS.md'), 'src rule');
    mkdirSync(join(workspace, 'node_modules', 'dep'), { recursive: true });
    writeFileSync(join(workspace, 'node_modules', 'dep', 'AGENTS.md'), 'dep rule must not load');

    const rules = await loadProjectRules(workspace);
    expect(rules.files).toEqual([
      'AGENTS.md',
      'CLAUDE.md',
      'packages/AGENTS.md',
      'packages/api/CLAUDE.md',
      'packages/api/src/AGENTS.md',
    ]);
    // Deeper (more specific) rules appear later = win on conflict.
    expect(rules.text.indexOf('root rule')).toBeLessThan(rules.text.indexOf('packages rule'));
    expect(rules.text.indexOf('packages rule')).toBeLessThan(rules.text.indexOf('src rule'));
    expect(rules.text).not.toContain('dep rule');
    expect(rules.text).toContain('overrides shallower rules');
  });
});
