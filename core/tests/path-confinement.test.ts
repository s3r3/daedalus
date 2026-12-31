import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, test } from 'vitest';
import {
  TaskStore,
  classifyWorkspacePath,
  createGrepTool,
  globTool,
  listDirTool,
  loadMcpConfig,
  readConfinedFile,
  readFileTool,
  resolveConfinedPathSync,
  validateMcpPathArguments,
  writeConfinedFile,
  writeFileTool,
} from '../src/index.ts';

type Fixture = {
  base: string;
  workspace: string;
  workspaceLink: string;
  outside: string;
  secretFile: string;
};

const fixtures: string[] = [];

function makeFixture(): Fixture {
  const base = mkdtempSync(join(tmpdir(), 'daedalus-confinement-'));
  fixtures.push(base);
  const workspace = join(base, 'workspace');
  const outside = join(base, 'outside');
  mkdirSync(join(workspace, 'real'), { recursive: true });
  mkdirSync(join(outside, 'secret-dir'), { recursive: true });
  writeFileSync(join(workspace, 'normal.txt'), 'normal needle\n', 'utf8');
  writeFileSync(join(workspace, 'real', 'inside.txt'), 'inside needle\n', 'utf8');
  const secretFile = join(outside, 'secret.txt');
  writeFileSync(secretFile, 'outside secret needle\n', 'utf8');
  writeFileSync(join(outside, 'secret-dir', 'hidden.txt'), 'hidden outside needle\n', 'utf8');

  symlinkSync(secretFile, join(workspace, 'escape-file'));
  symlinkSync(join(outside, 'secret-dir'), join(workspace, 'escape-dir'), 'dir');
  symlinkSync(secretFile, join(workspace, 'chain-2'));
  symlinkSync('chain-2', join(workspace, 'chain-1'));
  symlinkSync(join(outside, 'not-created.txt'), join(workspace, 'broken-escape'));
  symlinkSync(join('real', 'inside.txt'), join(workspace, 'inside-link.txt'));
  symlinkSync('real', join(workspace, 'inside-dir-link'), 'dir');

  const workspaceLink = join(base, 'workspace-link');
  symlinkSync(workspace, workspaceLink, 'dir');
  return { base, workspace, workspaceLink, outside, secretFile };
}

afterEach(() => {
  for (const fixture of fixtures.splice(0)) rmSync(fixture, { recursive: true, force: true });
});

describe('workspace path classification (Fase 1.3)', () => {
  test('classifies relative, absolute, drive, UNC, and invalid spellings without touching disk', () => {
    expect(classifyWorkspacePath('src/index.ts')).toBe('relative');
    expect(classifyWorkspacePath('/tmp/workspace/file.txt')).toBe('absolute');
    expect(classifyWorkspacePath('C:\\Users\\farid\\secret.txt')).toBe('windows-drive');
    expect(classifyWorkspacePath('\\\\server\\share\\secret.txt')).toBe('unc');
    expect(classifyWorkspacePath('//server/share/secret.txt')).toBe('unc');
    expect(classifyWorkspacePath('bad\0path')).toBe('invalid');
  });
});

describe('shared confinement helper (Fase 1.3)', () => {
  test('rejects traversal, absolute outside, UNC/drive spellings, and every escaping symlink shape', () => {
    const { workspace, secretFile } = makeFixture();
    for (const target of [
      '../outside/secret.txt',
      secretFile,
      '\\\\server\\share\\secret.txt',
      '//server/share/secret.txt',
      'C:\\Users\\farid\\secret.txt',
      'escape-file',
      'escape-dir',
      'escape-dir/hidden.txt',
      'chain-1',
      'broken-escape',
    ]) {
      expect(() => resolveConfinedPathSync(workspace, target), target).toThrow(/escapes workspace root/);
    }
    expect(() => resolveConfinedPathSync(workspace, 'escape-file', { finalSymlink: 'preserve' }))
      .toThrow(/escapes workspace root/);
  });

  test('allows a symlinked workspace root, in-workspace symlinks, ..data, and new nested paths', async () => {
    const { workspace, workspaceLink } = makeFixture();
    const realWorkspace = realpathSync(workspace);

    expect(resolveConfinedPathSync(workspaceLink, 'inside-link.txt'))
      .toBe(join(realWorkspace, 'real', 'inside.txt'));
    expect(resolveConfinedPathSync(workspace, 'inside-link.txt', { finalSymlink: 'preserve' }))
      .toBe(join(realWorkspace, 'inside-link.txt'));
    expect((await readConfinedFile(workspaceLink, 'normal.txt')).toString('utf8')).toBe('normal needle\n');

    await writeConfinedFile(workspace, '..data', 'dotdata\n', { encoding: 'utf8' });
    expect(readFileSync(join(workspace, '..data'), 'utf8')).toBe('dotdata\n');

    const nested = await writeConfinedFile(workspace, 'new/deep/file.txt', 'nested\n', { encoding: 'utf8' });
    expect(nested).toBe(join(realWorkspace, 'new', 'deep', 'file.txt'));
    expect(readFileSync(join(workspace, 'new', 'deep', 'file.txt'), 'utf8')).toBe('nested\n');
  });
});

