import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import {
  createGitCheckpoint, deleteGitCheckpoint, listGitCheckpoints, restoreGitCheckpoint,
} from '../src/git-checkpoint.ts';
import { createTaskWorktree, removeTaskWorktree, worktreeChangedFiles } from '../src/worktree.ts';

let root: string;
let home: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd, encoding: 'utf8',
    env: { ...process.env, GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@t' },
  });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'dae-ckpt-'));
  home = mkdtempSync(join(tmpdir(), 'dae-home-'));
  git(root, 'init', '-q', '-b', 'main');
  writeFileSync(join(root, 'a.txt'), 'original a\n');
  writeFileSync(join(root, 'b.txt'), 'original b\n');
  writeFileSync(join(root, '.gitignore'), 'ignored.txt\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-qm', 'init');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

describe('git checkpoint hidden refs (Fase 4.1)', () => {
  test('checkpoint lives under refs/daedalus/*, never a user branch, HEAD/index untouched', async () => {
    writeFileSync(join(root, 'a.txt'), 'dirty a\n');
    writeFileSync(join(root, 'untracked.txt'), 'new\n');
    const headBefore = git(root, 'rev-parse', 'HEAD').trim();
    const statusBefore = git(root, 'status', '--porcelain');
    const cp = await createGitCheckpoint({ workspaceRoot: root, taskId: 'task-1', label: 'before edit' });
    expect(cp.ref).toMatch(/^refs\/daedalus\/checkpoints\/task-1\//);
    expect(git(root, 'branch', '--list')).not.toContain('daedalus');
    expect(git(root, 'rev-parse', 'HEAD').trim()).toBe(headBefore);
    // User index untouched: same dirty/untracked state as before.
    expect(git(root, 'status', '--porcelain')).toBe(statusBefore);
    const listed = await listGitCheckpoints(root, 'task-1');
    expect(listed.map((c) => c.id)).toEqual([cp.id]);
    await deleteGitCheckpoint(root, 'task-1', cp.id);
    expect(await listGitCheckpoints(root, 'task-1')).toEqual([]);
  });

  test('file scope restores one file, leaves others, deletes task-created file', async () => {
    const cp = await createGitCheckpoint({ workspaceRoot: root, taskId: 'task-1' });
    writeFileSync(join(root, 'a.txt'), 'changed a\n');
    writeFileSync(join(root, 'b.txt'), 'changed b\n');
    writeFileSync(join(root, 'created.txt'), 'made by task\n');
    const one = await restoreGitCheckpoint({ workspaceRoot: root, taskId: 'task-1', checkpointId: cp.id, scope: 'file', path: 'a.txt' });
    expect(one).toEqual({ restored: ['a.txt'], deleted: [] });
    expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('original a\n');
    expect(readFileSync(join(root, 'b.txt'), 'utf8')).toBe('changed b\n');
    const created = await restoreGitCheckpoint({ workspaceRoot: root, taskId: 'task-1', checkpointId: cp.id, scope: 'file', path: 'created.txt' });
    expect(created.deleted).toEqual(['created.txt']);
    expect(existsSync(join(root, 'created.txt'))).toBe(false);
  });

  test('task scope restores only recorded task paths', async () => {
    const cp = await createGitCheckpoint({ workspaceRoot: root, taskId: 'task-2' });
    writeFileSync(join(root, 'a.txt'), 'task edit\n');
    writeFileSync(join(root, 'b.txt'), 'user edit after\n');
    writeFileSync(join(root, 'task-new.txt'), 'task created\n');
    const result = await restoreGitCheckpoint({
      workspaceRoot: root, taskId: 'task-2', checkpointId: cp.id, scope: 'task',
      taskPaths: ['a.txt', 'task-new.txt'],
    });
    expect(result.restored).toEqual(['a.txt']);
    expect(result.deleted).toEqual(['task-new.txt']);
    expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('original a\n');
    // Not a task path: the user's later edit survives a task-scope restore.
    expect(readFileSync(join(root, 'b.txt'), 'utf8')).toBe('user edit after\n');
  });

  test('workspace scope rewinds everything incl. untracked, ignored + .daedalus survive', async () => {
    mkdirSync(join(root, '.daedalus'), { recursive: true });
    writeFileSync(join(root, '.daedalus', 'state.json'), '{}\n');
    const cp = await createGitCheckpoint({ workspaceRoot: root, taskId: 'task-3' });
    writeFileSync(join(root, 'a.txt'), 'changed\n');
    rmSync(join(root, 'b.txt'));
    writeFileSync(join(root, 'extra.txt'), 'extra\n');
    writeFileSync(join(root, 'ignored.txt'), 'ignored\n');
    const result = await restoreGitCheckpoint({ workspaceRoot: root, taskId: 'task-3', checkpointId: cp.id, scope: 'workspace' });
    expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('original a\n');
    expect(readFileSync(join(root, 'b.txt'), 'utf8')).toBe('original b\n');
    expect(existsSync(join(root, 'extra.txt'))).toBe(false);
    expect(result.deleted).toContain('extra.txt');
    expect(existsSync(join(root, 'ignored.txt'))).toBe(true);
    expect(existsSync(join(root, '.daedalus', 'state.json'))).toBe(true);
  });

  test('path traversal and bad ids are refused', async () => {
    const cp = await createGitCheckpoint({ workspaceRoot: root, taskId: 'task-4' });
    await expect(restoreGitCheckpoint({
      workspaceRoot: root, taskId: 'task-4', checkpointId: cp.id, scope: 'file', path: '../escape.txt',
    })).rejects.toThrow(/invalid checkpoint path/);
    await expect(createGitCheckpoint({ workspaceRoot: root, taskId: '../evil' })).rejects.toThrow(/invalid task id/);
    await expect(restoreGitCheckpoint({
      workspaceRoot: root, taskId: 'task-4', checkpointId: 'nope', scope: 'workspace',
    })).rejects.toThrow(/not found/);
  });

  test('parallel task worktrees are isolated from each other and the main tree', async () => {
    const one = await createTaskWorktree({ workspaceRoot: root, daedalusHome: home, taskId: 'aaaaaaaa-1' });
    const two = await createTaskWorktree({ workspaceRoot: root, daedalusHome: home, taskId: 'bbbbbbbb-2' });
    try {
      writeFileSync(join(one.path, 'a.txt'), 'task one\n');
      writeFileSync(join(two.path, 'a.txt'), 'task two\n');
      writeFileSync(join(two.path, 'only-two.txt'), 'two\n');
      expect(readFileSync(join(one.path, 'a.txt'), 'utf8')).toBe('task one\n');
      expect(readFileSync(join(two.path, 'a.txt'), 'utf8')).toBe('task two\n');
      expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('original a\n');
      expect(await worktreeChangedFiles(one.path)).toEqual(['a.txt']);
      expect((await worktreeChangedFiles(two.path)).sort()).toEqual(['a.txt', 'only-two.txt']);
      // A checkpoint taken inside one worktree does not leak into the other.
      const cp = await createGitCheckpoint({ workspaceRoot: one.path, taskId: 'aaaaaaaa-1' });
      writeFileSync(join(one.path, 'a.txt'), 'clobbered\n');
      await restoreGitCheckpoint({ workspaceRoot: one.path, taskId: 'aaaaaaaa-1', checkpointId: cp.id, scope: 'file', path: 'a.txt' });
      expect(readFileSync(join(one.path, 'a.txt'), 'utf8')).toBe('task one\n');
      expect(readFileSync(join(two.path, 'a.txt'), 'utf8')).toBe('task two\n');
    } finally {
      await removeTaskWorktree({ workspaceRoot: root, record: one });
      await removeTaskWorktree({ workspaceRoot: root, record: two });
    }
  });
});
