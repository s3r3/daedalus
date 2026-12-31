import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, connect, type Server, type Socket } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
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
 * (BELUM DIUJI — no Mac available); other platforms report
 * unavailable. The `SandboxBackend` interface is the seam where
 * sandbox-runtime can replace the direct backends later.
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
      if (statSync(file).isFile() && !files.includes(file) && !dirs.some((dir) => file.startsWith(`${dir}/`))) files.push(file);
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
  return new UnavailableBackend(`no OS sandbox backend for platform "${platform}" yet (Linux bubblewrap and macOS Seatbelt are implemented; Windows is BELUM DIUJI)`);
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