describe('filesystem and search tools (Fase 1.3)', () => {
  test('read/write/list reject escaping symlinks without leaking or modifying outside content', async () => {
    const { workspace, secretFile } = makeFixture();

    const read = await readFileTool.execute({ path: 'escape-file' }, { workspaceRoot: workspace });
    expect(read.status).toBe('error');
    expect(read.output).toContain('escapes workspace root');
    expect(read.output).not.toContain('outside secret needle');

    const write = await writeFileTool.execute(
      { path: 'escape-file', content: 'overwritten\n' },
      { workspaceRoot: workspace },
    );
    expect(write.status).toBe('error');
    expect(write.output).toContain('escapes workspace root');
    expect(readFileSync(secretFile, 'utf8')).toBe('outside secret needle\n');

    const brokenWrite = await writeFileTool.execute(
      { path: 'broken-escape', content: 'created outside\n' },
      { workspaceRoot: workspace },
    );
    expect(brokenWrite.status).toBe('error');
    expect(existsSync(join(workspace, '..', 'outside', 'not-created.txt'))).toBe(false);

    const listEscape = await listDirTool.execute({ path: 'escape-dir' }, { workspaceRoot: workspace });
    expect(listEscape.status).toBe('error');
    expect(listEscape.output).not.toContain('hidden.txt');

    const listRoot = await listDirTool.execute({ path: '.' }, { workspaceRoot: workspace });
    expect(listRoot.status).toBe('ok');
    expect(listRoot.output).toContain('normal.txt');
    expect(listRoot.output).not.toContain('hidden.txt');
    expect(listRoot.output).not.toContain('outside secret needle');
  });

  test('in-workspace symlink read/write keep working and write updates the real target', async () => {
    const { workspace } = makeFixture();

    const read = await readFileTool.execute({ path: 'inside-dir-link/inside.txt' }, { workspaceRoot: workspace });
    expect(read.status).toBe('ok');
    expect(read.output).toContain('inside needle');

    const write = await writeFileTool.execute(
      { path: 'inside-link.txt', content: 'updated inside\n' },
      { workspaceRoot: workspace },
    );
    expect(write.status).toBe('ok');
    expect(readFileSync(join(workspace, 'real', 'inside.txt'), 'utf8')).toBe('updated inside\n');
    expect(lstatSync(join(workspace, 'inside-link.txt')).isSymbolicLink()).toBe(true);
  });

  test('grep/glob reject an escaping explicit root and do not leak nested symlink content', async () => {
    const { workspace } = makeFixture();
    const grep = createGrepTool({ useRipgrep: false });

    const grepEscape = await grep.execute(
      { pattern: 'needle', path: 'escape-dir' },
      { workspaceRoot: workspace },
    );
    expect(grepEscape.status).toBe('error');
    expect(grepEscape.output).not.toContain('hidden outside needle');

    const grepRoot = await grep.execute({ pattern: 'needle', path: '.' }, { workspaceRoot: workspace });
    expect(grepRoot.status).toBe('ok');
    expect(grepRoot.output).toContain('real/inside.txt');
    expect(grepRoot.output).not.toContain('outside secret needle');
    expect(grepRoot.output).not.toContain('hidden outside needle');
    expect(grepRoot.output).not.toContain('escape-file');

    const grepInsideLink = await grep.execute(
      { pattern: 'inside needle', path: 'inside-dir-link' },
      { workspaceRoot: workspace },
    );
    expect(grepInsideLink.status).toBe('ok');
    expect(grepInsideLink.output).toContain('inside.txt');

    const globEscape = await globTool.execute(
      { pattern: '**/*.txt', path: 'escape-dir' },
      { workspaceRoot: workspace },
    );
    expect(globEscape.status).toBe('error');
    expect(globEscape.output).not.toContain('hidden.txt');

    const globRoot = await globTool.execute(
      { pattern: '**/*.txt', path: '.' },
      { workspaceRoot: workspace },
    );
    expect(globRoot.status).toBe('ok');
    expect(globRoot.output).toContain('real/inside.txt');
    expect(globRoot.output).not.toContain('hidden.txt');
    expect(globRoot.output).not.toContain('escape-file');
  });
});

