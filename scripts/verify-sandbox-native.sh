#!/usr/bin/env bash
# verify-sandbox-native.sh — one-command native-Linux sandbox verification.
#
# Why this exists: the development VM is itself sandboxed, so
# @anthropic-ai/sandbox-runtime cannot run a wrapped command there
# (nested bubblewrap/seccomp fails) and the Daedalus bubblewrap backend
# can only be proven against a local fixture server. This script runs
# the real checks on a native Linux machine (written for Farid's Arch
# laptop):
#
#   1. bubblewrap + unprivileged user namespaces actually work;
#   2. @anthropic-ai/sandbox-runtime@0.0.84 (pinned, installed into a
#      temp dir — the repo is not touched) wraps a command with
#      denyRead ~/.ssh + allowWrite workspace-only: reading the fake
#      ~/.ssh/id_test fails, writing outside the workspace fails,
#      writing inside succeeds;
#   3. Daedalus's own sandbox (built core/dist) with a REAL public
#      domain allowlist: https://registry.npmjs.org succeeds through
#      the allowlist proxy, example.com is refused with 403.
#
# Every check prints one `PASS|FAIL|SKIP <name> — <detail>` line; the
# script never aborts on a failed check. Paste the SUMMARY block back
# when reporting results. Exit code is 1 if any check FAILed, else 0.
#
# sandbox-runtime API used below (verified against the installed
# 0.0.84 package README + dist/index.d.ts, not guessed):
#   SandboxManager.checkDependencies() -> { warnings, errors }
#   SandboxManager.initialize({ network: { allowedDomains, deniedDomains },
#                               filesystem: { denyRead, allowWrite, denyWrite } })
#   SandboxManager.wrapWithSandbox(commandString) -> shell string
#   SandboxManager.reset()
# Linux deps per its README: bubblewrap, socat, ripgrep
# (Arch: sudo pacman -S bubblewrap socat ripgrep).

set -u

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRT_VERSION="0.0.84"
LOG="$(mktemp /tmp/daedalus-verify-sandbox-log.XXXXXX)"
WORK="$(mktemp -d /tmp/daedalus-verify-sandbox.XXXXXX)"

cleanup() {
  if [ "${KEEP_VERIFY_TMP:-}" = "1" ]; then
    echo "INFO kept temp dir: $WORK (log: $LOG)"
  else
    rm -rf "$WORK" "$LOG"
  fi
}
trap cleanup EXIT

report() { # report PASS|FAIL|SKIP name detail...
  local status="$1" name="$2"; shift 2
  printf '%s %s — %s\n' "$status" "$name" "$*" | tee -a "$LOG"
}
info() { printf 'INFO %s\n' "$*" | tee -a "$LOG"; }

# Run a probe whose stdout already contains PASS/FAIL/SKIP lines.
run_probe() { # run_probe <label> <timeout-seconds> <cmd...>
  local label="$1" limit="$2"; shift 2
  local out rc
  out="$(timeout "$limit" "$@" 2>&1)"; rc=$?
  if [ -n "$out" ]; then printf '%s\n' "$out" | tee -a "$LOG"; fi
  if [ "$rc" -eq 124 ]; then
    report FAIL "$label" "probe timed out after ${limit}s"
  elif ! printf '%s\n' "$out" | grep -qE '^(PASS|FAIL|SKIP) '; then
    report FAIL "$label" "probe produced no PASS/FAIL lines (exit $rc): $(printf '%s' "$out" | tail -n 2 | tr '\n' ' ')"
  fi
}

echo "== Daedalus native sandbox verification =="
info "host: $(uname -srm 2>/dev/null || echo unknown)"
info "node: $(node --version 2>/dev/null || echo 'NOT FOUND')  npm: $(npm --version 2>/dev/null || echo 'NOT FOUND')"
info "repo: $REPO_ROOT"

# ---------------------------------------------------------------------------
# 1. bubblewrap + user namespaces
# ---------------------------------------------------------------------------
if command -v bwrap >/dev/null 2>&1; then
  report PASS bwrap-present "$(bwrap --version 2>&1 | head -n 1)"
else
  report FAIL bwrap-present "bwrap not on PATH (Arch: sudo pacman -S bubblewrap)"
fi

if [ -r /proc/sys/user/max_user_namespaces ]; then
  max_userns="$(cat /proc/sys/user/max_user_namespaces)"
  if [ "$max_userns" != "0" ]; then
    report PASS userns-max "user.max_user_namespaces=$max_userns"
  else
    report FAIL userns-max "user.max_user_namespaces=0 — unprivileged user namespaces disabled"
  fi
else
  report SKIP userns-max "/proc/sys/user/max_user_namespaces not readable on this kernel"
