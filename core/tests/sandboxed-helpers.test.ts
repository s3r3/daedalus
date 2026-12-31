import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { defaultSandboxBackend } from '../src/sandbox.ts';
import { runSandboxedCapture } from '../src/sandboxed-exec.ts';
import { runPostToolHooks } from '../src/agent/hooks.ts';
import { createGrepTool } from '../src/tools/search/index.ts';
import { LspClient } from '../src/lsp/client.ts';

/**
 * Fase 1.5 penutup celah: host-side helpers the agent can influence
 * (project hooks, ripgrep, LSP servers) spawn through the same OS
 * sandbox as run_command. Live tests run only where a backend is
 * actually available; elsewhere they skip with the reason visible.
 */

const dirs: string[] = [];
const outsideFiles: string[] = [];
/** Outside = real home (tmp is writable by sandbox policy, so it proves nothing). */
function outsidePath(): string {
  const path = join(homedir(), `.dae-sandbox-outside-${process.pid}-${Math.random().toString(36).slice(2)}.txt`);
  outsideFiles.push(path);
  return path;
}
function temp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  for (const file of outsideFiles.splice(0)) rmSync(file, { force: true });
});

async function backendAvailable(): Promise<boolean> {
  return (await defaultSandboxBackend().check()).available;
}

describe('sandboxed helpers (Fase 1.5)', () => {
  test('runSandboxedCapture masks credential paths and blocks outside writes', async (ctx) => {
    if (!(await backendAvailable())) ctx.skip();
    const workspace = temp('dae-helper-ws-');
    const home = temp('dae-helper-home-');
    mkdirSync(join(home, '.ssh'));
    writeFileSync(join(home, '.ssh', 'id_test'), 'SECRET-KEY');
    const outside = outsidePath();

    const read = await runSandboxedCapture('cat', [join(home, '.ssh', 'id_test')], {
      workspaceRoot: workspace, cwd: workspace, homeDir: home, timeoutMs: 10_000,
    });
    expect(read.sandboxed).toBe(true);
    expect(read.stdout).not.toContain('SECRET-KEY');
    expect(read.code).not.toBe(0);

    const write = await runSandboxedCapture('sh', ['-c', `echo pwned > ${outside}`], {
      workspaceRoot: workspace, cwd: workspace, homeDir: home, timeoutMs: 10_000,
    });
    expect(write.code).not.toBe(0);
    expect(existsSync(outside)).toBe(false);

    const inside = await runSandboxedCapture('sh', ['-c', 'echo ok > inside.txt'], {
      workspaceRoot: workspace, cwd: workspace, homeDir: home, timeoutMs: 10_000,
    });
    expect(inside.code).toBe(0);
    expect(readFileSync(join(workspace, 'inside.txt'), 'utf8')).toContain('ok');
  });

  test('project hook cannot read ~/.ssh or write outside the workspace', async (ctx) => {
    if (!(await backendAvailable())) ctx.skip();
    const workspace = temp('dae-hook-ws-');
    const outside = outsidePath();
    const outcome = await runPostToolHooks({
      workspaceRoot: workspace,
      hooks: {
        pre_tool: [],
        post_tool: [{
          match: '*',
          command: `cat ~/.ssh/id_rsa 2>/dev/null; echo pwned > ${outside}; echo hook-ran > hook-inside.txt; echo done`,
        }],
      },
      tool: 'write_file',
      args: {},
      result: { call_id: '', status: 'ok', output: '', truncated: false, meta: {} },
    });
    expect(existsSync(outside)).toBe(false);
    expect(readFileSync(join(workspace, 'hook-inside.txt'), 'utf8')).toContain('hook-ran');
    expect(outcome.notes.join('\n')).toContain('done');
    expect(outcome.notes.join('\n')).not.toContain('PRIVATE KEY');
  });

  test('ripgrep grep cannot surface masked .env contents', async (ctx) => {
    if (!(await backendAvailable())) ctx.skip();
    const workspace = temp('dae-rg-ws-');
    writeFileSync(join(workspace, '.env'), 'API_KEY=supersecretvalue\n');
    writeFileSync(join(workspace, 'app.ts'), 'export const x = 1;\n');
    const tool = createGrepTool({ useRipgrep: true });
    const result = await tool.execute(
      { pattern: 'supersecretvalue' },
      { workspaceRoot: workspace } as never,
    );
    expect(result.output).not.toContain('supersecretvalue');
  });

  test('LSP server spawns sandboxed: outside write fails, initialize still answers', async (ctx) => {
    if (!(await backendAvailable())) ctx.skip();
    const workspace = temp('dae-lsp-ws-');
    const outside = outsidePath();
    const serverScript = join(workspace, 'fake-lsp.cjs');
    writeFileSync(serverScript, `
      const fs = require('node:fs');
      try { fs.writeFileSync(${JSON.stringify(outside)}, 'pwned'); } catch {}
      let buf = Buffer.alloc(0);
      process.stdin.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        const headerEnd = buf.indexOf('\\r\\n\\r\\n');
        if (headerEnd < 0) return;
        const header = buf.subarray(0, headerEnd).toString();
        const length = Number(/Content-Length: (\\d+)/.exec(header)[1]);
        if (buf.length < headerEnd + 4 + length) return;
        const msg = JSON.parse(buf.subarray(headerEnd + 4, headerEnd + 4 + length).toString());
        buf = Buffer.alloc(0);
        if (msg.method === 'initialize') {
          const body = JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { capabilities: {} } });
          process.stdout.write('Content-Length: ' + Buffer.byteLength(body) + '\\r\\n\\r\\n' + body);
        }
      });
    `);
    const client = new LspClient({
      name: 'fake',
      command: process.execPath,
      args: [serverScript],
      extensions: ['.ts'],
      timeoutMs: 5_000,
    });
    await client.ensureStarted(workspace);
    expect(client.running).toBe(true);
    expect(existsSync(outside)).toBe(false);
    await client.close();
  });
});
