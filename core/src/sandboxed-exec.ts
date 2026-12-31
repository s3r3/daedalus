import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { tmpdir } from 'node:os';
import { childEnv } from './secrets.ts';
import { prepareSandboxedSpawn, type SandboxBackend } from './sandbox.ts';

/**
 * Capture-style spawn through the Fase 1.5 OS sandbox, for host-side
 * helpers the agent can influence indirectly: project hooks, LSP
 * servers, ripgrep, LibreOffice/sidecar render-convert helpers.
 * Same policy as run_command (write workspace + tmp only, credential
 * paths masked, network off unless allowlisted) and fail closed:
 * when no backend can enforce it, this throws SandboxUnavailableError
 * instead of running unsandboxed. Callers decide how that failure
 * surfaces (hook = recorded error, helper = honest unavailable).
 *
 * Documented exceptions that legitimately cannot use this gate are
 * listed in docs/limitations-and-future-work.md (screenshot browser
 * needs host loopback, PowerPoint COM is Windows-native, research
 * curl is SSRF-pinned network fetch, git worktree orchestration
 * writes the main repo by design, human web terminal).
 */

export type SandboxedCaptureOptions = {
  /** Writable root; defaults to cwd, then the system tmp dir. */
  workspaceRoot?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  /** Written to stdin, then stdin is closed. */
  input?: string;
  maxBuffer?: number;
  detached?: boolean;
  backend?: SandboxBackend;
  allowedDomains?: string[];
  homeDir?: string;
};

export type SandboxedCaptureResult = {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  sandboxed: boolean;
  backend: string;
};

export async function spawnSandboxedChild(
  command: string,
  args: string[],
  options: SandboxedCaptureOptions = {},
): Promise<{ child: ChildProcessWithoutNullStreams; sandboxed: boolean; backend: string; cleanup: () => Promise<void> }> {
  const cwd = options.cwd ?? options.workspaceRoot ?? tmpdir();
  const prepared = await prepareSandboxedSpawn(
    {
      command,
      args,
      cwd,
      workspaceRoot: options.workspaceRoot ?? cwd,
      env: options.env ?? childEnv(),
      allowedDomains: options.allowedDomains,
      homeDir: options.homeDir,
    },
    options.backend,
  );
  const child = spawn(prepared.command, prepared.args, {
    cwd: prepared.cwd,
    env: prepared.env,
    stdio: ['pipe', 'pipe', 'pipe'],
    ...(options.detached ? { detached: true } : {}),
  }) as ChildProcessWithoutNullStreams;
  return { child, sandboxed: prepared.sandboxed, backend: prepared.backend, cleanup: prepared.cleanup };
}

export async function runSandboxedCapture(
  command: string,
  args: string[],
  options: SandboxedCaptureOptions = {},
): Promise<SandboxedCaptureResult> {
  const { child, sandboxed, backend, cleanup } = await spawnSandboxedChild(command, args, options);
  const maxBuffer = options.maxBuffer ?? 32 * 1024 * 1024;
  return new Promise((resolvePromise) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    const finish = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      void cleanup();
      resolvePromise({ code, signal, stdout, stderr, timedOut, sandboxed, backend });
    };
    const timer = options.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          try {
            if (options.detached && child.pid) process.kill(-child.pid, 'SIGKILL');
            else child.kill('SIGKILL');
          } catch { /* already gone */ }
        }, options.timeoutMs)
      : undefined;
    timer?.unref?.();
    child.stdout.on('data', (chunk: Buffer) => { if (stdout.length < maxBuffer) stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk: Buffer) => { if (stderr.length < maxBuffer) stderr += chunk.toString('utf8'); });
    child.stdin.on('error', () => undefined);
    child.on('error', (error) => { stderr += String(error); finish(null, null); });
    child.on('close', (code, signal) => finish(code, signal));
    child.stdin.end(options.input ?? '');
  });
}
