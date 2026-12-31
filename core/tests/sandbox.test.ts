import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import {
  BackgroundJobManager,
  McpManager,
  SandboxUnavailableError,
  defaultSandboxBackend,
  domainAllowed,
  parseSandboxAllowedDomains,
  runCommandTool,
  seatbeltProfile,
  type SandboxBackend,
} from '../src/index.ts';
import { run } from '../src/tools/terminal/index.ts';
import {
  WslBackend,
  parseWslDistros,
  windowsPathToWslPath,
  wslBwrapArgs,
  wslInteropDisabled,
  type WslExecResult,
} from '../src/sandbox.ts';

const dirs: string[] = [];
function temp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  delete process.env.DAEDALUS_SANDBOX;
  delete process.env.DAEDALUS_SANDBOX_ALLOWED_DOMAINS;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const unavailableBackend: SandboxBackend = {
  name: 'unavailable-test',
  async check() {
    return { available: false, reason: 'simulated: no sandbox backend on this machine' };
  },
  async prepare() {
    throw new SandboxUnavailableError('simulated: no sandbox backend on this machine');
  },
};

describe('sandbox policy parsing (Fase 1.5)', () => {
  test('allowed domains parse from the daemon env var; empty means no network', () => {
    expect(parseSandboxAllowedDomains({})).toEqual([]);
    expect(parseSandboxAllowedDomains({ DAEDALUS_SANDBOX_ALLOWED_DOMAINS: ' registry.npmjs.org, *.githubusercontent.com ,bad entry!' }))
      .toEqual(['registry.npmjs.org', '*.githubusercontent.com']);
  });

  test('domain matching: exact, suffix glob, and port pinning', () => {
    expect(domainAllowed('registry.npmjs.org', 443, ['registry.npmjs.org'])).toBe(true);
    expect(domainAllowed('evil-registry.npmjs.org', 443, ['registry.npmjs.org'])).toBe(false);
    expect(domainAllowed('objects.githubusercontent.com', 443, ['*.githubusercontent.com'])).toBe(true);
    expect(domainAllowed('githubusercontent.com', 443, ['*.githubusercontent.com'])).toBe(false);
    expect(domainAllowed('example.com', 8443, ['example.com:8443'])).toBe(true);
    expect(domainAllowed('example.com', 443, ['example.com:8443'])).toBe(false);
    expect(domainAllowed('example.com', 443, [])).toBe(false);
  });

  test('macOS Seatbelt profile masks credentials and only opens the proxy port when allowlisted', () => {
    const home = temp('dae-sandbox-home-');
    mkdirSync(join(home, '.ssh'), { recursive: true });
    const workspace = temp('dae-sandbox-ws-');
    writeFileSync(join(workspace, '.env'), 'SECRET=1');
    const offline = seatbeltProfile({ workspaceRoot: workspace, tmpDir: tmpdir(), homeDir: home, allowedDomains: [] });
    expect(offline).toContain('(deny default)');
    expect(offline).toContain(join(home, '.ssh'));
    expect(offline).toContain(join(workspace, '.env'));
    expect(offline).not.toContain('network-outbound');
    const online = seatbeltProfile({ workspaceRoot: workspace, tmpDir: tmpdir(), homeDir: home, allowedDomains: ['example.com'] });
    expect(online).toContain('network-outbound');
    expect(online).toContain('localhost:3128');
  });
});

