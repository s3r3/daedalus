import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { SeatbeltBackend, prepareSandboxedSpawn } from '../src/index.ts';

/**
 * Live macOS Seatbelt tests (Fase 1.5, item 4).
 *
 * The Seatbelt profile in core/src/sandbox.ts was previously only
 * unit-tested as text (BELUM DIUJI — no Mac in the dev environment).
 * This suite actually runs commands under /usr/bin/sandbox-exec and
 * proves the four policy claims end-to-end. It runs in CI on
 * macos-latest (see the `sandbox-macos` job in .github/workflows/ci.yml)
 * and is skipped everywhere else.
 *
 * Profile-order note (why the masks hold): seatbeltProfile() emits
 * `(deny default)`, then `(allow file-read*)` and the workspace/tmp
 * `(allow file-write* ...)`, and only THEN the credential-mask
 * `(deny file-read* file-write* ...)` rules. SBPL evaluation is
 * last-matching-rule-wins, so the later mask denies override the
 * earlier broad allows. With an empty domain allowlist the profile
 * contains no network allow rules at all, so `(deny default)` blocks
 * outbound connections (mach-lookup stays allowed for system
 * services, but that does not open a socket).
 *
 * Fixture layout — everything lives under one mkdtemp root, but the
 * sandbox tmpDir passed to prepareSandboxedSpawn is a dedicated
 * subdir, NOT os.tmpdir(): the profile allows writes under
 * workspaceRoot and tmpDir only, so `home/` and `outside/` (siblings
 * of both) are genuinely outside the writable set even though the
 * fixture root itself sits under the system tmp dir. On macOS
 * os.tmpdir() is under /var/folders and /tmp is a symlink to
 * /private/tmp; prepareSandboxedSpawn/seatbeltProfile canonicalize
 * with realpathSync, and the kernel matches Seatbelt paths against
 * the resolved vnode path, so passing the non-canonical fixture
 * paths to the child commands below is fine.
 */

const isDarwin = process.platform === 'darwin';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type Fixture = {
  root: string;
  home: string;
  workspace: string;
  sandboxTmp: string;
  outside: string;
  sshKey: string;
};

function makeFixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'dae-seatbelt-live-'));
  dirs.push(root);
  const home = join(root, 'home');
  const workspace = join(root, 'workspace');
  const sandboxTmp = join(root, 'sandbox-tmp');
  const outside = join(root, 'outside');
  for (const dir of [join(home, '.ssh'), workspace, sandboxTmp, outside]) {
    mkdirSync(dir, { recursive: true });
  }
  const sshKey = join(home, '.ssh', 'id_test');
  writeFileSync(sshKey, 'FAKE-PRIVATE-KEY');
  return { root, home, workspace, sandboxTmp, outside, sshKey };
}

type RunResult = { status: number | null; output: string };

async function runSeatbelted(fixture: Fixture, command: string, args: string[]): Promise<RunResult> {
  const prepared = await prepareSandboxedSpawn(
    {
      command,
      args,
      cwd: fixture.workspace,
      workspaceRoot: fixture.workspace,
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
      mode: 'auto',
      allowedDomains: [],
      homeDir: fixture.home,
      tmpDir: fixture.sandboxTmp,
    },
    new SeatbeltBackend(),
  );
  expect(prepared.sandboxed).toBe(true);
  expect(prepared.backend).toBe('seatbelt');
  expect(prepared.command).toBe('/usr/bin/sandbox-exec');
  try {
    const result = spawnSync(prepared.command, prepared.args, {
      cwd: prepared.cwd,
      env: prepared.env,
      encoding: 'utf8',
      timeout: 20_000,
    });
    return { status: result.status, output: `${result.stdout ?? ''}${result.stderr ?? ''}` };
  } finally {
    await prepared.cleanup();
  }
}

// Skipped with a clear reason on non-macOS: Seatbelt/sandbox-exec only
// exists on darwin; the Linux equivalent is the bubblewrap live suite
// in sandbox.test.ts.
describe.skipIf(!isDarwin)(
  `sandbox live on macOS/Seatbelt (Fase 1.5)${isDarwin ? '' : ` — SKIPPED: requires macOS (darwin) sandbox-exec, this host is ${process.platform}`}`,
  () => {
    test('backend check: /usr/bin/sandbox-exec is available', async () => {
      const status = await new SeatbeltBackend().check();
      if (!status.available) throw new Error(`Seatbelt backend unavailable on this Mac: ${status.reason}`);
      expect(status.available).toBe(true);
    });

    test('reading ~/.ssh/id_test fails inside the sandbox', async () => {
      const fixture = makeFixture();
      const result = await runSeatbelted(fixture, '/bin/cat', [fixture.sshKey]);
      expect(result.status).not.toBe(0);
      expect(result.output).not.toContain('FAKE-PRIVATE-KEY');
    });

    test('writing inside the workspace succeeds', async () => {
      const fixture = makeFixture();
      const result = await runSeatbelted(fixture, process.execPath, [
        '-e',
        "require('node:fs').writeFileSync('inside.txt', 'ok')",
      ]);
      expect(result.status, result.output).toBe(0);
      expect(readFileSync(join(fixture.workspace, 'inside.txt'), 'utf8')).toBe('ok');
    });

    test('writing outside workspace and sandbox tmp fails', async () => {
      const fixture = makeFixture();
      const outsidePath = join(fixture.outside, 'escape.txt');
      const result = await runSeatbelted(fixture, process.execPath, [
        '-e',
        `require('node:fs').writeFileSync(${JSON.stringify(outsidePath)}, 'escape')`,
      ]);
      expect(result.status).not.toBe(0);
      expect(existsSync(outsidePath)).toBe(false);
    });

    test('network is off with an empty domain allowlist', async () => {
      const fixture = makeFixture();
      const result = await runSeatbelted(fixture, process.execPath, [
        '-e',
        "fetch('https://example.com', { signal: AbortSignal.timeout(8000) })"
          + ".then((r) => console.log('status', r.status))"
          + ".catch((e) => { console.error(e.cause?.code || e.message); process.exit(2); })",
      ]);
      expect(result.status).not.toBe(0);
      expect(result.output).not.toContain('status 200');
    });
  },
);
