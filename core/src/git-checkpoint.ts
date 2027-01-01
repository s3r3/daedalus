import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { childEnv } from './secrets.ts';

/**
 * Git checkpoints under hidden refs (Fase 4.1).
 *
 * A checkpoint snapshots the whole working tree (tracked + untracked,
 * .gitignore respected, `.daedalus/` excluded so task state is never
 * rewound) into a commit object stored at
 * `refs/daedalus/checkpoints/<task-id>/<checkpoint-id>`. Hidden refs are
 * not branches: they never appear in `git branch`, never move HEAD, and
 * the snapshot is built through a throwaway index file, so the user's
 * index and working tree are untouched by creating one.
 *
 * Restore scopes:
 * - `file`: one workspace-relative path from the checkpoint (deleted when
 *   the checkpoint does not contain it, i.e. the task created it).
 * - `task`: only the paths the task recorded touching (caller-supplied,
 *   e.g. TaskStore.listBackups); other files keep their current content.
 * - `workspace`: the full tree — every checkpoint file restored, and
 *   non-ignored files created after the checkpoint deleted (`.daedalus/`
 *   always excluded).
 *
 * Host-machinery exception (same as worktree.ts): fixed argv shapes,
 * childEnv(), no shell.
 */

export type GitCheckpoint = {
  /** Checkpoint id (unique within the task). */
  id: string;
  taskId: string;
  /** Full hidden ref, e.g. refs/daedalus/checkpoints/<task>/<id>. */
  ref: string;
  /** Commit sha the ref points at. */
  commit: string;
  created_at: string;
  label?: string;
};

export type RestoreScope = 'file' | 'task' | 'workspace';

export type RestoreResult = { restored: string[]; deleted: string[] };

const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function assertSegment(value: string, what: string): void {
  if (!SAFE_SEGMENT.test(value) || value.includes('..')) {
    throw new Error(`invalid ${what}: ${JSON.stringify(value)}`);
  }
}

/** Workspace-relative path guard: no absolute, no `..`, no leading dash (argv safety). */
export function assertCheckpointPath(path: string): void {
  if (
    path.length === 0 || path.startsWith('/') || path.startsWith('-')
    || path.includes('\0') || path.split('/').includes('..')
    || path === '.daedalus' || path.startsWith('.daedalus/')
  ) {
    throw new Error(`invalid checkpoint path: ${JSON.stringify(path)}`);
  }
}

type GitResult = { code: number; stdout: string; stderr: string };

function runGit(cwd: string, args: string[], extraEnv: Record<string, string> = {}): Promise<GitResult> {
  return new Promise((resolvePromise) => {
    execFile(
      'git', args,
      { cwd, env: { ...childEnv(), ...extraEnv }, maxBuffer: 32 * 1024 * 1024 },
      (error, stdout, stderr) => {
        const code = error
          ? (typeof (error as { code?: unknown }).code === 'number' ? (error as { code: number }).code : 1)
          : 0;
        resolvePromise({ code, stdout: String(stdout), stderr: String(stderr) });
      },
    );
  });
}

async function gitOrThrow(cwd: string, args: string[], context: string, extraEnv?: Record<string, string>): Promise<string> {
  const result = await runGit(cwd, args, extraEnv);
  if (result.code !== 0) {
    throw new Error(`git checkpoint: ${context} failed: ${result.stderr.trim() || result.stdout.trim() || `git exited ${result.code}`}`);
  }
  return result.stdout;
}

async function assertGitWorkTree(workspaceRoot: string): Promise<void> {
  const probe = await runGit(workspaceRoot, ['rev-parse', '--is-inside-work-tree']);
  if (probe.code !== 0 || probe.stdout.trim() !== 'true') {
    throw new Error(`git checkpoint requires a git repository: ${workspaceRoot} is not inside a git work tree.`);
  }
}

export function checkpointRef(taskId: string, checkpointId: string): string {
  assertSegment(taskId, 'task id');
  assertSegment(checkpointId, 'checkpoint id');
  return `refs/daedalus/checkpoints/${taskId}/${checkpointId}`;
}