describe('MCP path confinement (Fase 1.3)', () => {
  test('path arguments reject escapes and allow in-workspace relative, absolute, and file URI paths', () => {
    const { workspace, secretFile } = makeFixture();

    for (const args of [
      { path: '../outside/secret.txt' },
      { path: secretFile },
      { path: 'escape-file' },
      { path: '\\\\server\\share\\secret.txt' },
      { path: 'C:\\Users\\farid\\secret.txt' },
      { path: '~/secret.txt' },
      { nested: { file_path: 'chain-1' } },
      { paths: ['normal.txt', 'escape-dir/hidden.txt'] },
    ]) {
      expect(validateMcpPathArguments(args, workspace), JSON.stringify(args)).toContain('escapes the workspace root');
    }

    expect(validateMcpPathArguments({ path: 'normal.txt' }, workspace)).toBeUndefined();
    expect(validateMcpPathArguments({ path: join(workspace, 'normal.txt') }, workspace)).toBeUndefined();
    expect(validateMcpPathArguments({ uri: pathToFileURL(join(workspace, 'normal.txt')).href }, workspace)).toBeUndefined();
    expect(validateMcpPathArguments({ uri: 'https://example.com/file.txt' }, workspace)).toBeUndefined();
    expect(validateMcpPathArguments({ query: '../not-a-path-argument' }, workspace)).toBeUndefined();
  });

  test('an escaping MCP config symlink is refused instead of supplying servers', async () => {
    const { workspace, outside } = makeFixture();
    mkdirSync(join(workspace, '.daedalus'), { recursive: true });
    writeFileSync(
      join(outside, 'mcp.json'),
      JSON.stringify({ servers: [{ name: 'outside', command: 'node' }] }),
      'utf8',
    );
    symlinkSync(join(outside, 'mcp.json'), join(workspace, '.daedalus', 'mcp.json'));

    const loaded = await loadMcpConfig(workspace);
    expect(loaded.servers).toEqual([]);
    expect(loaded.problems.join('\n')).toContain('refused');
    expect(loaded.problems.join('\n')).toContain('escapes the workspace root');
  });
});

describe('checkpoint confinement (Fase 1.3)', () => {
  test('recordBackup refuses an escaping backup path', () => {
    const { base } = makeFixture();
    const store = new TaskStore(join(base, 'home'));
    expect(() => store.recordBackup('task-record-escape', '../evil.txt', 'evil\n')).toThrow(/escapes workspace root/);
    expect(existsSync(join(base, 'home', 'tasks', 'task-record-escape', 'evil.txt'))).toBe(false);
  });

  test('restore refuses an escaping symlink target and leaves the outside file unchanged', () => {
    const { base, workspace, secretFile } = makeFixture();
    const store = new TaskStore(join(base, 'home'));
    store.recordBackup('task-restore-escape', 'escape-file', 'original backup\n');

    expect(() => store.restoreTask('task-restore-escape', workspace)).toThrow(/refusing to restore escape-file/);
    expect(readFileSync(secretFile, 'utf8')).toBe('outside secret needle\n');
  });

  test('restore refuses deleting through an escaping created-entry symlink', () => {
    const { base, workspace, secretFile } = makeFixture();
    const store = new TaskStore(join(base, 'home'));
    store.recordBackup('task-created-escape', 'escape-file', null);

    expect(() => store.restoreTask('task-created-escape', workspace)).toThrow(/refusing to restore escape-file/);
    expect(lstatSync(join(workspace, 'escape-file')).isSymbolicLink()).toBe(true);
    expect(readFileSync(secretFile, 'utf8')).toBe('outside secret needle\n');
  });
});