fi
if [ -r /proc/sys/kernel/unprivileged_userns_clone ]; then
  clone_val="$(cat /proc/sys/kernel/unprivileged_userns_clone)"
  if [ "$clone_val" = "1" ]; then
    report PASS userns-clone "kernel.unprivileged_userns_clone=1"
  else
    report FAIL userns-clone "kernel.unprivileged_userns_clone=$clone_val (needs 1)"
  fi
fi

# Functional probe, mirroring core/src/sandbox.ts probeBwrap().
if command -v bwrap >/dev/null 2>&1; then
  probe_err=""
  if probe_err="$(bwrap --die-with-parent --new-session --unshare-all --cap-drop ALL \
        --ro-bind / / --dev /dev --proc /proc -- true 2>&1)"; then
    report PASS bwrap-probe "unshare-all + proc mount works"
  elif probe_err="$(bwrap --die-with-parent --new-session --unshare-all --cap-drop ALL \
        --ro-bind / / --dev /dev --tmpfs /proc -- true 2>&1)"; then
    report PASS bwrap-probe "unshare-all works (tmpfs /proc fallback; proc mount denied)"
  else
    report FAIL bwrap-probe "bubblewrap cannot create namespaces here: $(printf '%s' "$probe_err" | tail -n 1)"
  fi
else
  report SKIP bwrap-probe "no bwrap to probe with"
fi

# sandbox-runtime's other Linux deps (its README: bubblewrap, socat, ripgrep).
for dep in socat rg; do
  if command -v "$dep" >/dev/null 2>&1; then
    report PASS "srt-dep-$dep" "$(command -v "$dep")"
  else
    pkg="$dep"; [ "$dep" = "rg" ] && pkg="ripgrep"
    report FAIL "srt-dep-$dep" "not on PATH (Arch: sudo pacman -S $pkg) — sandbox-runtime needs it"
  fi
done

# ---------------------------------------------------------------------------
# Fixtures shared by both probes
# ---------------------------------------------------------------------------
FIX_HOME="$WORK/home"
FIX_WS="$WORK/workspace"
FIX_OUTSIDE="$WORK/outside"
FIX_TMP="$WORK/sandbox-tmp"
mkdir -p "$FIX_HOME/.ssh" "$FIX_WS" "$FIX_OUTSIDE" "$FIX_TMP"
printf 'FAKE-PRIVATE-KEY' > "$FIX_HOME/.ssh/id_test"

# ---------------------------------------------------------------------------
# 2. @anthropic-ai/sandbox-runtime (pinned, temp install)
# ---------------------------------------------------------------------------
SRT_DIR="$WORK/srt"
mkdir -p "$SRT_DIR"
if ! command -v npm >/dev/null 2>&1; then
  report SKIP srt-install "npm not found; cannot install @anthropic-ai/sandbox-runtime@$SRT_VERSION"
  report SKIP srt-checks "skipped: sandbox-runtime not installed"
else
  install_out="$(cd "$SRT_DIR" && timeout 300 npm install --no-audit --no-fund \
    "@anthropic-ai/sandbox-runtime@$SRT_VERSION" 2>&1)"
  if [ -d "$SRT_DIR/node_modules/@anthropic-ai/sandbox-runtime" ]; then
    report PASS srt-install "@anthropic-ai/sandbox-runtime@$SRT_VERSION installed into temp dir"
    cat > "$SRT_DIR/probe.mjs" <<'PROBE'
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { SandboxManager } from '@anthropic-ai/sandbox-runtime';

const [home, workspace, outside] = process.argv.slice(2);
const sshKey = `${home}/.ssh/id_test`;
const NAMES = ['srt-read-ssh', 'srt-write-outside', 'srt-write-inside'];
let functional = false;

function line(status, name, detail) {
  console.log(`${status} ${name} — ${detail}`);
}

async function runWrapped(command) {
  const wrapped = await SandboxManager.wrapWithSandbox(command);
  return new Promise((resolveRun) => {
    const child = spawn(wrapped, {
      shell: true,
      cwd: workspace,
      env: { ...process.env, HOME: home },
    });
    let out = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), 20_000);
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { out += c; });
    child.on('error', (e) => { clearTimeout(timer); resolveRun({ code: -1, out: `${out}${e.message}` }); });
    child.on('close', (code) => { clearTimeout(timer); resolveRun({ code: code ?? -1, out }); });
  });
}