/** Create a checkpoint of the current working tree under a hidden ref. */
export async function createGitCheckpoint(options: {
  workspaceRoot: string;
  taskId: string;
  label?: string;
  /** Injectable clock/id for deterministic fixtures. */
  now?: Date;
}): Promise<GitCheckpoint> {
  assertSegment(options.taskId, 'task id');
  await assertGitWorkTree(options.workspaceRoot);
  const now = options.now ?? new Date();
  const id = `${now.toISOString().replace(/[^0-9]/g, '').slice(0, 14)}-${Math.random().toString(36).slice(2, 8)}`;
  const ref = checkpointRef(options.taskId, id);
  const scratch = await mkdtemp(join(tmpdir(), 'daedalus-checkpoint-'));
  const indexFile = join(scratch, 'index');
  const env = {
    GIT_INDEX_FILE: indexFile,
    GIT_AUTHOR_NAME: 'Daedalus', GIT_AUTHOR_EMAIL: 'daedalus@localhost',
    GIT_COMMITTER_NAME: 'Daedalus', GIT_COMMITTER_EMAIL: 'daedalus@localhost',
  };
  try {
    await gitOrThrow(options.workspaceRoot, ['add', '-A', '--', '.', ':(exclude).daedalus'], 'staging snapshot', env);
    const tree = (await gitOrThrow(options.workspaceRoot, ['write-tree'], 'writing snapshot tree', env)).trim();
    const head = await runGit(options.workspaceRoot, ['rev-parse', '--verify', 'HEAD']);
    const message = `daedalus checkpoint task=${options.taskId}${options.label ? ` label=${options.label.replace(/[\r\n]/g, ' ')}` : ''}`;
    const commitArgs = ['commit-tree', tree, ...(head.code === 0 ? ['-p', head.stdout.trim()] : []), '-m', message];
    const commit = (await gitOrThrow(options.workspaceRoot, commitArgs, 'committing snapshot', env)).trim();
    await gitOrThrow(options.workspaceRoot, ['update-ref', ref, commit], 'storing hidden ref');
    return { id, taskId: options.taskId, ref, commit, created_at: now.toISOString(), ...(options.label ? { label: options.label } : {}) };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

/** All checkpoints for a task (or every task when taskId omitted), oldest first. */
export async function listGitCheckpoints(workspaceRoot: string, taskId?: string): Promise<GitCheckpoint[]> {
  if (taskId !== undefined) assertSegment(taskId, 'task id');
  const prefix = taskId ? `refs/daedalus/checkpoints/${taskId}` : 'refs/daedalus/checkpoints';
  const out = await gitOrThrow(workspaceRoot, ['for-each-ref', '--format=%(refname) %(objectname) %(creatordate:iso-strict)', prefix], 'listing checkpoints');
  const checkpoints: GitCheckpoint[] = [];
  for (const line of out.split('\n')) {
    if (!line.trim()) continue;
    const [ref, commit, created] = line.split(' ');
    const parts = ref!.split('/');
    checkpoints.push({ id: parts[parts.length - 1]!, taskId: parts[parts.length - 2]!, ref: ref!, commit: commit!, created_at: created ?? '' });
  }
  return checkpoints.sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
}

async function checkpointFiles(workspaceRoot: string, commit: string): Promise<string[]> {
  const out = await gitOrThrow(workspaceRoot, ['ls-tree', '-r', '--name-only', '-z', commit], 'listing checkpoint files');
  return out.split('\0').filter((p) => p.length > 0);
}

async function restorePaths(
  workspaceRoot: string, commit: string, paths: string[],
): Promise<RestoreResult> {
  const inCheckpoint = new Set(await checkpointFiles(workspaceRoot, commit));
  const restored: string[] = [];
  const deleted: string[] = [];
  for (const path of paths) {
    assertCheckpointPath(path);
    if (inCheckpoint.has(path)) {
      // --worktree only: the user's index is not touched.
      await gitOrThrow(workspaceRoot, ['restore', `--source=${commit}`, '--worktree', '--', path], `restoring ${path}`);
      restored.push(path);
    } else {
      await rm(join(workspaceRoot, path), { force: true });
      deleted.push(path);
    }
  }
  return { restored, deleted };
}

/**
 * Restore from a checkpoint at one of three scopes. `file` needs `path`;
 * `task` needs `taskPaths` (the paths the task recorded touching);
 * `workspace` rewinds the whole tree.
 */
export async function restoreGitCheckpoint(options: {
  workspaceRoot: string;
  taskId: string;
  checkpointId: string;
  scope: RestoreScope;
  path?: string;
  taskPaths?: string[];
}): Promise<RestoreResult> {
  await assertGitWorkTree(options.workspaceRoot);
  const ref = checkpointRef(options.taskId, options.checkpointId);
  const resolved = await runGit(options.workspaceRoot, ['rev-parse', '--verify', `${ref}^{commit}`]);
  if (resolved.code !== 0) throw new Error(`git checkpoint not found: ${ref}`);
  const commit = resolved.stdout.trim();

  if (options.scope === 'file') {
    if (!options.path) throw new Error('file-scope restore requires a path');
    return restorePaths(options.workspaceRoot, commit, [options.path]);
  }
  if (options.scope === 'task') {
    if (!options.taskPaths) throw new Error('task-scope restore requires taskPaths');
    return restorePaths(options.workspaceRoot, commit, [...new Set(options.taskPaths)]);
  }
  // workspace scope
  const snapshot = await checkpointFiles(options.workspaceRoot, commit);
  const currentOut = await gitOrThrow(
    options.workspaceRoot,
    ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
    'listing current files',
  );
  const current = currentOut.split('\0').filter((p) => p.length > 0 && p !== '.daedalus' && !p.startsWith('.daedalus/'));
  const snapshotSet = new Set(snapshot);
  const extra = current.filter((p) => !snapshotSet.has(p));
  const { restored } = await restorePaths(options.workspaceRoot, commit, snapshot);
  const deleted: string[] = [];
  for (const path of extra) {
    assertCheckpointPath(path);
    await rm(join(options.workspaceRoot, path), { force: true });
    deleted.push(path);
  }
  return { restored, deleted };
}

/** Delete one checkpoint's hidden ref (the commit becomes gc-eligible). */
export async function deleteGitCheckpoint(workspaceRoot: string, taskId: string, checkpointId: string): Promise<void> {
  await gitOrThrow(workspaceRoot, ['update-ref', '-d', checkpointRef(taskId, checkpointId)], 'deleting checkpoint');
}
