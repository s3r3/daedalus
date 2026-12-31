import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, connect, type Server, type Socket } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { delimiter, isAbsolute, join, posix, resolve, win32 } from 'node:path';
import type { AgentMode } from './contracts.ts';

/**
 * OS sandbox for agent-spawned processes (Fase 1.5).
 *
 * Every process the agent can cause to run — `run_command` foreground,
 * background jobs, and local MCP servers — is spawned through
 * `prepareSandboxedSpawn`. The policy is the same on every backend:
 *
 * - filesystem writes only inside the workspace and the system tmp dir;
 * - credential locations (`~/.ssh`, `~/.aws`, `~/.daedalus`, the
 *   workspace `.daedalus/`, `.env*` files, `providers.json`,
 *   `daemon.json`, `.git/config`, `.git/hooks`) are masked, so a command
 *   cannot read them even when it constructs the path dynamically;
 * - network is OFF by default. The user may allowlist domains with
 *   `DAEDALUS_SANDBOX_ALLOWED_DOMAINS` (comma-separated host globs,
 *   e.g. `registry.npmjs.org,*.githubusercontent.com`); allowlisted
 *   traffic goes through a Daedalus HTTP proxy that enforces the list,
 *   everything else has no route at all (network namespace on Linux).
 * - fail closed: when no backend can enforce the policy on this
 *   machine, execution is REJECTED with a clear error — never silently
 *   unsandboxed. That holds for Auto and Manual alike (a Manual
 *   approval approves the command, it does not waive the sandbox);
 *   Ask/Plan never execute commands in the first place.
 * - the only opt-out is the explicit, loud `DAEDALUS_SANDBOX=off`
 *   daemon environment variable. It still never applies to Auto: with
 *   the opt-out set, Auto execution is rejected and only a
 *   human-approved Manual command runs unsandboxed, with a warning
 *   prepended to its output.
 *
 * Backend choice (evidence recorded in the Fase 1.5 report):
 * `@anthropic-ai/sandbox-runtime@0.0.84` (Apache-2.0) installs and its
 * `checkDependencies()` passes in the development VM, but an actual
 * wrapped command fails there (`bwrap: Can't mount proc ... Operation
 * not permitted`, and the seccomp helper cannot write
 * `/proc/self/setgroups`), so it cannot be verified end-to-end in this
 * environment and is not faked. The Linux backend therefore drives
 * bubblewrap directly; macOS gets a generated Seatbelt profile
 * (BELUM DIUJI — no Mac available); Windows drives bubblewrap inside
 * a WSL2 distro via `wsl.exe` (BELUM DIUJI live — no Windows machine
 * available; unit-tested with mocked `wsl.exe` only). The WSL backend
 * additionally requires WSL interop to be disabled in the distro
 * (`[interop] enabled=false` in `/etc/wsl.conf`) and a non-root
 * default user, because interop would let a sandboxed command launch
 * a Windows `.exe` outside every Linux namespace. Its domain
 * allowlist is NOT supported yet and fails closed (see WslBackend).
 * Other platforms report unavailable. The `SandboxBackend` interface
 * is the seam where sandbox-runtime can replace the direct backends
 * later.
 */

export const SANDBOX_ALLOWED_DOMAINS_VAR = 'DAEDALUS_SANDBOX_ALLOWED_DOMAINS';
export const SANDBOX_OPT_OUT_VAR = 'DAEDALUS_SANDBOX';

export type SandboxPrepareInput = {
  command: string;
  args: string[];
  cwd: string;
  workspaceRoot: string;
  /** Environment already filtered by the Fase 1.2 child-env allowlist. */
  env: NodeJS.ProcessEnv;
  mode?: AgentMode;
  /** Domain allowlist; defaults to DAEDALUS_SANDBOX_ALLOWED_DOMAINS. */
  allowedDomains?: string[];
  /** Real user home whose credential dirs are masked (tests inject a fixture). */
  homeDir?: string;
  /** Writable tmp root; defaults to os.tmpdir(). */
  tmpDir?: string;
  /** Daedalus home dir to mask (providers.json/daemon.json live there). */
  daedalusHome?: string;
};

export type PreparedSpawn = {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  sandboxed: boolean;
  backend: string;
  /** Loud warning when running unsandboxed under the explicit opt-out. */
  warning?: string;
  /** Release proxy/helper resources; call when the child exits. */
  cleanup: () => Promise<void>;
};

export interface SandboxBackend {
  readonly name: string;
  check(): Promise<{ available: boolean; reason?: string }>;
  prepare(input: SandboxPrepareInput): Promise<PreparedSpawn>;
}

export class SandboxUnavailableError extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(`OS sandbox unavailable — command NOT run (fail closed): ${reason}`);
    this.name = 'SandboxUnavailableError';
    this.reason = reason;
  }
}

/** Parse `DAEDALUS_SANDBOX_ALLOWED_DOMAINS` into normalized host globs. */
export function parseSandboxAllowedDomains(source: NodeJS.ProcessEnv = process.env): string[] {
  return (source[SANDBOX_ALLOWED_DOMAINS_VAR] ?? '')
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => /^[a-z0-9.*-]+(:[0-9]{1,5})?$/.test(entry));
}

/** True only for the explicit loud opt-out `DAEDALUS_SANDBOX=off`. */
export function sandboxOptedOut(source: NodeJS.ProcessEnv = process.env): boolean {
  return (source[SANDBOX_OPT_OUT_VAR] ?? '').trim().toLowerCase() === 'off';
}

/**
 * Match a host[:port] against allowlist entries. An entry is an exact
 * host, a `*.example.com` suffix glob, either optionally pinned to a
 * port (`example.com:8443`); without a port any port matches.
 */