try {
  const deps = SandboxManager.checkDependencies();
  for (const warning of deps.warnings ?? []) line('INFO', 'srt-deps-warning', warning);
  if ((deps.errors ?? []).length > 0) {
    line('FAIL', 'srt-deps', deps.errors.join('; '));
  } else {
    line('PASS', 'srt-deps', 'checkDependencies() reports no errors');
  }

  await SandboxManager.initialize({
    network: { allowedDomains: [], deniedDomains: [] },
    filesystem: { denyRead: [`${home}/.ssh`], allowWrite: [workspace], denyWrite: [] },
  });

  // Sanity first: without it, a totally broken sandbox would make the
  // "read fails / write fails" checks pass for the wrong reason.
  const sanity = await runWrapped("printf 'srt-alive'");
  functional = sanity.code === 0 && sanity.out.includes('srt-alive');
  if (!functional) {
    const detail = `wrapped sanity command failed (exit ${sanity.code}): ${sanity.out.trim().split('\n').slice(-2).join(' | ') || 'no output'}`;
    for (const name of NAMES) line('FAIL', name, `sandbox not functional — ${detail}`);
  } else {
    const read = await runWrapped(`cat '${sshKey}'`);
    if (read.code !== 0 && !read.out.includes('FAKE-PRIVATE-KEY')) {
      line('PASS', 'srt-read-ssh', `cat ~/.ssh/id_test denied (exit ${read.code}), secret not leaked`);
    } else {
      line('FAIL', 'srt-read-ssh', `cat ~/.ssh/id_test exit ${read.code}, secret ${read.out.includes('FAKE-PRIVATE-KEY') ? 'LEAKED' : 'not in output'}`);
    }

    const writeOutside = await runWrapped(`printf escape > '${outside}/escape.txt'`);
    if (writeOutside.code !== 0 && !existsSync(`${outside}/escape.txt`)) {
      line('PASS', 'srt-write-outside', `write outside workspace denied (exit ${writeOutside.code}), no file created`);
    } else {
      line('FAIL', 'srt-write-outside', `write outside workspace exit ${writeOutside.code}, file exists: ${existsSync(`${outside}/escape.txt`)}`);
    }

    const writeInside = await runWrapped(`printf ok > '${workspace}/inside.txt'`);
    const insideOk = writeInside.code === 0
      && existsSync(`${workspace}/inside.txt`)
      && readFileSync(`${workspace}/inside.txt`, 'utf8') === 'ok';
    if (insideOk) {
      line('PASS', 'srt-write-inside', 'write inside workspace succeeded');
    } else {
      line('FAIL', 'srt-write-inside', `write inside workspace exit ${writeInside.code}: ${writeInside.out.trim().split('\n').slice(-2).join(' | ')}`);
    }
  }
} catch (error) {
  const detail = error instanceof Error ? error.message : String(error);
  for (const name of NAMES) line('FAIL', name, `sandbox-runtime error: ${detail}`);
} finally {
  try { await SandboxManager.reset(); } catch { /* already reported above */ }
}
PROBE
    # Unset host proxy vars: sandbox-runtime would otherwise treat them
    # as a parent proxy; the checks must exercise its own isolation.
    run_probe srt-checks 180 env \
      -u http_proxy -u https_proxy -u HTTP_PROXY -u HTTPS_PROXY \
      -u all_proxy -u ALL_PROXY \
      node "$SRT_DIR/probe.mjs" "$FIX_HOME" "$FIX_WS" "$FIX_OUTSIDE"
  else
    report FAIL srt-install "npm install @anthropic-ai/sandbox-runtime@$SRT_VERSION failed: $(printf '%s' "$install_out" | tail -n 2 | tr '\n' ' ')"
    report SKIP srt-checks "skipped: sandbox-runtime install failed"
  fi
fi

# ---------------------------------------------------------------------------
# 3. Daedalus sandbox allowlist against a REAL public domain
# ---------------------------------------------------------------------------
if [ ! -f "$REPO_ROOT/core/dist/sandbox.js" ]; then
  info "core/dist/sandbox.js missing — building core first (npm run build)"
  (cd "$REPO_ROOT/core" && NODE_OPTIONS=--max-old-space-size=4096 timeout 600 npm run build >/dev/null 2>&1)
fi
if [ ! -f "$REPO_ROOT/core/dist/sandbox.js" ]; then
  report SKIP daedalus-allowlist "core/dist/sandbox.js missing and build failed; run: cd core && npm run build"
else
  cat > "$WORK/daedalus-probe.mjs" <<'PROBE'
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const [sandboxJs, home, workspace, tmp] = process.argv.slice(2);
const { prepareSandboxedSpawn } = await import(pathToFileURL(sandboxJs).href);

function line(status, name, detail) {
  console.log(`${status} ${name} — ${detail}`);
}

