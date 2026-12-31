# Limitations and Future Work

This document separates verified limitations from aspirations. It is part of the Phase 11 documentation preparation and must be updated after the live Phase 10 evaluation; it is not a final freeze statement.

**Update (2026-10-26):** repository state since the 2026-10-12 pass — core/ and server/ are back on GitHub main (reopened 2026-10-25) under a proprietary LICENSE covering core/ and server/ only; agent-loop reliability fixes F1–F10 plus Q6/Q7 are applied and verified; CI (scripts/check.sh), CodeQL, and Dependabot run on main; the native Rust Dae island Fase 1 skeleton is merged to main with its Hyprland live-test still pending; still open from audit v2 are S7/S5/S4, the partial S6/S1/S10 completions, and the Q1/Q5/Q8 server-contract round.

## Current blockers and unverified items

### Live evaluation result is model-limited

The 12-task evaluation suite, runner, aggregator, deterministic subset, and deterministic full dataset exist. Those deterministic runs use a scripted provider to validate fixtures, the agent loop, validation gating, recording, and aggregation. They are **not** evidence of live model performance.

The live 12-task run was completed on 2026-10-05 after `llm.ayid.cc.cd` recovered, using model `kgw/kilo-auto/free`. The retained dataset is `Daedalus/evaluation/reports/live-kilo-2026-10-05/`, with a deterministic-vs-live comparison in `Daedalus/evaluation/reports/aggregate-combined-2026-10-05/`. The live outcome was **0/12 success and 12/12 partial**, all classified as `validation_failed`: the model generally inspected the fixture but did not make the required file change before validation/recovery budgets ended. This is a valid negative result for that provider/model/configuration, not evidence that the deterministic harness result transfers to live models.

