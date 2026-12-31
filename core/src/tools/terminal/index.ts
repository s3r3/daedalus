import { spawn } from 'node:child_process';
import type { ToolResultStatus } from '../../contracts.ts';
import type { ToolDefinition } from '../registry.ts';
import { clampCallTimeoutMs } from '../registry.ts';
import { pathInWorkspace } from '../filesystem/index.ts';
import { approvedChildEnvNames, childEnv } from '../../secrets.ts';
import { prepareSandboxedSpawn, parseSandboxAllowedDomains, SandboxUnavailableError, type SandboxBackend } from '../../sandbox.ts';
import type { AgentMode } from '../../contracts.ts';

// composer, flutter, django-admin, and docker are allowlisted so the
// scaffold recipes (Laravel, Flutter, Django, and the database Compose
// stacks) can run their official commands through run_command; the list
// already trusts npx/make/cargo, which execute arbitrary code too.
export const SANDBOX_ALLOWLIST = ['git','node','npm','npx','ls','cat','echo','sleep','python','python3','pytest','tsc','eslint','make','cargo','go','composer','flutter','django-admin','docker','ng','yarn','pnpm','bun','vite','ts-node'];
export const INTERACTIVE_FLAG_RE = /(^|\s)-{1,2}(i|interactive|editor|verbose|debug)(\s|$)/;
export function isBlocked(command: string, args: string[]): boolean {
  if (['ssh','sudo','su','scp','rsync'].includes(command)) return true;
  if (command === 'git' && /^(init|clone|commit|push|pull|merge|rebase|reset|cherry-pick|tag|branch)$/.test(args[0] ?? '')) return true;
  return false;
}
export function killGroup(child: { pid?: number; kill?: (signal?: NodeJS.Signals) => boolean }): void {
  try { if (child.pid && process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL'); } catch { /* group already ended */ }
  try { child.kill?.('SIGKILL'); } catch { /* child already ended */ }
}

const SIGNAL_NAMES: Record<number, NodeJS.Signals> = {
  1: 'SIGHUP', 2: 'SIGINT', 3: 'SIGQUIT', 6: 'SIGABRT', 9: 'SIGKILL',
  11: 'SIGSEGV', 13: 'SIGPIPE', 15: 'SIGTERM',
};

type Exec = { status: ToolResultStatus; output: string; truncated: boolean; meta: Record<string, unknown> };

export type RunOptions = {
  timeoutMs?: number;
  signal?: AbortSignal;
  outputLimit?: number;
  /** Legacy host flag; sandbox is on unless explicitly false (Manual-only opt-out). */
  sandbox?: boolean;
  envNames?: string[];
  onOutput?: (chunk: string) => void;
  workspaceRoot?: string;
  mode?: AgentMode;
  sandboxBackend?: SandboxBackend;
  sandboxAllowedDomains?: string[];
  homeDir?: string;
  tmpDir?: string;
};

/**
 * Commands that typically need network. Inside the sandbox they only
 * work when the user allowlisted the registry domains
 * (DAEDALUS_SANDBOX_ALLOWED_DOMAINS); the hint below makes that path
 * explicit instead of letting installs fail mysteriously.
 */
export function looksLikeNetworkCommand(command: string, args: string[]): boolean {
  const first = args.find((arg) => !arg.startsWith('-')) ?? '';
  if (['npm', 'yarn', 'pnpm', 'bun'].includes(command)) return ['install', 'ci', 'add', 'update', 'create', 'dlx', 'exec'].includes(first) || command === 'npx';
  if (command === 'npx') return true;
  if (command === 'composer') return ['install', 'update', 'create-project', 'require'].includes(first);
  if (command === 'flutter') return ['create', 'pub'].includes(first) || args.includes('get');
  if (command === 'cargo') return ['fetch', 'add', 'install'].includes(first);
  if (command === 'go') return first === 'mod' || first === 'get' || first === 'install';
  if (command === 'docker') return ['pull', 'build', 'compose'].includes(first);
  if (command === 'pip' || command === 'pip3') return first === 'install';
  if ((command === 'python' || command === 'python3') && args.includes('pip')) return args.includes('install');
  return false;
}

export const SANDBOX_NETWORK_HINT =
  'sandbox network is OFF by default: if this command needs a package registry, the user must allowlist its domain via DAEDALUS_SANDBOX_ALLOWED_DOMAINS (e.g. registry.npmjs.org for npm, pypi.org,files.pythonhosted.org for pip, packagist.org,repo.packagist.org for composer) and restart the daemon.';

export async function run(command: string, args: string[], cwd: string, opts: RunOptions = {}): Promise<Exec> {
  const limit = opts.outputLimit ?? 16_000;
  // Fase 1.2: children always get the allowlisted environment
  // (PATH/HOME/LANG/TERM/TMPDIR + user-approved names).
  const env = childEnv({ requestedNames: opts.envNames });
  let prepared;
  try {
    if (opts.sandbox === false && opts.mode !== 'manual') {
      throw new SandboxUnavailableError('sandbox disabled by host config; the opt-out never applies outside Manual mode');
    }
    prepared = opts.sandbox === false
      ? { command, args, cwd, env, sandboxed: false, backend: 'none (host config)', warning: 'WARNING: sandbox disabled by host config — this Manual command ran WITHOUT the OS sandbox.', cleanup: async () => undefined }
      : await prepareSandboxedSpawn(
          {
            command, args, cwd,
            workspaceRoot: opts.workspaceRoot ?? cwd,
            env, mode: opts.mode,
            allowedDomains: opts.sandboxAllowedDomains,
            homeDir: opts.homeDir,
            tmpDir: opts.tmpDir,
          },
          opts.sandboxBackend,
        );
  } catch (error) {
    if (error instanceof SandboxUnavailableError) {
      return { status: 'denied', output: error.message, truncated: false, meta: { reason: 'sandbox_unavailable', killed: false } };
    }
    return { status: 'error', output: `sandbox preparation failed: ${String(error)}`, truncated: false, meta: { reason: 'sandbox_error', killed: false } };
  }
  return new Promise((resolve) => {
    const child = spawn(prepared.command, prepared.args, { cwd: prepared.cwd, env: prepared.env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    let output = ''; let killed = false; let settled = false;
    const finish = (result: Exec) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void prepared.cleanup().catch(() => undefined);
      resolve({
        ...result,
        output: prepared.warning ? `${prepared.warning}\n${result.output}` : result.output,
        meta: { ...result.meta, sandboxed: prepared.sandboxed, sandbox_backend: prepared.backend },
      });
    };
    const timer = setTimeout(() => { killed = true; killGroup(child); }, opts.timeoutMs ?? 10_000);
    const consume = (chunk: Buffer) => { const text = chunk.toString(); output += text; opts.onOutput?.(text); if (output.length > limit * 2 && !killed) { killed = true; killGroup(child); } };
    child.stdout?.on('data', consume); child.stderr?.on('data', consume);
    opts.signal?.addEventListener('abort', () => { killed = true; killGroup(child); }, { once: true });
    // A signal that aborted before the spawn (sticky cancel) never fires
    // the listener above; honour it immediately instead of running on.
    if (opts.signal?.aborted) { killed = true; killGroup(child); }
    child.on('error', (error) => finish({ status: killed ? 'timeout' : 'error', output: killed ? 'execution cancelled or timed out' : String(error), truncated: false, meta: { killed } }));
    child.on('close', (code, signal) => {
      const truncated = output.length > limit;
      // bubblewrap reports a sandboxed command's signal death as exit
      // code 128+signum; normalize back to exit_code null + signal so
      // callers keep distinguishing signal deaths from plain exits.
      let exitCode = code;
      let exitSignal: NodeJS.Signals | null = signal;
      if (prepared.sandboxed && !signal && code !== null && code > 128 && code <= 192) {
        const signalName = SIGNAL_NAMES[code - 128];
        if (signalName) { exitCode = null; exitSignal = signalName; }
      }
      finish({ status: killed ? 'timeout' : code === 0 ? 'ok' : 'error', output: truncated ? `${output.slice(0, limit)}\n…[truncated]` : output, truncated, meta: { exit_code: exitCode, signal: exitSignal, killed, pid: child.pid } });
    });
  });
}

export const runCommandTool: ToolDefinition = {
  name: 'run_command', description: 'Run an allowlisted process in the workspace with timeout, cancellation, output cap, and process-group cleanup. ALLOWLIST ONLY: git, node, npm, npx, ls, cat, echo, sleep, python, python3, pytest, tsc, eslint, make, cargo, go, composer, flutter, django-admin, docker, ng, yarn, pnpm, bun, vite, ts-node. Shells (sh, bash, zsh, cmd, powershell) are NEVER allowed — call the command directly, e.g. command="echo" args=["hello"], never command="sh" args=["-c", "echo hello"]. Commands run inside an OS sandbox: writes only in the workspace and tmp, credential files (~/.ssh, .env, providers.json) are masked, and network is OFF unless the user allowlisted domains via DAEDALUS_SANDBOX_ALLOWED_DOMAINS — package installs need that allowlist. Long-running foreground work — project generators (create-next-app, composer create-project, flutter create) — must pass timeout_ms (honored up to 600000) instead of dying on the 10s default; output streams back while it runs. Work that should keep going while you do other things (package installs, dev servers) goes in the background instead: pass background: true to get a job id back immediately, then poll command_status / stop it with command_kill. Never background with the shell &.', mutating: true, timeoutMs: 10_000,
  inputSchema: { type: 'object', required: ['command','args'], properties: { command: { type: 'string' }, args: { type: 'array', items: { type: 'string' } }, cwd: { type: 'string' }, timeout_ms: { type: 'number', description: 'Optional per-call budget in milliseconds for long foreground commands (generators, installs); clamped to 600000. Omit for quick commands.' }, env: { type: 'array', items: { type: 'string' }, description: 'Names of environment variables to pass through to the child. Only names the user approved via DAEDALUS_CHILD_ENV_ALLOW are honoured; values come from the daemon environment. Default child env is PATH/HOME/LANG/TERM/TMPDIR only.' }, background: { type: 'boolean', description: 'Start the process as a background job and return its job id immediately instead of waiting (installs, servers, watchers). Poll with command_status; the job is killed automatically when the task ends. At most 3 background jobs run at once per task.' } }, additionalProperties: false },
  async execute(args, context) {
    const a = args as { command?: unknown; args?: unknown; cwd?: unknown; timeout_ms?: unknown; background?: unknown; env?: unknown };
    if (typeof a.command !== 'string' || !Array.isArray(a.args) || !a.args.every((x) => typeof x === 'string')) return { call_id: '', status: 'error', output: 'command must be a string and args an array of strings', truncated: false, meta: {} };
    const allowlist = process.env.DAEDALUS_CMD_ALLOWLIST?.split(',') ?? SANDBOX_ALLOWLIST;
    if (!allowlist.includes(a.command) || INTERACTIVE_FLAG_RE.test((a.args as string[]).join(' ')) || isBlocked(a.command, a.args as string[])) {
      const hint = ['sh', 'bash', 'zsh', 'fish', 'cmd', 'powershell'].includes(a.command)
        ? ` Do NOT retry with another shell — shells are never allowlisted. Call the allowlisted command directly instead (e.g. command='echo', args=['hello'] instead of command='sh', args=['-c', 'echo hello']).`
        : '';
      return { call_id: '', status: 'denied', output: `'${a.command}' is not allowed.${hint} Allowlist: ${allowlist.join(', ')}`, truncated: false, meta: { allowlist } };
    }
    const envNames = Array.isArray(a.env) && a.env.every((x) => typeof x === 'string') ? (a.env as string[]) : [];
    const unapproved = envNames.filter((name) => !approvedChildEnvNames().includes(name));
    if (unapproved.length > 0) {
      return { call_id: '', status: 'denied', output: `environment variable(s) not approved for passthrough: ${unapproved.join(', ')}. The user approves names via DAEDALUS_CHILD_ENV_ALLOW; approved now: ${approvedChildEnvNames().join(', ') || '(none)'}.`, truncated: false, meta: { unapproved_env: unapproved } };
    }
    let cwd = context.workspaceRoot;
    try { if (typeof a.cwd === 'string') cwd = await pathInWorkspace(context.workspaceRoot, a.cwd); } catch (error) { return { call_id: '', status: 'denied', output: String(error), truncated: false, meta: {} }; }
    if (a.background === true) {
      // Same allowlist/cwd discipline as the foreground path; only the
      // waiting differs. The job ignores the call's abort signal and its
      // timeout budget: its lifetime is the task's, managed by the job
      // manager (poll command_status, command_kill, task end).
      if (!context.jobs) return { call_id: '', status: 'error', output: 'background jobs are not available in this execution context (the host provided no job manager)', truncated: false, meta: { reason: 'jobs_unavailable' } };
      let started;
      try {
        started = await context.jobs.start({ taskId: context.taskId ?? 'default', command: a.command, args: a.args as string[], cwd, sandbox: context.sandbox, envNames, workspaceRoot: context.workspaceRoot, mode: context.mode, sandboxBackend: context.sandboxBackend, sandboxAllowedDomains: context.sandboxAllowedDomains });
      } catch (error) {
        if (error instanceof SandboxUnavailableError) {
          return { call_id: '', status: 'denied', output: error.message, truncated: false, meta: { reason: 'sandbox_unavailable' } };
        }
        throw error;
      }
      if (!started.ok) {
        return {
          call_id: '',
          status: 'error',
          output: `background job limit reached: ${started.running} of ${started.max} jobs already running for this task. Poll command_status for one to finish or command_kill one before starting another.`,
          truncated: false,
          meta: { reason: 'job_limit', running: started.running, max: started.max },
        };
      }
      const job = started.job;
      return {
        call_id: '',
        status: 'ok',
        output: `started background job ${job.id}: ${[a.command, ...(a.args as string[])].join(' ')} (cwd ${cwd})\nPoll it with command_status (${job.id}) — do useful work between polls and never poll in a tight loop. The job keeps running after this call returns and is killed automatically when the task ends; stop it sooner with command_kill.${looksLikeNetworkCommand(a.command, a.args as string[]) && (context.sandboxAllowedDomains ?? parseSandboxAllowedDomains()).length === 0 ? `\nNote: ${SANDBOX_NETWORK_HINT}` : ''}`,
        truncated: false,
        meta: { background: true, job_id: job.id, command: a.command, cwd },
      };
    }
    // Host context wins; otherwise the call's own timeout_ms request
    // (clamped to the 600s cap) raises the 10s default for this call.
    const timeoutMs = context.timeoutMs ?? clampCallTimeoutMs(a.timeout_ms);
    const result = await run(a.command, a.args as string[], cwd, { timeoutMs, signal: context.signal, sandbox: context.sandbox, envNames, onOutput: context.onOutput, workspaceRoot: context.workspaceRoot, mode: context.mode, sandboxBackend: context.sandboxBackend, sandboxAllowedDomains: context.sandboxAllowedDomains });
    if (result.status === 'error' && looksLikeNetworkCommand(a.command, a.args as string[]) && (context.sandboxAllowedDomains ?? parseSandboxAllowedDomains()).length === 0) {
      result.output = `${result.output}\n${SANDBOX_NETWORK_HINT}`;
    }
    return { call_id: '', ...result };
  },
};

export { gitStatusTool, gitDiffTool } from './git.ts';
export {
  BackgroundJobManager,
  JOB_OUTPUT_BUFFER_CHARS,
  JOB_STATUS_DEFAULT_TAIL_CHARS,
  JOB_TEARDOWN_DRAIN_MS,
  JOB_STATUS_MAX_TAIL_CHARS,
  MAX_BACKGROUND_JOBS_PER_TASK,
  commandKillTool,
  commandStatusTool,
  type BackgroundJob,
  type BackgroundJobHooks,
  type BackgroundJobState,
  type StartJobResult,
} from './jobs.ts';