export function domainAllowed(host: string, port: number, allowedDomains: string[]): boolean {
  const normalized = host.toLowerCase();
  for (const entry of allowedDomains) {
    const colon = entry.lastIndexOf(':');
    const entryHost = colon > 0 ? entry.slice(0, colon) : entry;
    const entryPort = colon > 0 ? Number(entry.slice(colon + 1)) : undefined;
    if (entryPort !== undefined && entryPort !== port) continue;
    if (entryHost.startsWith('*.')) {
      const suffix = entryHost.slice(1); // ".example.com"
      if (normalized.endsWith(suffix) && normalized.length > suffix.length) return true;
    } else if (normalized === entryHost) {
      return true;
    }
  }
  return false;
}

function canonical(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

type MaskPaths = { dirs: string[]; files: string[] };

/**
 * Credential locations masked inside the sandbox. Only paths that exist
 * are returned (bubblewrap cannot mount over a missing target without
 * creating it, and creating `.env` as a side effect would be worse).
 */
export function sandboxMaskPaths(input: {
  workspaceRoot: string;
  homeDir: string;
  daedalusHome?: string;
}): MaskPaths {
  const workspace = canonical(input.workspaceRoot);
  const home = canonical(input.homeDir);
  const dirCandidates = [
    join(home, '.ssh'),
    join(home, '.aws'),
    join(home, '.daedalus'),
    join(home, '.config', 'gh'),
    join(workspace, '.daedalus'),
    join(workspace, '.git', 'hooks'),
    ...(input.daedalusHome ? [resolve(workspace, input.daedalusHome)] : []),
  ];
  const fileCandidates = [
    join(home, '.npmrc'),
    join(home, '.netrc'),
    join(home, '.git-credentials'),
    join(workspace, '.git', 'config'),
    join(workspace, 'providers.json'),
    join(workspace, 'daemon.json'),
  ];
  // Workspace .env* files (templates stay readable, mirroring Fase 1.4).
  try {
    for (const name of readdirSync(workspace)) {
      if (/^\.env($|\.)/.test(name) && !/\.(example|sample|template)$/.test(name)) {
        fileCandidates.push(join(workspace, name));
      }
    }
  } catch { /* workspace unreadable: backend check will fail closed later */ }

  const dirs: string[] = [];
  const files: string[] = [];
  for (const dir of dirCandidates) {
    try {
      if (statSync(dir).isDirectory() && !dirs.includes(dir)) dirs.push(dir);
    } catch { /* absent: nothing to mask */ }
  }
  for (const file of fileCandidates) {
    try {
      if (statSync(file).isFile() && !files.includes(file) && !dirs.some((dir) => file.startsWith(`${dir}/`) || file.startsWith(`${dir}\\`))) files.push(file);
    } catch { /* absent: nothing to mask */ }
  }
  return { dirs, files };
}

/**
 * Environment inside the sandbox: the Fase 1.2 allowlisted env, with
 * HOME/cache redirected into tmp so tool caches stay writable without
 * opening the real home. Proxy variables are added by the backend when
 * a domain allowlist is configured.
 */
function sandboxEnv(input: SandboxPrepareInput, tmp: string): NodeJS.ProcessEnv {
  const sandboxHome = join(tmp, 'daedalus-sandbox-home');
  mkdirSync(sandboxHome, { recursive: true });
  mkdirSync(join(tmp, 'daedalus-cache'), { recursive: true });
  mkdirSync(join(tmp, 'daedalus-npm-cache'), { recursive: true });
  return {
    ...input.env,
    HOME: sandboxHome,
    TMPDIR: tmp,
    XDG_CACHE_HOME: join(tmp, 'daedalus-cache'),
    npm_config_cache: join(tmp, 'daedalus-npm-cache'),
  };
}

// ---------------------------------------------------------------------------
// Allowlist proxy: host-side HTTP proxy on a Unix socket + in-sandbox
// TCP forwarder. Direct (non-proxy) traffic has no route out of the
// network namespace; proxy-aware tools (npm, git https, curl, pip via
// env) reach exactly the allowlisted domains.
// ---------------------------------------------------------------------------

const PROXY_PORT = 3128;

const FORWARDER_SOURCE = `'use strict';
// In-sandbox forwarder: listens on 127.0.0.1:${PROXY_PORT} inside the
// sandbox network namespace and forwards each connection to the
// host-side allowlist proxy over its Unix socket, then spawns the real
// command. Exit code and signals are forwarded.
const net = require('node:net');
const { spawn } = require('node:child_process');
const socketPath = process.argv[2];
const command = process.argv[3];
const args = process.argv.slice(4);
const server = net.createServer((client) => {
  const upstream = net.connect(socketPath);
  client.on('error', () => upstream.destroy());
  upstream.on('error', () => client.destroy());
  client.pipe(upstream);
  upstream.pipe(client);
});
server.listen(${PROXY_PORT}, '127.0.0.1', () => {
  const child = spawn(command, args, { stdio: 'inherit', env: process.env, cwd: process.cwd() });
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
    process.on(signal, () => { try { child.kill(signal); } catch {} });
  }
  child.on('error', (error) => { console.error(String(error)); process.exit(127); });
  child.on('close', (code, signal) => {
    server.close();
    if (signal) { process.kill(process.pid, signal); return; }
    process.exit(code ?? 1);
  });
});
server.on('error', (error) => { console.error('sandbox proxy forwarder failed: ' + error.message); process.exit(126); });
`;

type ProxyHandle = { socketPath: string; forwarderPath: string; cleanup: () => Promise<void> };

async function startAllowlistProxy(allowedDomains: string[], tmp: string): Promise<ProxyHandle> {
  const dir = mkdtempSync(join(tmp, 'daedalus-sandbox-proxy-'));
  const socketPath = join(dir, 'proxy.sock');
  const forwarderPath = join(dir, 'forwarder.cjs');
  writeFileSync(forwarderPath, FORWARDER_SOURCE, { mode: 0o600 });

  const server: Server = createServer((client) => handleProxyConnection(client, allowedDomains));
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(socketPath, () => resolveListen());
  });
  return {
    socketPath,
    forwarderPath,
    cleanup: async () => {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function handleProxyConnection(client: Socket, allowedDomains: string[]): void {
  client.once('error', () => client.destroy());
  let buffer = Buffer.alloc(0);
  const onData = (chunk: Buffer): void => {
    buffer = Buffer.concat([buffer, chunk]);
    const headerEnd = buffer.indexOf('\r\n\r\n');
    if (headerEnd < 0) {
      if (buffer.length > 65_536) client.destroy();
      return;
    }
    client.removeListener('data', onData);
    const header = buffer.subarray(0, headerEnd).toString('latin1');
    const rest = buffer.subarray(headerEnd + 4);
    const firstLine = header.split('\r\n')[0] ?? '';
    const connectMatch = /^CONNECT\s+([^\s:]+):(\d+)\s+HTTP\/1\.[01]$/i.exec(firstLine);
    const absoluteMatch = /^[A-Z]+\s+http:\/\/([^\s/:]+)(?::(\d+))?(\/[^\s]*)?\s+HTTP\/1\.[01]$/i.exec(firstLine);
    let host: string;
    let port: number;
    let initial: Buffer;
    if (connectMatch) {
      host = connectMatch[1]!;
      port = Number(connectMatch[2]);
      initial = rest;
    } else if (absoluteMatch) {
      host = absoluteMatch[1]!;
      port = absoluteMatch[2] ? Number(absoluteMatch[2]) : 80;
      // Rewrite absolute-form to origin-form for the origin server.
      const rewritten = header.replace(/^([A-Z]+)\s+http:\/\/[^\s/]+(\/[^\s]*)?\s+(HTTP\/1\.[01])$/i,
        (_m, method: string, path: string | undefined, version: string) => `${method} ${path ?? '/'} ${version}`);
      initial = Buffer.concat([Buffer.from(`${rewritten}\r\n\r\n`, 'latin1'), rest]);
    } else {
      client.end('HTTP/1.1 400 Bad Request\r\n\r\n');
      return;
    }
    if (!domainAllowed(host, port, allowedDomains)) {
      client.end(`HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\n\r\nDaedalus sandbox: domain ${host} is not in DAEDALUS_SANDBOX_ALLOWED_DOMAINS\r\n`);
      return;
    }
    const upstream = connect(port, host, () => {
      if (connectMatch) client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (initial.length > 0) upstream.write(initial);
      client.pipe(upstream);
      upstream.pipe(client);
    });
    upstream.once('error', () => {
      if (!client.destroyed) client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
    });
    client.once('close', () => upstream.destroy());
  };
  client.on('data', onData);
}

function proxyEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const proxy = `http://127.0.0.1:${PROXY_PORT}`;
  return {
    ...env,
    HTTP_PROXY: proxy,
    HTTPS_PROXY: proxy,
    http_proxy: proxy,
    https_proxy: proxy,
    NO_PROXY: '',
    no_proxy: '',
  };
}

// ---------------------------------------------------------------------------
// Linux backend: bubblewrap directly.
// ---------------------------------------------------------------------------

function findBwrap(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const candidates = [
    ...((env.PATH ?? '').split(delimiter).filter(Boolean).map((dir) => join(dir, 'bwrap'))),
    '/usr/bin/bwrap',
    '/bin/bwrap',
  ];
  return candidates.find((candidate) => existsSync(candidate));
}

type BwrapProbe = { available: boolean; reason?: string; procMode: 'proc' | 'tmpfs' };
const probeCache = new Map<string, BwrapProbe>();

function probeBwrap(bwrap: string): BwrapProbe {
  const cached = probeCache.get(bwrap);
  if (cached) return cached;
  let probe: BwrapProbe = { available: false, reason: 'bubblewrap probe failed', procMode: 'tmpfs' };
  for (const procMode of ['proc', 'tmpfs'] as const) {
    const result = spawnSync(bwrap, [
      '--die-with-parent', '--new-session', '--unshare-all', '--cap-drop', 'ALL',
      '--ro-bind', '/', '/', '--dev', '/dev',
      ...(procMode === 'proc' ? ['--proc', '/proc'] : ['--tmpfs', '/proc']),
      '--', process.execPath, '-e', '',
    ], { timeout: 10_000, encoding: 'utf8' });
    if (result.status === 0) {
      probe = { available: true, procMode };
      break;
    }
    probe = {
      available: false,
      reason: `bubblewrap cannot create namespaces here: ${(result.stderr || result.error?.message || `exit ${result.status}`).trim()}`,
      procMode,
    };
  }
  probeCache.set(bwrap, probe);
  return probe;
}

export class BubblewrapBackend implements SandboxBackend {
  readonly name = 'bubblewrap';
  readonly #bwrapPath?: string;

  constructor(options: { bwrapPath?: string } = {}) {
    this.#bwrapPath = options.bwrapPath;
  }

  async check(): Promise<{ available: boolean; reason?: string }> {
    const bwrap = this.#bwrapPath ?? findBwrap();
    if (!bwrap) {
      return { available: false, reason: 'bubblewrap (bwrap) is not installed; install it (e.g. `sudo apt install bubblewrap`) or run commands in Manual mode with DAEDALUS_SANDBOX=off' };
    }
    const probe = probeBwrap(bwrap);
    return probe.available ? { available: true } : { available: false, reason: probe.reason };
  }

  async prepare(input: SandboxPrepareInput): Promise<PreparedSpawn> {
    const bwrap = this.#bwrapPath ?? findBwrap();
    if (!bwrap) throw new SandboxUnavailableError('bubblewrap (bwrap) is not installed');
    const probe = probeBwrap(bwrap);
    if (!probe.available) throw new SandboxUnavailableError(probe.reason ?? 'bubblewrap probe failed');

    const workspace = canonical(input.workspaceRoot);
    const cwd = canonical(input.cwd);
    const home = canonical(input.homeDir ?? homedir());
    const tmp = canonical(input.tmpDir ?? tmpdir());
    const allowedDomains = input.allowedDomains ?? parseSandboxAllowedDomains();
    const masks = sandboxMaskPaths({ workspaceRoot: workspace, homeDir: home, daedalusHome: input.daedalusHome });

    let env = sandboxEnv(input, tmp);
    let command = input.command;
    let args = input.args;
    let cleanup: () => Promise<void> = async () => undefined;
    if (allowedDomains.length > 0) {
      const proxy = await startAllowlistProxy(allowedDomains, tmp);
      cleanup = proxy.cleanup;
      env = proxyEnv(env);
      // The forwarder (node) starts the proxy listener inside the
      // namespace, then spawns the real command with inherited stdio.
      args = [proxy.forwarderPath, proxy.socketPath, input.command, ...input.args];
      command = process.execPath;
    }

    const bwrapArgs: string[] = [
      '--die-with-parent', '--new-session', '--unshare-all', '--cap-drop', 'ALL',
      '--ro-bind', '/', '/',
      '--dev', '/dev',
      ...(probe.procMode === 'proc' ? ['--proc', '/proc'] : ['--tmpfs', '/proc']),
      '--bind', workspace, workspace,
      '--bind', tmp, tmp,
    ];
    // Mask files with an empty regular file, not /dev/null: device
    // access is denied inside the namespace (cat .env -> EACCES, and
    // git refuses a repo whose .git/config it cannot read). The mask
    // lives in the real home, which is read-only inside the sandbox,
    // so the command cannot tamper with it through another path.
    let maskSource = '/dev/null';
    if (masks.files.length > 0) {
      const candidate = join(home, '.daedalus-sandbox-mask');
      try {
        let reusable = false;
        try { reusable = statSync(candidate).size === 0; } catch { /* create below */ }
        if (!reusable) {
          try { chmodSync(candidate, 0o600); } catch { /* absent */ }
          writeFileSync(candidate, '', { mode: 0o444 });
          chmodSync(candidate, 0o444);
        }
        maskSource = candidate;
      } catch { /* home not writable host-side: /dev/null still masks, just with EACCES */ }
    }
    for (const dir of masks.dirs) bwrapArgs.push('--tmpfs', dir);
    for (const file of masks.files) bwrapArgs.push('--ro-bind', maskSource, file);
    bwrapArgs.push('--chdir', cwd, '--clearenv');
    for (const [name, value] of Object.entries(env)) {
      if (value !== undefined) bwrapArgs.push('--setenv', name, value);
    }
    bwrapArgs.push('--', command, ...args);

    return {
      command: bwrap,
      args: bwrapArgs,
      cwd,
      env,
      sandboxed: true,
      backend: this.name,
      cleanup,
    };
  }
}

// ---------------------------------------------------------------------------
// macOS backend: generated Seatbelt profile. BELUM DIUJI (no Mac in the
// development environment); the profile is unit-tested as text only.
// ---------------------------------------------------------------------------

function seatbeltString(path: string): string {
  return `"${path.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

export function seatbeltProfile(input: {
  workspaceRoot: string;
  tmpDir: string;
  homeDir: string;
  daedalusHome?: string;
  allowedDomains: string[];
}): string {
  const workspace = canonical(input.workspaceRoot);
  const tmp = canonical(input.tmpDir);
  const masks = sandboxMaskPaths({ workspaceRoot: workspace, homeDir: input.homeDir, daedalusHome: input.daedalusHome });
  const lines = [
    '(version 1)',
    '(deny default)',
    '(allow process-exec)',
    '(allow process-fork)',
    '(allow sysctl-read)',
    '(allow mach-lookup)',
    '(allow file-read*)',
    `(allow file-write* (subpath ${seatbeltString(workspace)}) (subpath ${seatbeltString(tmp)}))`,
  ];
  for (const dir of masks.dirs) lines.push(`(deny file-read* file-write* (subpath ${seatbeltString(dir)}))`);
  for (const file of masks.files) lines.push(`(deny file-read* file-write* (literal ${seatbeltString(file)}))`);
  if (input.allowedDomains.length > 0) {
    // Only the in-sandbox forwarder port is reachable; the host-side
    // proxy enforces the domain allowlist.
    lines.push(`(allow network-outbound (remote ip ${seatbeltString(`localhost:${PROXY_PORT}`)}))`);
    lines.push(`(allow network-bind (local ip ${seatbeltString(`localhost:${PROXY_PORT}`)}))`);
  }
  return lines.join('\n');
}

export class SeatbeltBackend implements SandboxBackend {
  readonly name = 'seatbelt';

  async check(): Promise<{ available: boolean; reason?: string }> {
    return existsSync('/usr/bin/sandbox-exec')
      ? { available: true }
      : { available: false, reason: '/usr/bin/sandbox-exec not found' };
  }

  async prepare(input: SandboxPrepareInput): Promise<PreparedSpawn> {
    const workspace = canonical(input.workspaceRoot);
    const cwd = canonical(input.cwd);
    const home = canonical(input.homeDir ?? homedir());
    const tmp = canonical(input.tmpDir ?? tmpdir());
    const allowedDomains = input.allowedDomains ?? parseSandboxAllowedDomains();
    let env = sandboxEnv(input, tmp);
    let command = input.command;
    let args = input.args;
    let cleanup: () => Promise<void> = async () => undefined;
    if (allowedDomains.length > 0) {
      const proxy = await startAllowlistProxy(allowedDomains, tmp);
      cleanup = proxy.cleanup;
      env = proxyEnv(env);
      args = [proxy.forwarderPath, proxy.socketPath, input.command, ...input.args];
      command = process.execPath;
    }
    const profile = seatbeltProfile({ workspaceRoot: workspace, tmpDir: tmp, homeDir: home, daedalusHome: input.daedalusHome, allowedDomains });
    return {
      command: '/usr/bin/sandbox-exec',
      args: ['-p', profile, command, ...args],
      cwd,
      env,
      sandboxed: true,
      backend: this.name,
      cleanup,
    };
  }
}

// ---------------------------------------------------------------------------
// Windows backend: bubblewrap inside a WSL2 distro, driven via wsl.exe.
// BELUM DIUJI live (no Windows machine in the development environment);
// detection, path translation, and command construction are unit-tested
// with mocked wsl.exe output only. The same policy as Linux applies:
// writes only in workspace + tmp (translated to /mnt/<drive>/... or the
// distro filesystem for \\wsl$\... workspaces), credential paths masked,
// network off via bubblewrap's network namespace inside the distro.
//
// Honest limitations, all fail-closed rather than faked:
// - Domain allowlist (DAEDALUS_SANDBOX_ALLOWED_DOMAINS) is NOT supported
//   here yet. The Linux/macOS proxy is a host Unix socket reached from
//   inside the sandbox netns by a forwarder; a Unix socket cannot cross
//   into WSL, and a TCP proxy on the Windows host would be unreachable
//   from inside bubblewrap's --unshare-net namespace (WSL2 localhost
//   forwarding applies to the distro's namespace, not a nested netns
//   with no loopback route to the host). Dropping --unshare-net to reach
//   the proxy would also give the command direct egress, bypassing the
//   allowlist — so prepare() throws instead of weakening the policy.
// - The command must exist inside the distro (Linux PATH lookup).
//   Windows executables (.exe/.bat/.cmd/.ps1) are rejected: via WSL
//   interop they would run as Windows processes outside the sandbox.
//   For the same reason the distro must have interop disabled
//   ([interop] enabled=false in /etc/wsl.conf) — otherwise a command
//   could exec /mnt/c/Windows/System32/cmd.exe and escape entirely —
//   and its default user must not be root (root could remount).
// - Arguments are passed through untranslated; only cwd, workspace,
//   tmp, masks, and HOME/cache env are translated. A Windows path
//   inside an argument stays a Windows path inside the distro.
// - Path translation is pure (drive letters and \\wsl$ UNC only); it
//   does not shell out to `wslpath`, so custom automount roots
//   (/etc/wsl.conf [automount] root=...) are not honored.
// ---------------------------------------------------------------------------

/**
 * Translate an absolute Windows path to its WSL2 path, purely (no
 * `wslpath` call, so it is unit-testable): `C:\foo\bar` -> `/mnt/c/foo/bar`,
 * `\\wsl$\Ubuntu\home\user` and `\\wsl.localhost\Ubuntu\home\user` ->
 * `/home/user`, extended-length `\\?\C:\foo` -> `/mnt/c/foo`. An
 * already-POSIX absolute path passes through. Relative paths,
 * drive-relative paths (`C:foo`), and non-WSL UNC shares throw —
 * guessing would silently sandbox the wrong directory.
 */
export function windowsPathToWslPath(path: string): string {
  if (path.startsWith('/')) {
    let normalized = posix.normalize(path);
    while (normalized.length > 1 && normalized.endsWith('/')) normalized = normalized.slice(0, -1);
    return normalized;
  }
  let rest = path;
  if (/^\\\\\?\\/.test(rest)) rest = rest.slice(4); // \\?\ extended-length prefix
  const unc = /^\\\\([^\\]+)\\([^\\]+)(?:\\(.*))?$/.exec(rest)
    ?? /^UNC\\([^\\]+)\\([^\\]+)(?:\\(.*))?$/.exec(rest);
  if (unc) {
    const server = unc[1]!.toLowerCase();
    if (server !== 'wsl$' && server !== 'wsl.localhost') {
      throw new Error(`cannot translate UNC path "${path}" into WSL (only \\\\wsl$\\<distro>\\... shares are supported)`);
    }
    const segments = normalizeWslSegments((unc[3] ?? '').split(/[\\/]+/));
    return `/${segments.join('/')}`;
  }
  const drive = /^([A-Za-z]):(?:[\\/](.*))?$/.exec(rest);
  if (drive) {
    const segments = normalizeWslSegments((drive[2] ?? '').split(/[\\/]+/));
    return [`/mnt/${drive[1]!.toLowerCase()}`, ...segments].join('/');
  }
  throw new Error(`cannot translate non-absolute Windows path "${path}" into WSL`);
}

function normalizeWslSegments(raw: string[]): string[] {
  const segments: string[] = [];
  for (const segment of raw) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') segments.pop();
    else segments.push(segment);
  }
  return segments;
}

/** wsl.exe writes UTF-16LE when its output is redirected; decode both. */
function decodeWslOutput(output: string | Buffer | undefined): string {
  if (output === undefined) return '';
  if (typeof output === 'string') return output.replace(/\0/g, '').replace(/^\uFEFF/, '');
  const isUtf16 = output.length >= 2 && (output[1] === 0 || output.includes(0));
  return (isUtf16 ? output.toString('utf16le') : output.toString('utf8')).replace(/^\uFEFF/, '');
}

/**
 * Parse `wsl.exe -l -q` output into distro names. Docker Desktop's
 * internal distros are filtered out: they are not general-purpose
 * distros and must never be picked as the sandbox distro.
 */
export function parseWslDistros(output: string | Buffer): string[] {
  return decodeWslOutput(output)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !/^docker-desktop(-data)?$/i.test(line));
}

/** True only when /etc/wsl.conf explicitly disables WSL interop. */
export function wslInteropDisabled(wslConf: string): boolean {
  let section = '';
  for (const rawLine of wslConf.split(/\r?\n/)) {
    const commentAt = Math.min(...['#', ';'].map((c) => { const i = rawLine.indexOf(c); return i < 0 ? rawLine.length : i; }));
    const line = rawLine.slice(0, commentAt).trim();
    const sectionMatch = /^\[([^\]]+)\]$/.exec(line);
    if (sectionMatch) {
      section = sectionMatch[1]!.trim().toLowerCase();
      continue;
    }
    if (section === 'interop' && /^enabled\s*=\s*false$/i.test(line)) return true;
  }
  return false;
}

export type WslBwrapArgsInput = {
  /** Workspace, tmp, cwd, and masks already translated to WSL paths. */
  workspaceWsl: string;
  tmpWsl: string;
  cwdWsl: string;
  maskDirsWsl: string[];
  maskFilesWsl: string[];
  /** Empty file (in tmp) bind-mounted over each masked file. */
  maskSourceWsl: string;
  env: NodeJS.ProcessEnv;
  command: string;
  args: string[];
  procMode?: 'proc' | 'tmpfs';
};

/**
 * The bubblewrap argument vector run inside the distro — the same
 * policy as BubblewrapBackend, with translated paths. Masks are
 * mounted after the workspace/tmp binds so they win; the mask source
 * is re-bound read-only over itself first, because it lives in the
 * writable tmp bind and must not be tamperable through that path.
 */
export function wslBwrapArgs(input: WslBwrapArgsInput): string[] {
  const args: string[] = [
    '--die-with-parent', '--new-session', '--unshare-all', '--cap-drop', 'ALL',
    '--ro-bind', '/', '/',
    '--dev', '/dev',
    ...((input.procMode ?? 'proc') === 'proc' ? ['--proc', '/proc'] : ['--tmpfs', '/proc']),
    '--bind', input.workspaceWsl, input.workspaceWsl,
    '--bind', input.tmpWsl, input.tmpWsl,
  ];
  for (const dir of [...new Set(input.maskDirsWsl)]) args.push('--tmpfs', dir);
  const maskFiles = [...new Set(input.maskFilesWsl)];
  if (maskFiles.length > 0) {
    args.push('--ro-bind', input.maskSourceWsl, input.maskSourceWsl);
    for (const file of maskFiles) args.push('--ro-bind', input.maskSourceWsl, file);
  }
  args.push('--chdir', input.cwdWsl, '--clearenv');
  for (const [name, value] of Object.entries(input.env)) {
    if (value !== undefined) args.push('--setenv', name, value);
  }
  args.push('--', input.command, ...input.args);
  return args;
}

export type WslExecResult = {
  status: number | null;
  stdout?: string | Buffer;
  stderr?: string | Buffer;
  error?: Error;
};
export type WslExecSync = (file: string, args: string[], options?: { timeout?: number }) => WslExecResult;

export type WslBackendOptions = {
  /** Explicit wsl.exe path; defaults to PATH, then %SystemRoot%\System32. */
  wslPath?: string;
  /** Pin a distro; defaults to DAEDALUS_SANDBOX_WSL_DISTRO, else the first listed. */
  distro?: string;
  /** Environment for PATH/SystemRoot/distro lookup (tests inject). */
  env?: NodeJS.ProcessEnv;
  /** Host platform; tests inject 'win32' on a Linux host. */
  platform?: NodeJS.Platform;
  /** Injectable seams for tests (mocked wsl.exe, fixture filesystem). */
  execSyncImpl?: WslExecSync;
  pathExists?: (path: string) => boolean;
  maskPathsImpl?: (input: { workspaceRoot: string; homeDir: string; daedalusHome?: string }) => MaskPaths;
  ensureDirImpl?: (path: string) => void;
  writeMaskFileImpl?: (path: string) => void;
};

type WslDetection =
  | { ok: true; wslPath: string; distro: string; procMode: 'proc' | 'tmpfs' }
  | { ok: false; reason: string };

const WSL_INSTALL_REMEDY = 'install WSL2 with a Linux distro (run `wsl --install` in an elevated PowerShell, then restart), install bubblewrap inside the distro (e.g. `sudo apt install bubblewrap`), disable interop there ([interop] enabled=false in /etc/wsl.conf, then `wsl --shutdown`), or run commands in Manual mode with DAEDALUS_SANDBOX=off';
const WSL_LINUX_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
// Windows-only variables whose values are Windows paths: meaningless and
// misleading inside the distro, so they are dropped from the sandbox env.
const WSL_DROPPED_ENV = new Set([
  'PATH', 'PATHEXT', 'COMSPEC', 'SYSTEMROOT', 'WINDIR', 'SYSTEMDRIVE',
  'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)',
  'PROGRAMDATA', 'TEMP', 'TMP', 'WSLENV', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY',
]);

function isWindowsPath(path: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(path) || path.startsWith('\\\\');
}

function joinHostPath(base: string, ...parts: string[]): string {
  return isWindowsPath(base) ? win32.join(base, ...parts) : join(base, ...parts);
}

export class WslBackend implements SandboxBackend {
  readonly name = 'wsl2-bubblewrap';
  readonly #options: WslBackendOptions;
  readonly #env: NodeJS.ProcessEnv;
  #detected?: WslDetection & { ok: true };

  constructor(options: WslBackendOptions = {}) {
    this.#options = options;
    this.#env = options.env ?? process.env;
  }

  async check(): Promise<{ available: boolean; reason?: string }> {
    const detection = this.#detect();
    return detection.ok ? { available: true } : { available: false, reason: detection.reason };
  }

  #exec(file: string, args: string[]): WslExecResult {
    if (this.#options.execSyncImpl) return this.#options.execSyncImpl(file, args, { timeout: 30_000 });
    const result = spawnSync(file, args, { timeout: 30_000, windowsHide: true, maxBuffer: 1024 * 1024 });
    return { status: result.status, stdout: result.stdout, stderr: result.stderr, error: result.error };
  }

  #findWslExe(): string | undefined {
    const pathExists = this.#options.pathExists ?? existsSync;
    if (this.#options.wslPath) return pathExists(this.#options.wslPath) ? this.#options.wslPath : undefined;
    const candidates: string[] = [];
    for (const dir of (this.#env.PATH ?? '').split(';')) {
      const clean = dir.trim().replace(/^"|"$/g, '');
      if (clean) candidates.push(win32.join(clean, 'wsl.exe'));
    }
    const systemRoot = this.#env.SystemRoot ?? this.#env.WINDIR ?? 'C:\\Windows';
    candidates.push(win32.join(systemRoot, 'System32', 'wsl.exe'));
    return candidates.find((candidate) => pathExists(candidate));
  }

  #detect(): WslDetection {
    if (this.#detected) return this.#detected;
    const platform = this.#options.platform ?? process.platform;
    if (platform !== 'win32') {
      return { ok: false, reason: `WSL2 sandbox backend requires Windows (platform is "${platform}")` };
    }
    const wslPath = this.#findWslExe();
    if (!wslPath) {
      return { ok: false, reason: `wsl.exe not found on PATH or in %SystemRoot%\\System32; ${WSL_INSTALL_REMEDY}` };
    }
    const list = this.#exec(wslPath, ['-l', '-q']);
    if (list.error || list.status !== 0) {
      const detail = decodeWslOutput(list.stderr).trim() || list.error?.message || `exit ${list.status}`;
      return { ok: false, reason: `wsl.exe -l -q failed (${detail}); ${WSL_INSTALL_REMEDY}` };
    }
    const distros = parseWslDistros(list.stdout ?? '');
    const pinned = this.#options.distro ?? this.#env.DAEDALUS_SANDBOX_WSL_DISTRO;
    const distro = pinned ?? distros[0];
    if (!distro || (pinned && !distros.includes(pinned))) {
      return {
        ok: false,
        reason: pinned
          ? `WSL distro "${pinned}" (DAEDALUS_SANDBOX_WSL_DISTRO) is not installed (found: ${distros.join(', ') || 'none'}); ${WSL_INSTALL_REMEDY}`
          : `no WSL2 distro installed; ${WSL_INSTALL_REMEDY}`,
      };
    }
    const probeEnv = this.#exec(wslPath, ['-d', distro, '-e', 'sh', '-c', 'command -v bwrap; id -u']);
    const [bwrapPath, uid] = decodeWslOutput(probeEnv.stdout).trim().split(/\r?\n/).map((line) => line.trim());
    if (!bwrapPath || !bwrapPath.startsWith('/')) {
      return { ok: false, reason: `bubblewrap (bwrap) is not installed inside WSL distro "${distro}"; install it there (e.g. \`wsl -d ${distro} -e sudo apt install bubblewrap\`), or run commands in Manual mode with DAEDALUS_SANDBOX=off` };
    }
    if (uid === '0') {
      return { ok: false, reason: `WSL distro "${distro}" runs as root by default, which could remount its way out of the sandbox; set a non-root default user for the distro (e.g. \`wsl -d ${distro} --user <name>\` once, or [user] default=<name> in /etc/wsl.conf), or run commands in Manual mode with DAEDALUS_SANDBOX=off` };
    }
    const wslConf = this.#exec(wslPath, ['-d', distro, '-e', 'sh', '-c', 'cat /etc/wsl.conf 2>/dev/null']);
    if (!wslInteropDisabled(decodeWslOutput(wslConf.stdout))) {
      return { ok: false, reason: `WSL interop is enabled in distro "${distro}", so a sandboxed command could launch a Windows .exe outside the sandbox; add [interop] enabled=false to /etc/wsl.conf in the distro and run \`wsl --shutdown\`, or run commands in Manual mode with DAEDALUS_SANDBOX=off` };
    }
    let lastReason = 'bubblewrap probe failed inside WSL';
    for (const procMode of ['proc', 'tmpfs'] as const) {
      const probe = this.#exec(wslPath, [
        '-d', distro, '-e', 'bwrap',
        '--die-with-parent', '--new-session', '--unshare-all', '--cap-drop', 'ALL',
        '--ro-bind', '/', '/', '--dev', '/dev',
        ...(procMode === 'proc' ? ['--proc', '/proc'] : ['--tmpfs', '/proc']),
        '--', 'sh', '-c', 'true',
      ]);
      if (probe.status === 0 && !probe.error) {
        this.#detected = { ok: true, wslPath, distro, procMode };
        return this.#detected;
      }
      const detail = decodeWslOutput(probe.stderr).trim() || probe.error?.message || `exit ${probe.status}`;
      lastReason = `bubblewrap cannot create namespaces inside WSL distro "${distro}": ${detail}; ensure unprivileged user namespaces are allowed in the distro (kernel.unprivileged_userns_clone / AppArmor userns restrictions), or run commands in Manual mode with DAEDALUS_SANDBOX=off`;
    }
    return { ok: false, reason: lastReason };
  }

  async prepare(input: SandboxPrepareInput): Promise<PreparedSpawn> {
    const allowedDomains = input.allowedDomains ?? parseSandboxAllowedDomains(this.#env);
    if (allowedDomains.length > 0) {
      throw new SandboxUnavailableError(
        'the domain allowlist proxy (DAEDALUS_SANDBOX_ALLOWED_DOMAINS) is not supported on the Windows WSL2 sandbox backend yet: '
        + 'the host proxy cannot be reached from inside bubblewrap\'s network namespace in the distro, and dropping the namespace '
        + 'would allow direct egress around the allowlist. Unset DAEDALUS_SANDBOX_ALLOWED_DOMAINS for network-off sandboxing, '
        + 'or run commands in Manual mode with DAEDALUS_SANDBOX=off',
      );
    }
    if (/\.(exe|bat|cmd|ps1|com|msi)$/i.test(input.command)) {
      throw new SandboxUnavailableError(
        `"${input.command}" is a Windows executable and cannot run inside the WSL2 sandbox (via interop it would run outside every namespace); install the Linux version inside the WSL distro and use its bare name`,
      );
    }
    const detection = this.#detect();
    if (!detection.ok) throw new SandboxUnavailableError(detection.reason);

    // On a real Windows host, canonicalize first (junctions/symlinks);
    // injected-platform tests keep the Windows paths as given.
    const hostPath = (path: string): string => {
      if (process.platform === 'win32') return canonical(path);
      return isWindowsPath(path) ? win32.normalize(path) : path;
    };
    const workspace = hostPath(input.workspaceRoot);
    const cwd = hostPath(input.cwd);
    const home = hostPath(input.homeDir ?? this.#env.USERPROFILE ?? homedir());
    const tmp = hostPath(input.tmpDir ?? this.#env.TEMP ?? this.#env.TMP ?? tmpdir());
    const translate = (path: string): string => {
      try {
        return windowsPathToWslPath(path);
      } catch (error) {
        throw new SandboxUnavailableError(error instanceof Error ? error.message : String(error));
      }
    };

    const masks = (this.#options.maskPathsImpl ?? sandboxMaskPaths)({
      workspaceRoot: workspace, homeDir: home, daedalusHome: input.daedalusHome,
    });
    // Windows-home credential dirs beyond the shared list.
    const pathExists = this.#options.pathExists ?? existsSync;
    for (const dir of [joinHostPath(home, '.azure'), joinHostPath(home, '.kube')]) {
      if (pathExists(dir) && !masks.dirs.includes(dir)) masks.dirs.push(dir);
    }
    const dockerConfig = joinHostPath(home, '.docker', 'config.json');
    if (pathExists(dockerConfig) && !masks.files.includes(dockerConfig)) masks.files.push(dockerConfig);

    const ensureDir = this.#options.ensureDirImpl ?? ((path: string) => mkdirSync(path, { recursive: true }));
    const tmpWsl = translate(tmp);
    try {
      ensureDir(joinHostPath(tmp, 'daedalus-sandbox-home'));
      ensureDir(joinHostPath(tmp, 'daedalus-cache'));
      ensureDir(joinHostPath(tmp, 'daedalus-npm-cache'));
    } catch (error) {
      throw new SandboxUnavailableError(`could not create sandbox home/cache dirs in tmp "${tmp}": ${error instanceof Error ? error.message : String(error)}`);
    }

    // Empty mask source in tmp, re-bound read-only over itself inside
    // the sandbox (see wslBwrapArgs) so it cannot be tampered with
    // through the writable tmp bind.
    const maskSource = joinHostPath(tmp, 'daedalus-sandbox-mask');
    if (masks.files.length > 0) {
      try {
        if (this.#options.writeMaskFileImpl) this.#options.writeMaskFileImpl(maskSource);
        else {
          let reusable = false;
          try { reusable = statSync(maskSource).size === 0; } catch { /* create below */ }
          if (!reusable) {
            try { chmodSync(maskSource, 0o600); } catch { /* absent */ }
            writeFileSync(maskSource, '', { mode: 0o444 });
            chmodSync(maskSource, 0o444);
          }
        }
      } catch (error) {
        throw new SandboxUnavailableError(`could not create sandbox mask file in tmp "${tmp}": ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    const env: NodeJS.ProcessEnv = {};
    for (const [name, value] of Object.entries(input.env)) {
      if (value !== undefined && !WSL_DROPPED_ENV.has(name.toUpperCase())) env[name] = value;
    }
    env.PATH = WSL_LINUX_PATH;
    env.HOME = `${tmpWsl}/daedalus-sandbox-home`;
    env.TMPDIR = tmpWsl;
    env.XDG_CACHE_HOME = `${tmpWsl}/daedalus-cache`;
    env.npm_config_cache = `${tmpWsl}/daedalus-npm-cache`;

    const command = isWindowsPath(input.command) ? translate(input.command) : input.command;
    const args = [
      '-d', detection.distro, '-e', 'bwrap',
      ...wslBwrapArgs({
        workspaceWsl: translate(workspace),
        tmpWsl,
        cwdWsl: translate(cwd),
        maskDirsWsl: masks.dirs.map(translate),
        maskFilesWsl: masks.files.map(translate),
        maskSourceWsl: translate(maskSource),
        env,
        command,
        args: input.args,
        procMode: detection.procMode,
      }),
    ];
    return {
      command: detection.wslPath,
      args,
      cwd: input.cwd,
      // Host env for wsl.exe itself; the sandbox env travels via
      // bwrap --clearenv/--setenv. WSLENV is blanked so wsl.exe does
      // not forward Windows variables into the distro.
      env: { ...input.env, WSLENV: '' },
      sandboxed: true,
      backend: this.name,
      cleanup: async () => undefined,
    };
  }
}

class UnavailableBackend implements SandboxBackend {
  readonly name = 'unavailable';
  readonly #reason: string;
  constructor(reason: string) {
    this.#reason = reason;
  }
  async check(): Promise<{ available: boolean; reason?: string }> {
    return { available: false, reason: this.#reason };
  }
  async prepare(): Promise<PreparedSpawn> {
    throw new SandboxUnavailableError(this.#reason);
  }
}

export function defaultSandboxBackend(platform: NodeJS.Platform = process.platform): SandboxBackend {
  if (platform === 'linux') return new BubblewrapBackend();
  if (platform === 'darwin') return new SeatbeltBackend();
  if (platform === 'win32') return new WslBackend();
  return new UnavailableBackend(`no OS sandbox backend for platform "${platform}" yet (Linux bubblewrap, macOS Seatbelt, and Windows WSL2+bubblewrap are implemented; macOS and Windows are BELUM DIUJI live)`);
}

/**
 * The single spawn gate. Returns a prepared (sandboxed) spawn, or
 * throws SandboxUnavailableError — callers must not fall back to an
 * unsandboxed spawn. The explicit DAEDALUS_SANDBOX=off opt-out is the
 * only unsandboxed path and it never applies to Auto.
 */
export async function prepareSandboxedSpawn(
  input: SandboxPrepareInput,
  backend: SandboxBackend = defaultSandboxBackend(),
): Promise<PreparedSpawn> {
  if (sandboxOptedOut()) {
    if (input.mode === 'manual') {
      return {
        command: input.command,
        args: input.args,
        cwd: input.cwd,
        env: input.env,
        sandboxed: false,
        backend: 'none (DAEDALUS_SANDBOX=off)',
        warning: 'WARNING: DAEDALUS_SANDBOX=off — this Manual command ran WITHOUT the OS sandbox, with your full user authority.',
        cleanup: async () => undefined,
      };
    }
    throw new SandboxUnavailableError('DAEDALUS_SANDBOX=off is set, but the opt-out never applies to Auto mode; unset it or switch to Manual');
  }
  const status = await backend.check();
  if (!status.available) {
    throw new SandboxUnavailableError(status.reason ?? `${backend.name} backend unavailable`);
  }
  return backend.prepare(input);
}