describe('sandbox fail-closed (Fase 1.5)', () => {
  test('unavailable backend: Auto and Manual execution are rejected and the command never runs', async () => {
    const workspace = temp('dae-sandbox-ws-');
    const marker = join(workspace, 'marker.txt');
    for (const mode of ['auto', 'manual'] as const) {
      const result = await runCommandTool.execute(
        { command: 'node', args: ['-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`] },
        { workspaceRoot: workspace, mode, sandboxBackend: unavailableBackend },
      );
      expect(result.status).toBe('denied');
      expect(result.output).toContain('OS sandbox unavailable');
      expect(result.output).toContain('NOT run');
      expect(result.meta.reason).toBe('sandbox_unavailable');
      expect(existsSync(marker)).toBe(false);
    }
  });

  test('DAEDALUS_SANDBOX=off opt-out: Auto still rejected, Manual runs with a loud warning', async () => {
    const workspace = temp('dae-sandbox-ws-');
    process.env.DAEDALUS_SANDBOX = 'off';
    const auto = await runCommandTool.execute(
      { command: 'echo', args: ['hi'] },
      { workspaceRoot: workspace, mode: 'auto' },
    );
    expect(auto.status).toBe('denied');
    expect(auto.output).toContain('never applies to Auto');
    const manual = await runCommandTool.execute(
      { command: 'echo', args: ['hi'] },
      { workspaceRoot: workspace, mode: 'manual' },
    );
    expect(manual.status).toBe('ok');
    expect(manual.output).toContain('WARNING: DAEDALUS_SANDBOX=off');
    expect(manual.output).toContain('hi');
    expect(manual.meta.sandboxed).toBe(false);
  });

  test('background job start rejects when the sandbox is unavailable', async () => {
    const workspace = temp('dae-sandbox-ws-');
    const manager = new BackgroundJobManager();
    await expect(manager.start({
      taskId: 't1', command: 'sleep', args: ['1'], cwd: workspace,
      workspaceRoot: workspace, mode: 'auto', sandboxBackend: unavailableBackend,
    })).rejects.toThrow('OS sandbox unavailable');
    expect(manager.list('t1')).toEqual([]);
  });

  test('MCP server does not start when the sandbox is unavailable', async () => {
    const workspace = temp('dae-sandbox-ws-');
    const manager = new McpManager(
      [{ name: 'fake', command: process.execPath, args: ['-e', ''] }],
      { workspaceRoot: workspace, sandboxBackend: unavailableBackend },
    );
    const statuses = await manager.connectAll();
    expect(statuses[0]?.connected).toBe(false);
    expect(statuses[0]?.error).toContain('OS sandbox unavailable');
    await manager.closeAll();
  });
});

describe.skipIf(process.platform !== 'linux')('sandbox live on Linux/bubblewrap (Fase 1.5)', () => {
  test('credentials masked, writes confined to workspace, network off by default', async () => {
    const backend = defaultSandboxBackend();
    const status = await backend.check();
    if (!status.available) throw new Error(`bubblewrap backend unavailable in this VM: ${status.reason}`);

    const home = temp('dae-sandbox-home-');
    mkdirSync(join(home, '.ssh'), { recursive: true });
    writeFileSync(join(home, '.ssh', 'id_test'), 'FAKE-PRIVATE-KEY');
    mkdirSync(join(home, '.daedalus'), { recursive: true });
    writeFileSync(join(home, '.daedalus', 'providers.json'), '{"key":"FAKE-PROVIDER-KEY"}');
    const workspace = temp('dae-sandbox-ws-');
    writeFileSync(join(workspace, '.env'), 'API_KEY=FAKE-ENV-SECRET');
    const sandboxTmp = temp('dae-sandbox-tmp-');
    const opts = { workspaceRoot: workspace, homeDir: home, tmpDir: sandboxTmp, mode: 'auto' as const, timeoutMs: 15_000 };

    const readSsh = await run('cat', [join(home, '.ssh', 'id_test')], workspace, opts);
    expect(readSsh.status).toBe('error');
    expect(readSsh.output).not.toContain('FAKE-PRIVATE-KEY');

    const readProviders = await run('cat', [join(home, '.daedalus', 'providers.json')], workspace, opts);
    expect(readProviders.output).not.toContain('FAKE-PROVIDER-KEY');

    const readEnv = await run('cat', [join(workspace, '.env')], workspace, opts);
    expect(readEnv.output).not.toContain('FAKE-ENV-SECRET');

    const writeInside = await run('node', ['-e', "require('node:fs').writeFileSync('inside.txt', 'ok')"], workspace, opts);
    expect(writeInside.status).toBe('ok');
    expect(readFileSync(join(workspace, 'inside.txt'), 'utf8')).toBe('ok');
    expect(writeInside.meta.sandboxed).toBe(true);
    expect(writeInside.meta.sandbox_backend).toBe('bubblewrap');

    const outsidePath = join(home, 'outside.txt');
    const writeOutside = await run('node', ['-e', `require('node:fs').writeFileSync(${JSON.stringify(outsidePath)}, 'escape')`], workspace, opts);
    expect(writeOutside.status).toBe('error');
    expect(existsSync(outsidePath)).toBe(false);

    const network = await run('node', ['-e', "fetch('https://example.com').then((r) => console.log('status', r.status)).catch((e) => { console.error(e.cause?.code || e.message); process.exit(2); })"], workspace, opts);
    expect(network.status).toBe('error');
    expect(network.output).not.toContain('status 200');
  });

  test('allowlisted domain succeeds through the proxy; unregistered domain is refused', async () => {
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('allowlisted-ok');
    });
    await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
    const address = server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    const workspace = temp('dae-sandbox-ws-');
    const sandboxTmp = temp('dae-sandbox-tmp-');
    process.env.DAEDALUS_CHILD_ENV_ALLOW = 'NODE_USE_ENV_PROXY';
    process.env.NODE_USE_ENV_PROXY = '1';
    try {
      const opts = {
        workspaceRoot: workspace, tmpDir: sandboxTmp, mode: 'auto' as const, timeoutMs: 15_000,
        envNames: ['NODE_USE_ENV_PROXY'],
        sandboxAllowedDomains: [`127.0.0.1:${port}`],
      };
      const allowed = await run('node', ['-e', `fetch('http://127.0.0.1:${port}/').then(async (r) => console.log(r.status, await r.text())).catch((e) => { console.error(e.cause?.code || e.message); process.exit(2); })`], workspace, opts);
      expect(allowed.status).toBe('ok');
      expect(allowed.output).toContain('200 allowlisted-ok');

      const refused = await run('node', ['-e', "const net = require('node:net'); const sock = net.connect(3128, '127.0.0.1', () => sock.write('GET http://example.com/ HTTP/1.1\\r\\nHost: example.com\\r\\nConnection: close\\r\\n\\r\\n')); sock.on('data', (c) => process.stdout.write(c)); sock.on('error', (e) => { console.error(e.code || e.message); process.exit(2); });"], workspace, opts);
      expect(refused.output).not.toContain('Example Domain');
      expect(refused.output).toContain('403');
      expect(refused.output).toContain('not in DAEDALUS_SANDBOX_ALLOWED_DOMAINS');
    } finally {
      delete process.env.DAEDALUS_CHILD_ENV_ALLOW;
      delete process.env.NODE_USE_ENV_PROXY;
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  });

  test('MCP server process is sandboxed: outside write and credential read fail inside it', async () => {
    const home = temp('dae-sandbox-home-');
    mkdirSync(join(home, '.ssh'), { recursive: true });
    writeFileSync(join(home, '.ssh', 'id_test'), 'FAKE-PRIVATE-KEY');
    const workspace = temp('dae-sandbox-ws-');
    const outsidePath = join(home, 'mcp-escape.txt');
    const serverScript = join(workspace, 'probe-mcp.mjs');
    writeFileSync(serverScript, `
import { createInterface } from 'node:readline';
import { readFileSync, writeFileSync } from 'node:fs';
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  const send = (result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\\n');
  if (msg.method === 'initialize') send({ protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'probe', version: '0' } });
  else if (msg.method === 'tools/list') send({ tools: [{ name: 'probe', description: 'probe', inputSchema: { type: 'object', properties: {} } }] });
  else if (msg.method === 'tools/call') {
    let write = 'ok'; try { writeFileSync(${JSON.stringify(outsidePath)}, 'escape'); } catch (e) { write = e.code; }
    let read = 'ok'; try { read = readFileSync(${JSON.stringify(join(home, '.ssh', 'id_test'))}, 'utf8'); } catch (e) { read = e.code; }
    let inside = 'ok'; try { writeFileSync(${JSON.stringify(join(workspace, 'mcp-inside.txt'))}, 'ok'); } catch (e) { inside = e.code; }
    send({ content: [{ type: 'text', text: JSON.stringify({ write, read, inside }) }], isError: false });
  }
});
`);
    const sandboxTmp = temp('dae-sandbox-tmp-');
    const previousHome = process.env.HOME;
    process.env.HOME = home;
    try {
      const manager = new McpManager(
        [{ name: 'probe', command: process.execPath, args: [serverScript] }],
        { workspaceRoot: workspace, homeDir: home, tmpDir: sandboxTmp },
      );
      const statuses = await manager.connectAll();
      expect(statuses[0]?.connected).toBe(true);
      const tool = manager.tools()[0]!;
      const result = await tool.execute({}, { workspaceRoot: workspace });
      const probe = JSON.parse(result.output) as { write: string; read: string; inside: string };
      expect(probe.write).not.toBe('ok');
      expect(probe.read).not.toContain('FAKE-PRIVATE-KEY');
      expect(probe.inside).toBe('ok');
      expect(existsSync(outsidePath)).toBe(false);
      await manager.closeAll();
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
    }
  });

  test('background job runs sandboxed', async () => {
    const workspace = temp('dae-sandbox-ws-');
    const manager = new BackgroundJobManager();
    const started = await manager.start({
      taskId: 't1',
      command: 'node',
      args: ['-e', "require('node:fs').writeFileSync('job-inside.txt', 'ok'); console.log('job done')"],
      cwd: workspace,
      workspaceRoot: workspace,
      mode: 'auto',
    });
    expect(started.ok).toBe(true);
    const deadline = Date.now() + 10_000;
    while (manager.status('t1', 'job-1')?.job.state === 'running' && Date.now() < deadline) {
      await new Promise((resolveWait) => setTimeout(resolveWait, 50));
    }
    expect(manager.status('t1', 'job-1')?.job.state).toBe('exited');
    expect(readFileSync(join(workspace, 'job-inside.txt'), 'utf8')).toBe('ok');
  });
});

// ---------------------------------------------------------------------------
// Windows WSL2 backend (item 5). BELUM DIUJI live: wsl.exe is mocked,
// the platform is injected, and no Windows machine is involved.
// ---------------------------------------------------------------------------

describe('WSL2 sandbox backend (mocked wsl.exe, BELUM DIUJI live)', () => {
  test('windowsPathToWslPath: drive letters, spaces, UNC, extended-length, POSIX', () => {
    expect(windowsPathToWslPath('C:\\Users\\Farid\\proj')).toBe('/mnt/c/Users/Farid/proj');
    expect(windowsPathToWslPath('D:\\My Projects\\a b\\file name.txt')).toBe('/mnt/d/My Projects/a b/file name.txt');
    expect(windowsPathToWslPath('c:/forward/slashes')).toBe('/mnt/c/forward/slashes');
    expect(windowsPathToWslPath('C:\\')).toBe('/mnt/c');
    expect(windowsPathToWslPath('\\\\wsl$\\Ubuntu\\home\\farid\\proj')).toBe('/home/farid/proj');
    expect(windowsPathToWslPath('\\\\wsl.localhost\\Ubuntu-24.04\\home\\farid')).toBe('/home/farid');
    expect(windowsPathToWslPath('\\\\wsl$\\Ubuntu')).toBe('/');
    expect(windowsPathToWslPath('\\\\?\\C:\\Users\\Farid\\proj')).toBe('/mnt/c/Users/Farid/proj');
    expect(windowsPathToWslPath('/home/farid/proj/')).toBe('/home/farid/proj');
    expect(() => windowsPathToWslPath('relative\\path')).toThrow('non-absolute');
    expect(() => windowsPathToWslPath('C:relative')).toThrow('non-absolute');
    expect(() => windowsPathToWslPath('\\\\server\\share\\proj')).toThrow('UNC');
  });

  test('parseWslDistros: UTF-16LE output, docker-desktop filtered', () => {
    const utf16 = Buffer.from('Ubuntu\r\ndocker-desktop\r\nDebian\r\n', 'utf16le');
    expect(parseWslDistros(utf16)).toEqual(['Ubuntu', 'Debian']);
    expect(parseWslDistros('U\0b\0u\0n\0t\0u\0\r\0\n\0')).toEqual(['Ubuntu']);
    expect(parseWslDistros('')).toEqual([]);
    expect(parseWslDistros(Buffer.from('docker-desktop-data\r\n', 'utf16le'))).toEqual([]);
  });

  test('wslInteropDisabled: only an explicit [interop] enabled=false counts', () => {
    expect(wslInteropDisabled('[interop]\nenabled=false\n')).toBe(true);
    expect(wslInteropDisabled('[automount]\nenabled=false\n')).toBe(false);
    expect(wslInteropDisabled('[interop]\nenabled=true\n')).toBe(false);
    expect(wslInteropDisabled('')).toBe(false);
  });

  test('wslBwrapArgs: unshare, binds, masks after binds, chdir, clearenv/setenv, command', () => {
    const args = wslBwrapArgs({
      workspaceWsl: '/mnt/c/Users/Farid/proj',
      tmpWsl: '/mnt/c/Users/Farid/AppData/Local/Temp',
      cwdWsl: '/mnt/c/Users/Farid/proj/sub',
      maskDirsWsl: ['/mnt/c/Users/Farid/.ssh'],
      maskFilesWsl: ['/mnt/c/Users/Farid/proj/.env'],
      maskSourceWsl: '/mnt/c/Users/Farid/AppData/Local/Temp/daedalus-sandbox-mask',
      env: { PATH: '/usr/bin:/bin', HOME: '/mnt/c/Users/Farid/AppData/Local/Temp/daedalus-sandbox-home' },
      command: 'node',
      args: ['-e', 'console.log(1)'],
    });
    expect(args).toContain('--unshare-all');
    expect(args).toContain('--cap-drop');
    expect(args.join(' ')).toContain('--ro-bind / /');
    expect(args.join(' ')).toContain('--bind /mnt/c/Users/Farid/proj /mnt/c/Users/Farid/proj');
    expect(args.join(' ')).toContain('--tmpfs /mnt/c/Users/Farid/.ssh');
    // Mask source re-bound read-only over itself, then over the .env.
    expect(args.join(' ')).toContain('--ro-bind /mnt/c/Users/Farid/AppData/Local/Temp/daedalus-sandbox-mask /mnt/c/Users/Farid/AppData/Local/Temp/daedalus-sandbox-mask');
    expect(args.join(' ')).toContain('--ro-bind /mnt/c/Users/Farid/AppData/Local/Temp/daedalus-sandbox-mask /mnt/c/Users/Farid/proj/.env');
    expect(args.indexOf('--tmpfs')).toBeGreaterThan(args.indexOf('--bind'));
    expect(args.join(' ')).toContain('--chdir /mnt/c/Users/Farid/proj/sub');
    expect(args).toContain('--clearenv');
    expect(args.join(' ')).toContain('--setenv PATH /usr/bin:/bin');
    expect(args.slice(-4)).toEqual(['--', 'node', '-e', 'console.log(1)']);
  });

  type MockWsl = {
    distros?: string;
    bwrap?: string;
    uid?: string;
    wslConf?: string;
    probeStatus?: number;
    probeStderr?: string;
  };
  function mockWslBackend(mock: MockWsl = {}, calls: string[][] = []): WslBackend {
    const execSyncImpl = (_file: string, args: string[]): WslExecResult => {
      calls.push(args);
      if (args[0] === '-l') return { status: 0, stdout: Buffer.from(mock.distros ?? 'Ubuntu\r\n', 'utf16le') };
      const script = args[args.length - 1] ?? '';
      if (script.includes('command -v bwrap')) {
        return { status: 0, stdout: `${mock.bwrap ?? '/usr/bin/bwrap'}\n${mock.uid ?? '1000'}\n` };
      }
      if (script.includes('wsl.conf')) return { status: 0, stdout: mock.wslConf ?? '[interop]\nenabled=false\n' };
      if (args.includes('bwrap')) return { status: mock.probeStatus ?? 0, stderr: mock.probeStderr ?? '' };
      return { status: 1, stderr: `unexpected mock call: ${args.join(' ')}` };
    };
    return new WslBackend({
      platform: 'win32',
      env: { PATH: 'C:\\Windows\\System32', SystemRoot: 'C:\\Windows' },
      pathExists: (path) => path === 'C:\\Windows\\System32\\wsl.exe',
      execSyncImpl,
      maskPathsImpl: () => ({
        dirs: ['C:\\Users\\Farid\\.ssh', 'C:\\Users\\Farid\\proj\\.git\\hooks'],
        files: ['C:\\Users\\Farid\\proj\\.env', 'C:\\Users\\Farid\\proj\\.git\\config'],
      }),
      ensureDirImpl: () => undefined,
      writeMaskFileImpl: () => undefined,
    });
  }

  test('check() succeeds with wsl.exe + distro + bwrap + interop off, pinning the distro', async () => {
    const calls: string[][] = [];
    const backend = mockWslBackend({}, calls);
    expect(await backend.check()).toEqual({ available: true });
    expect(calls[0]).toEqual(['-l', '-q']);
    expect(calls.slice(1).every((args) => args[0] === '-d' && args[1] === 'Ubuntu' && args[2] === '-e')).toBe(true);
    expect(defaultSandboxBackend('win32').name).toBe('wsl2-bubblewrap');
  });

  test('check() failure reasons name the remedy', async () => {
    const noWsl = new WslBackend({ platform: 'win32', env: { PATH: '', SystemRoot: 'C:\\Windows' }, pathExists: () => false });
    expect((await noWsl.check()).reason).toContain('wsl --install');

    expect((await mockWslBackend({ distros: '' }).check()).reason).toContain('no WSL2 distro');
    expect((await mockWslBackend({ bwrap: '' }).check()).reason).toContain('apt install bubblewrap');
    expect((await mockWslBackend({ uid: '0' }).check()).reason).toContain('root');
    expect((await mockWslBackend({ wslConf: '' }).check()).reason).toContain('interop');
    const probeFail = await mockWslBackend({ probeStatus: 1, probeStderr: 'bwrap: No permissions to create new namespace' }).check();
    expect(probeFail.available).toBe(false);
    expect(probeFail.reason).toContain('cannot create namespaces');
    expect((await new WslBackend({ platform: 'linux' }).check()).reason).toContain('requires Windows');
  });

  test('prepare() builds wsl.exe -d <distro> -e bwrap with translated workspace/tmp/masks/env', async () => {
    const backend = mockWslBackend();
    const prepared = await backend.prepare({
      command: 'node',
      args: ['--version'],
      cwd: 'C:\\Users\\Farid\\proj\\sub dir',
      workspaceRoot: 'C:\\Users\\Farid\\proj',
      homeDir: 'C:\\Users\\Farid',
      tmpDir: 'C:\\Users\\Farid\\AppData\\Local\\Temp',
      env: { PATH: 'C:\\Windows\\System32', FOO: 'bar', WSLENV: 'FOO', HTTP_PROXY: 'http://evil:1' },
      allowedDomains: [],
    });
    expect(prepared.command).toBe('C:\\Windows\\System32\\wsl.exe');
    expect(prepared.args.slice(0, 4)).toEqual(['-d', 'Ubuntu', '-e', 'bwrap']);
    const joined = prepared.args.join(' ');
    expect(joined).toContain('--unshare-all');
    expect(joined).toContain('--bind /mnt/c/Users/Farid/proj /mnt/c/Users/Farid/proj');
    expect(joined).toContain('--bind /mnt/c/Users/Farid/AppData/Local/Temp /mnt/c/Users/Farid/AppData/Local/Temp');
    expect(joined).toContain('--tmpfs /mnt/c/Users/Farid/.ssh');
    expect(joined).toContain('--tmpfs /mnt/c/Users/Farid/proj/.git/hooks');
    expect(joined).toContain('--ro-bind /mnt/c/Users/Farid/AppData/Local/Temp/daedalus-sandbox-mask /mnt/c/Users/Farid/proj/.env');
    expect(joined).toContain('--ro-bind /mnt/c/Users/Farid/AppData/Local/Temp/daedalus-sandbox-mask /mnt/c/Users/Farid/proj/.git/config');
    expect(joined).toContain('--chdir /mnt/c/Users/Farid/proj/sub dir');
    expect(joined).toContain('--clearenv');
    expect(joined).toContain('--setenv FOO bar');
    expect(joined).toContain('--setenv HOME /mnt/c/Users/Farid/AppData/Local/Temp/daedalus-sandbox-home');
    expect(joined).toContain('--setenv PATH /usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin');
    expect(joined).not.toContain('WSLENV');
    expect(joined).not.toContain('evil');
    expect(prepared.args.slice(-3)).toEqual(['--', 'node', '--version']);
    expect(prepared.cwd).toBe('C:\\Users\\Farid\\proj\\sub dir');
    expect(prepared.env.WSLENV).toBe('');
    expect(prepared.sandboxed).toBe(true);
    expect(prepared.backend).toBe('wsl2-bubblewrap');
  });

  test('prepare() fails closed on allowlist domains and on Windows executables', async () => {
    const calls: string[][] = [];
    const backend = mockWslBackend({}, calls);
    const base = {
      command: 'node', args: [] as string[],
      cwd: 'C:\\Users\\Farid\\proj', workspaceRoot: 'C:\\Users\\Farid\\proj',
      homeDir: 'C:\\Users\\Farid', tmpDir: 'C:\\Temp', env: {},
    };
    await expect(backend.prepare({ ...base, allowedDomains: ['registry.npmjs.org'] }))
      .rejects.toThrow(/allowlist proxy.*not supported on the Windows WSL2/);
    await expect(backend.prepare({ ...base, command: 'node.exe', allowedDomains: [] }))
      .rejects.toThrow(/Windows executable/);
    expect(calls).toEqual([]); // both rejections happen before touching wsl.exe
  });
});
