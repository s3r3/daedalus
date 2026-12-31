# Native sandbox verification

The OS sandbox (Fase 1.5, `core/src/sandbox.ts`) has two parts that
cannot be fully verified in the development VM:

- `@anthropic-ai/sandbox-runtime` installs there and its
  `checkDependencies()` passes, but an actual wrapped command fails —
  the VM is itself sandboxed, so nested bubblewrap/seccomp is denied.
  That is why the Linux backend drives bubblewrap directly and
  sandbox-runtime sits behind the `SandboxBackend` seam.
- The domain allowlist proxy is unit-tested against a local fixture
  server; a real public domain needs a machine with normal egress.

macOS Seatbelt is covered by CI instead: the `sandbox-macos` job in
`.github/workflows/ci.yml` runs `core/tests/sandbox-macos-live.test.ts`
on `macos-latest` (credential read denied, writes confined to the
workspace, network off with an empty allowlist). That test file skips
itself on non-darwin hosts.

## Run it (Arch laptop, one command)

Prerequisites (sandbox-runtime's Linux deps):

```bash
sudo pacman -S bubblewrap socat ripgrep
```

Then, from the repo root:

```bash
bash scripts/verify-sandbox-native.sh
```

The script never aborts on a failed check. It verifies, in order:

1. **bubblewrap + user namespaces** — `bwrap` present,
   `user.max_user_namespaces` non-zero,
   `kernel.unprivileged_userns_clone=1` where that sysctl exists, and
   a functional `--unshare-all` probe mirroring `probeBwrap()` in
   `core/src/sandbox.ts`.
2. **sandbox-runtime** — installs the pinned
   `@anthropic-ai/sandbox-runtime@0.0.84` into a temp dir (the repo
   is not touched), then runs wrapped commands against a fixture
   home/workspace: reading `~/.ssh/id_test` (fake key) must fail,
   writing outside the workspace must fail, writing inside must
   succeed. A sanity command runs first so a totally broken sandbox
   cannot make the "must fail" checks pass for the wrong reason.
3. **Daedalus allowlist, real domain** — uses the built core
   (`core/dist/sandbox.js`; the script builds core first if missing)
   with `allowedDomains: ['registry.npmjs.org']`:
   `https://registry.npmjs.org/` must succeed through the allowlist
   proxy and a CONNECT to `example.com:443` must be refused with the
   proxy's 403. Needs internet access.

Each check prints one `PASS|FAIL|SKIP <name> — <detail>` line. Paste
the final `SUMMARY` block back when reporting results. Exit code is 1
if any check FAILed, else 0. Set `KEEP_VERIFY_TMP=1` to keep the
temp fixtures/probes for debugging.

## Reading failures

- `FAIL bwrap-probe` / `FAIL userns-*` — unprivileged user namespaces
  are restricted on this machine; both sandbox-runtime and the
  Daedalus bubblewrap backend need them, and Daedalus fails closed
  without them.
- `FAIL srt-dep-socat` / `FAIL srt-dep-rg` — install the missing
  package (see prerequisites); sandbox-runtime needs both.
- `FAIL srt-*` with "sandbox not functional" — sandbox-runtime could
  not run a wrapped command at all; the detail line carries its
  error. This is the expected result inside the dev VM (nested
  sandbox), not on native hardware.
- `FAIL daedalus-allowlist-allowed` — check plain internet egress
  first (`curl -I https://registry.npmjs.org/`); the allowlist proxy
  dials the domain directly from the host process.
- `FAIL daedalus-allowlist-refused` — the proxy did not return its
  403 for a non-allowlisted domain; treat as a real policy bug.