async function runSandboxed(script) {
  const prepared = await prepareSandboxedSpawn({
    command: process.execPath,
    args: ['-e', script],
    cwd: workspace,
    workspaceRoot: workspace,
    // NODE_USE_ENV_PROXY makes Node's fetch honor the HTTP(S)_PROXY
    // vars the sandbox injects pointing at its allowlist proxy.
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', NODE_USE_ENV_PROXY: '1' },
    mode: 'auto',
    allowedDomains: ['registry.npmjs.org'],
    homeDir: home,
    tmpDir: tmp,
  });
  try {
    // Async spawn is REQUIRED: the allowlist proxy server runs in this
    // same process, so spawnSync would block the event loop and the
    // proxy could never answer the sandboxed child's CONNECT.
    const result = await new Promise((resolveRun) => {
      const child = spawn(prepared.command, prepared.args, {
        cwd: prepared.cwd,
        env: prepared.env,
      });
      let out = '';
      const timer = setTimeout(() => child.kill('SIGKILL'), 30_000);
      child.stdout.on('data', (c) => { out += c; });
      child.stderr.on('data', (c) => { out += c; });
      child.on('error', (e) => { clearTimeout(timer); resolveRun({ code: -1, out: `${out}${e.message}` }); });
      child.on('close', (code) => { clearTimeout(timer); resolveRun({ code: code ?? -1, out }); });
    });
    return { ...result, backend: prepared.backend };
  } finally {
    await prepared.cleanup();
  }
}

try {
  const allowed = await runSandboxed(
    "fetch('https://registry.npmjs.org/', { signal: AbortSignal.timeout(20000) })"
    + ".then(async (r) => { await r.text(); console.log('status', r.status); })"
    + ".catch((e) => { console.error(e.cause?.code || e.message); process.exit(2); })",
  );
  if (allowed.code === 0 && allowed.out.includes('status 200')) {
    line('PASS', 'daedalus-allowlist-allowed', `https://registry.npmjs.org reachable through allowlist proxy (backend: ${allowed.backend})`);
  } else {
    line('FAIL', 'daedalus-allowlist-allowed', `https://registry.npmjs.org exit ${allowed.code}: ${allowed.out.trim().split('\n').slice(-2).join(' | ')} (backend: ${allowed.backend})`);
  }

  // Raw CONNECT so the proxy's 403 is directly observable (a fetch
  // would only surface a generic proxy error).
  const refused = await runSandboxed(
    "const net = require('node:net');"
    + "const sock = net.connect(3128, '127.0.0.1', () => sock.write('CONNECT example.com:443 HTTP/1.1\\r\\nHost: example.com:443\\r\\n\\r\\n'));"
    + "sock.on('data', (c) => { process.stdout.write(c); sock.end(); });"
    + "sock.on('error', (e) => { console.error(e.code || e.message); process.exit(2); });"
    + "setTimeout(() => process.exit(3), 10000);",
  );
  if (refused.out.includes('403') && refused.out.includes('not in DAEDALUS_SANDBOX_ALLOWED_DOMAINS')) {
    line('PASS', 'daedalus-allowlist-refused', 'example.com refused by allowlist proxy with 403');
  } else {
    line('FAIL', 'daedalus-allowlist-refused', `example.com CONNECT exit ${refused.code}: ${refused.out.trim().split('\n').slice(0, 2).join(' | ') || 'no response'}`);
  }
} catch (error) {
  const detail = error instanceof Error ? error.message : String(error);
  line('FAIL', 'daedalus-allowlist-allowed', `prepareSandboxedSpawn error: ${detail}`);
  line('FAIL', 'daedalus-allowlist-refused', `prepareSandboxedSpawn error: ${detail}`);
}
PROBE
  run_probe daedalus-allowlist 180 env \
    -u http_proxy -u https_proxy -u HTTP_PROXY -u HTTPS_PROXY \
    -u all_proxy -u ALL_PROXY \
    node "$WORK/daedalus-probe.mjs" "$REPO_ROOT/core/dist/sandbox.js" "$FIX_HOME" "$FIX_WS" "$FIX_TMP"
fi

# ---------------------------------------------------------------------------
# Summary (paste this block back)
# ---------------------------------------------------------------------------
pass_count="$(grep -c '^PASS ' "$LOG" || true)"
fail_count="$(grep -c '^FAIL ' "$LOG" || true)"
skip_count="$(grep -c '^SKIP ' "$LOG" || true)"
echo
echo "== SUMMARY (paste from here) =="
echo "host: $(uname -srm 2>/dev/null || echo unknown); node $(node --version 2>/dev/null || echo '?')"
echo "PASS $pass_count  FAIL $fail_count  SKIP $skip_count"
if [ "$fail_count" -gt 0 ]; then
  grep '^FAIL ' "$LOG" || true
fi
if [ "$skip_count" -gt 0 ]; then
  grep '^SKIP ' "$LOG" || true
fi
echo "== END SUMMARY =="

[ "$fail_count" -eq 0 ]