**Update (2026-10-08):** the harness defects that compounded that result — validation mis-scoping, read-loop stalls, missing per-task target anchoring, and per-turn context rebuilt from only the most recent observation — have since been fixed with regression tests, and live runs on a strong model through the same gateway have succeeded (TASK SUCCESS / VALIDATION PASSED on the owner's laptop, 2026-10-06; an end-to-end VM run completed in 113 seconds on 2026-10-08). The 0/12 remains the honest result for `kgw/kilo-auto/free` on the 2026-10-05 harness; it is no longer the standing live result.

### Native desktop tray is not bundled

The daemon lifecycle, tray menu model (Open CLI/Open Web/Status/Quit), capability detection, and fake-backend ordering tests are implemented. This build does **not** bundle a native tray backend, and the development VM is headless, so a real desktop icon and right-click Quit have not been verified. Headless behaviour intentionally reports the limitation and directs the user to `daedalus status` / `daedalus stop`.

### Tracked `.env` requires an owner decision

`Daedalus/.env` is present and tracked in this repository clone. Its contents are not reproduced in documentation. Treat any real credential that has ever been committed to a public/shared repository as exposed. The safe remediation is to rotate the provider key, remove `.env` from git tracking/history, and keep only `.env.example` with empty values. That remediation changes credentials and repository history, so it has not been performed as part of this documentation preparation.

**Update (2026-10-07):** the owner confirms the tracked key is a long-replaced example, not a live secret; rotation has in effect already happened. Removing `.env` from tracking remains optional tidiness and has still not been performed.

Also note: `.env.example` is only a template. The current entry points read process environment and do not automatically load `.env`; export the variables or configure providers through the server/Web registry.

## Functional and security limitations

### Local trust boundary, not multi-user security

The default server binds to `127.0.0.1`. Since 2026-12-31 every API endpoint requires the daemon token (256-bit, rotated on every start, stored mode `0600` in `daemon.json`; `Authorization: Bearer` for API clients, an origin-gated `/auth/bootstrap` + HttpOnly cookie for the Web UI, `?token=` for the WebSocket and direct GET downloads), on top of the Host/Origin guard, `Sec-Fetch-Site` cross-site rejection for state-changing requests, and CORS that reflects only allowed origins. This is still a local trust boundary, not multi-user security: there is no per-user authorization, any process running as the same OS user can read `daemon.json`, and there is no TLS. Do not expose the server to an untrusted network without adding real user authentication, TLS, and a deployment review.

### Workspace confinement is symlink-aware, with a residual race

Since Fase 1.3 (2026-12-31), core and server path checks share one confinement helper: the workspace root is canonicalized first (so a workspace reached through a symlink keeps working), existing target components are walked one by one, symlink components are resolved to their real location, and a not-yet-existing suffix is appended only under the nearest existing canonical ancestor. Reads, writes, listing, search, uploads/ZIP extraction, MCP config and path arguments, checkpoint backup/restore, and the Slide/Dokumen/Spreadsheet stores therefore reject `../` traversal, absolute paths outside the workspace, UNC spellings, and symlink components (including nested chains and broken final links) whose resolved target leaves the workspace. A legitimate symlink whose target stays inside the workspace keeps working for reads and writes; writes open the canonical target with `O_NOFOLLOW` where the platform exposes it, so a final component swapped for a symlink after resolution fails instead of being followed. ZIP archives containing Unix symlink entries are rejected outright.

Residual limits, stated plainly: Node's portable path APIs cannot atomically pin every ancestor directory, so an attacker who can concurrently rename an ancestor directory inside the workspace could still race the check (TOCTOU) for Daedalus's own file tools. Since Fase 1.5 (2026-12-31) the process boundary is closed for agent-spawned commands (see below), which also confines dynamically constructed paths inside those commands. Helper processes Daedalus itself invokes (LibreOffice/pdftoppm rendering and conversion, the spreadsheet sidecar and its `go build`, project hooks, LSP servers, ripgrep) now spawn through the same sandbox gate; the remaining documented exceptions are listed below. A configured MCP/LSP/hook command remains user-trusted config even though the process runs sandboxed. Windows drive/UNC spelling classification is unit-tested on Linux; live Windows behaviour is BELUM DIUJI.

### Command execution is allowlisted and OS-sandboxed (Linux verified; macOS CI-gated; Windows WSL2 backend BELUM DIUJI live)

`run_command` uses an executable allowlist, blocks known dangerous/interactive patterns, sets timeouts and output caps, supports cancellation, and kills process groups. Since Fase 1.2 (2026-12-31), agent-spawned child processes receive only an environment allowlist (PATH/HOME/LANG/TERM/TMPDIR plus user-approved names via `DAEDALUS_CHILD_ENV_ALLOW`), and registered secret values plus known credential shapes are redacted from tool results, the event log, and structured logs; the human's own Web terminal shell deliberately keeps the full user environment. Since Fase 1.4 (2026-12-31), every tool call additionally passes a harness-enforced permission engine (deny → ask → allow across mode matrix, protected paths, per-run rules, and a user-directory policy file): writes to credential stores and Daedalus/MCP/git config are denied even in Auto, shell-shaped commands and protected-path references escalate to approval that auto-approve and remembered grants cannot bypass.

Since Fase 1.5 (2026-12-31), foreground `run_command`, background jobs, `git_status`/`git_diff`, local MCP servers, project hooks (`.daedalus/hooks.json`), LSP servers, ripgrep search, the Web git surface, and Daedalus's own rendering/conversion helpers (LibreOffice/pdftoppm previews and PDF export, spreadsheet sidecar inject and its build-on-first-use `go build`, LibreOffice recalc) spawn inside an OS sandbox (`core/src/sandbox.ts`, capture helper `core/src/sandboxed-exec.ts`): filesystem writes only inside the workspace and the system tmp dir; `~/.ssh`, `~/.aws`, `~/.daedalus`, the workspace `.daedalus/`, `.env*` files, `providers.json`, `daemon.json`, `.git/config`, and `.git/hooks` are masked so dynamically constructed paths cannot read them; network is off by default (Linux network namespace) and only user-allowlisted domains (`DAEDALUS_SANDBOX_ALLOWED_DOMAINS`, comma-separated host globs) are reachable, through a Daedalus HTTP proxy that enforces the list — package installs therefore need their registry domain allowlisted (e.g. `registry.npmjs.org`), and the tool result says so when an install-shaped command fails with an empty allowlist. HOME and tool caches are redirected into tmp inside the sandbox. If no backend can enforce this on the machine, execution is rejected with a clear error and the command does not run — in Auto and Manual alike (a Manual approval approves the command, it does not waive the sandbox); Ask/Plan never execute commands. The only opt-out is the explicit `DAEDALUS_SANDBOX=off` daemon variable, which still never applies to Auto and prepends a warning to Manual command output.

Backend evidence: `@anthropic-ai/sandbox-runtime@0.0.84` (Apache-2.0) installs and passes its own dependency check in the development VM, but an actually wrapped command fails there (bubblewrap proc mount and the seccomp helper are blocked by the VM's container restrictions), so it could not be verified end-to-end and is not claimed. The Linux backend drives bubblewrap directly (mount/user/pid/network namespaces, capability drop) and is verified live in the VM; macOS uses a generated Seatbelt (`sandbox-exec`) profile with live tests gated to a macOS CI job (`sandbox-macos` in `.github/workflows/ci.yml`) — until that job is green on a real runner, macOS live behaviour is BELUM DIUJI; Windows has a WSL2 backend (bubblewrap inside a WSL2 distro, non-root user, WSL interop must be disabled so sandboxed commands cannot exec Windows binaries, domain allowlist unsupported and fail-closed there) that is mock/unit-tested only — live Windows behaviour is BELUM DIUJI and needs a dual-boot machine. `scripts/verify-sandbox-native.sh` is the one-command native-Linux kit that re-checks bubblewrap, `@anthropic-ai/sandbox-runtime@0.0.84`, and the Daedalus allowlist against a real public domain on the user's own machine; in the development VM its sandbox-runtime checks fail cleanly (nested sandbox) while the Daedalus allowlist checks pass against registry.npmjs.org (200) and a non-allowlisted domain (proxy 403). The backend interface is the seam where sandbox-runtime can replace the direct backends once it can be verified on a real machine.

Residual risks, stated plainly: this is namespace/profile isolation, not a container/VM — kernel exploits and sandbox escapes are out of scope; reads outside the masked credential locations are still allowed (toolchains and SDKs in the home directory keep working), so a command can read non-credential files outside the workspace; anything under the system tmp dir is writable, including other tasks' tmp files; proxy-aware tools are required for allowlisted network (direct TCP/SSH has no route); and the human's Web terminal remains deliberately unsandboxed.

Documented sandbox exceptions (each also commented at its spawn site): the screenshot browser (its job is loading the user's dev server on host loopback, which the sandbox network namespace cannot reach; Chrome already runs `--no-sandbox` headless — mitigations are the child-env allowlist, confined output path, and hard timeout); PowerPoint/Excel/Word COM preview runners (Windows-native Office automation cannot run inside WSL2); the research curl fallback (its SSRF defence is pinning curl to the validated IP, which the allowlist proxy's own DNS resolution would defeat); git worktree orchestration (host machinery that writes the main repo's `.git` and a checkout outside the workspace by design — agent commands inside the worktree are sandboxed); CLI launcher/tray processes (host UI, not agent-influenced).

### Provider API keys live in the OS keychain (Fase 1.6)

Since Fase 1.6 (2027-01-01), provider API keys are stored in the OS credential store via `@napi-rs/keyring` 2.1.3 (pinned optional dependency; maintained successor of the archived keytar — macOS Keychain, Windows Credential Manager, Linux Secret Service). `providers.json` then holds only a `keychain://daedalus/<provider-id>` reference; the daemon resolves keys in memory at load and registers them for Fase 1.2 redaction. `daedalus keys migrate` moves existing plaintext keys (write + read-back verify before the file is rewritten, idempotent), `daedalus keys status` reports storage per provider without printing keys, and deleting a provider deletes its keychain entry. An unreadable keychain reference is preserved across saves, never wiped.

Fallback is explicit, never silent: if the keychain is unavailable (no Secret Service on Linux, optional native module not installed, or `DAEDALUS_KEYCHAIN=off`), keys stay in `providers.json` with 0600 permissions and a warning is surfaced in Settings, the `/providers` API (`keyStorage.warning`), and `daedalus keys status`. The `LLM_API_KEY` environment override still works and takes precedence at the settings level; env-provided keys are never written to the keychain or the file by migration. Residual: anyone with the logged-in OS user session can read the keychain (that is the platform trust boundary), and keys entered before migration remain in old backups/history of `providers.json` until those are rotated or purged.

### Provider and model variability

Daedalus uses OpenAI-compatible APIs, but providers differ in tool-call formatting, streaming, refusal behaviour, context limits, vision support, timeout behaviour, and whether temperature/seed controls are honoured. The registry's vision detection combines explicit flags and model-name heuristics; it is not a guarantee for every provider/model. Live results must identify provider/model/configuration precisely.

### Validation depends on project commands

Completion is gated on discovered or configured build/test/lint checks. A repository with missing, misleading, or trivial validation scripts can produce weak evidence. Evaluation fixtures deliberately declare executable validators, but real projects need project-specific validation review.

### Small evaluation scope

The Phase 10 suite has 12 tiny synthetic Node.js fixture tasks. Even after live runs, it cannot by itself establish performance on large repositories, ambiguous requirements, long histories, complex build systems, or other programming languages. Wall-clock times depend on machine, network, and provider load.

### Attachments and uploads

Uploads are limited to 20 files, 10 MiB per file, 25 MiB total, and ZIP archives are limited to 200 entries/50 MiB uncompressed. Only images that pass provider/model vision resolution and context limits are sent as image bytes; others are represented as metadata with an explicit not-sent note. Large binary analysis, OCR, and document understanding are not built in.

### Context behaviour on long tasks

Tool-result clearing and structured task notes (Fase 2.3, see
`docs/agent-improvements.md` §6) bound what a long task re-sends each turn:
past the threshold (default 70% of the context budget) old large tool
results become placeholders naming the tool, its arguments, the removed
size, and how to re-read the content; the 6 most recent results, errors,
and `ask_user` answers are never cleared, and the full output stays in the
task event log and any spill file. Deterministically extracted task notes
(decisions, files touched, findings, errors) persist in the task directory
and ride into every request, so they survive clearing and a same-task-id
resume. Limits, stated plainly: clearing is lossy from the model's point
of view — exact earlier content requires a re-read, and a model that
ignores the placeholder's re-read instruction can still loop (the
unchanged-read stub and loop guard are the backstops); notes are capped
(20 entries per section, 1,400 rendered chars, oldest findings evicted
first) and are only as complete as the recorded tool calls; a follow-up
task in the same conversation starts with fresh notes (notes are per task
id, not per conversation); and the token figures are chars/4 estimates,
not provider tokenizer counts. Measured on the scripted long-task fixture
(24 large reads + 1 write, 16k budget): total sent chars −20.3% and final
request −30.4% with clearing+notes on, task succeeding both ways; live
model behaviour under clearing is BELUM DIUJI beyond that fixture.

### Orchestrator scope

Orchestrator mode is sequential by default and decomposes by done criteria or plan steps. It has per-child/total budgets and no-progress stopping, but it is not a persistent multi-agent team system, does not guarantee optimal decomposition, and only parallelizes if a future implementation proves child independence.

## Future work

- Web capability stages 2–3: a Puppeteer/CDP browser tool for
  JS-rendered pages (stage 1 `web_fetch` is fetch+extract only, no JS
  execution) and a multi-provider search chain on top of the existing
  Brave/Tavily/DuckDuckGo `web_search`. Site handlers cover GitHub,
  arXiv, Wikipedia, npm, Hacker News, Stack Overflow, PyPI, and
  crates.io via free public APIs (unauthenticated rate limits apply;
  handler failure falls back to the generic extractor).

- Repeat the live 12-task evaluation with stronger tool-calling models and compare configurations, failure taxonomy, recovery behaviour, cost, and variance across repeated runs.
- Add a maintained native tray backend and verify Open CLI/Open Web/Status/Quit on Windows, macOS, and at least one Linux desktop.
- Rotate and purge tracked secrets, add repository secret scanning, and consider loading configuration through a documented secure local settings flow instead of shell-only environment variables.
- Verify the Fase 1.5 OS sandbox live on macOS (CI job must go green) and on Windows/WSL2 (dual-boot machine; interop-off + non-root distro requirements); run `scripts/verify-sandbox-native.sh` on native Linux to settle `@anthropic-ai/sandbox-runtime`; verify confinement live on Windows.
- Add authenticated, origin-restricted server deployment options; review CORS and bind defaults for non-local use.
- Consider container/VM isolation for untrusted repositories on top of the Fase 1.5 OS sandbox.
- Expand evaluation to larger, independently selected repositories and more languages; add repeated live runs to quantify variance and cost.
- Improve provider capability discovery (context, vision, tool-call dialect, streaming, seed/temperature support) and record it per run.
- Add richer validators and semantic/LSP tools, MCP client integration, and optional parallel orchestration for proven-independent child tasks.
- Prepare final thesis screenshots and a recorded demo after the live evaluation, then freeze versions and create the release tag/snapshot requested by Phase 11.
