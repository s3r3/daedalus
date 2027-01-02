# UAT scenarios (Fase 4.2)

Six user-acceptance scenarios for the shipped system. Each names the
automated evidence that covers it in CI and the manual check that still
needs a human on a real machine (laptop-live verification is deferred
while the laptop is off — nothing below claims it happened).

## 1. Coding task with approval gate
Prompt a file edit in Manual mode; the task shows `waiting-approval`
(not `running`) until approved, then `running`, then `done`.
- Automated: `core/tests/task-status.test.ts` (label derivation),
  web `chat-panel.test.tsx` (badge shows waiting-approval),
  server task summary `status_label` overlay.
- Manual: Web UI on the laptop, real model, approve/deny once each.

## 2. Stop is not failure
Start a long task, stop it; status reads `stopped`, exit code 3 in
headless mode, and the report does not claim failure.
- Automated: `core/tests/task-status.test.ts` (aborted → stopped),
  headless exit-code tests in `cli/tests/headless.test.ts`.
- Manual: stop from Web and from CLI `daedalus cancel`.

## 3. Checkpoint restore scopes
Create a checkpoint (`daedalus checkpoint create <task>`), edit files,
restore one file, then the task's files, then the whole workspace;
user branches and index are untouched throughout.
- Automated: `core/tests/git-checkpoint.test.ts` (all three scopes,
  hidden refs, parallel worktree isolation).
- Manual: run against a real user repo with uncommitted work.

## 4. Sandbox + auth boundary
Daemon API rejects requests without the token; agent commands run
sandboxed (network off by default, workspace-confined writes).
- Automated: server auth tests, sandbox tests in core, CI
  `sandbox-macos` / `keychain-macos` jobs.
- Manual: Windows/WSL2 sandbox live test (deferred by Farid).

## 5. Headless / CI run
`daedalus run --print --output-format json` emits one stable JSON
object, mutating calls auto-deny without `--yolo`, exit code maps the
outcome.
- Automated: `cli/tests/headless.test.ts`, CI `headless-ci` job,
  `scripts/headless-ci-smoke.mjs`.
- Manual: run inside a real third-party CI (GitHub Actions consumer).

## 6. ACP editor session
An ACP client (e.g. Zed) handshakes, prompts, receives permission
requests with real toolCallIds, and gets an honest stop reason.
- Automated: `cli/tests/acp.test.ts` (real process handshake +
  permission round-trip).
- Manual: Zed GUI session on the laptop (not yet done).

## UI/UX UAT matrix 1–32 (2027-01-02, basis `fd330755`)

Run in the Muse VM with Playwright/Chromium driving the real Web UI
against a deterministic mock provider (not a live model, not Farid's
laptop). Fixes landed via PR #214 (G), #215 (A–B), #216 (E–F).
Scenarios 10–18 (C–D) were **not tested**: both attempts stopped on a
system execution-risk check before any server/browser ran, so they are
recorded BELUM DIUJI, not passed. Full evidence (per-scenario results +
screenshots) lives in the UAT report package, not in this repo.

| # | Scenario | Result (mock, VM) |
|---|---|---|
| 1 | Five engine tabs, honest empty states | PASS after fix (Slide raw ENOENT + absolute path → friendly message) |
| 2 | One real task per engine (Coding/Slide/Document/Spreadsheet/Research) | PASS for Coding/Slide/Document/Spreadsheet; Research cited report BELUM DIUJI (VM DNS fake-IP rejected by SSRF guard — plan staged, run stopped honestly). Document follow-ups fixed after UAT: export downloads to the browser (Content-Disposition), Extract empty/no-source warns instead of empty success, Document sub-mode persists after reload, deck load errors are human language (browser-verified mock VM) |
| 3 | Switch tab mid-task | PASS (pending approval survives) |
| 4 | ASK is read-only | PASS |
| 5 | MANUAL allow-once / remember / decline | PASS |
| 6 | AUTO: run_command needs approval unless visible auto-approve | FAIL → PASS after fix (invisible all-auto defaults overrode the toggle) |
| 7 | PLAN writes only the plan doc | PASS |
| 8 | Mode switch mid-task applies next turn, labels honest | PASS |
| 9 | Tool rules incl. delete_file denied | PASS |
| 10 | Enter/Shift+Enter/Shift+Tab/@ref//help | BELUM DIUJI (execution-risk stop) |
| 11 | 11 canonical status labels consistent header/chat/CLI, partial ≠ done | BELUM DIUJI (execution-risk stop) |
| 12 | CHANGES diff live + FINAL REPORT | BELUM DIUJI (execution-risk stop) |
| 13 | History opens old task | BELUM DIUJI (execution-risk stop) |
| 14 | Token budget + cost display, dummy price labeled | BELUM DIUJI (execution-risk stop) |
| 15 | Workspace/folder/file create, rename, upload file/ZIP/folder | BELUM DIUJI (execution-risk stop) |
| 16 | Editor center: manual save, agent change refresh | BELUM DIUJI (execution-risk stop) |
| 17 | No absolute paths anywhere incl. tooltip/error | BELUM DIUJI (execution-risk stop; note #1/#28 found and fixed two leaks) |
| 18 | Terminal live output, tabs, IDLE/running | BELUM DIUJI (execution-risk stop) |
| 19 | Kill switch click/dialog/resume | FAIL → PASS after fix (refusal while engaged now names the kill switch, 409) |
| 20 | MCP Extensions real state, pin ask approve/deny | FAIL → PASS after fix (explicit refresh bypasses extensions cache) |
| 21 | Skills folded summary/detail, enable/disable effect | PASS |
| 22 | Checkpoint UI surface | PASS for task checkpoints; git checkpoints were CLI-only (BELUM ADA UI) — Web UI added after UAT (create/list/restore file/task/workspace in Changes panel, confirm + kill-switch guard; browser-verified mock VM) |
| 23 | Provider quota 429 / socket dies | PASS |
| 24 | Looping breaker + token cap visible | PASS (cap lowered via env for test) |
| 25 | Refresh mid-task honest recovery | FAIL → PASS after fix (reattach to running task) |
| 26 | Empty input / huge file / unicode / empty workspace | PASS |
| 27 | Two concurrent tasks, no mixing | PASS |
| 28 | One UI language everywhere | FAIL → fixed (English decided: web strings, Slide built-in template names/descriptions + layout sample defaults, and server/core user-facing error messages translated; regression `core/tests/language-english.test.ts`. Deferred: code comments, model prompts/persona, and Indonesian-locale generated content when the user asks in Indonesian) |
| 29 | Keyboard navigation, focus visible, approval/settings focus | FAIL → PASS after fix (approval autofocus, settings focus trap) |
| 30 | Contrast + no clipped text 1440/1280/390 | FAIL → PASS after fix for sampled elements; palette-level muted text fixed after UAT (dark fgMoreSubtle #a6a4b3: 6.68/5.63/4.65:1 on base/surface/raised; light #595863: 6.76/6.22/5.69/4.74:1 on base/surface/raised/overlay — WCAG 2.x relative-luminance formula, regression core/tests/palette-contrast.test.ts; dark overlay surface 3.45:1 remains below AA for muted text). Mobile 390px fixed after UAT: topbar wraps (no horizontal scroll: scrollWidth=clientWidth=390), domain labels icon-only below 480px, chat/composer column first (composer top 280px) — mock VM |
| 31 | Load + click response, repeated | PASS with method note (Vite dev server in VM, not production build). Production build heap fixed after UAT: default `npm run build` in daedalus-web now spawns tsc+vite with --max-old-space-size=4096 via scripts/build.mjs (cross-platform; user NODE_OPTIONS heap wins). Production build measured after UAT (mock VM, Chromium, built dist served by Daedalus server): page load to topbar 493–688 ms across 3 runs, Slide domain click to stage 289–472 ms — single-machine VM numbers, not laptop/live |
| 32 | Nielsen heuristic findings ranked, fixed vs deferred | Done (11 small fixes in PR #214, rest deferred explicitly) |

Still BELUM DIUJI overall: scenarios 10–18, Research cited report on a
real public network, live-model quality, Farid's laptop live smoke
(A1/B5/C11/E19 — laptop unreachable during this run), Windows/WSL2,
Zed GUI, npm publish, branch protection.


Extra scope after UAT (mock VM unless stated): Coding final-report
download (.md blob, unit-tested click→blob); Slide export PPTX browser
download verified (52,905 bytes, zip testzip clean, 43 entries, all
XML parses, 2 slides); Spreadsheet CSV delimiter auto-detection
(comma/semicolon/tab/pipe) with 12,000-row and dirty-CSV regression
tests, XLSX export browser download verified (6,488 bytes); Research
prose-conflict marking (warning banner + contested claim badge,
two-conflicting-sources fixture test; real-network cited report still
BELUM DIUJI, laptop).

## Workflow audit (after UAT, mock VM / code inspection)

| Question | Verdict |
|---|---|
| Staged intermediate edit | Slide outline titles now edit in place while staged (deckUpdateSlide); Spreadsheet blueprint, Document schema/draft, Research plan were already staged/editable surfaces. PASS (unit) |
| Reject outline revises, not restart | Editing a staged title revises the same skeleton deck; Generate fills that deck. PASS (unit) |
| Approval cards non-Coding | ask_user/approval cards render in the shared chat for every engine (schema approval, template choice). PASS (existing tests) |
| Cancel single task from UI | Composer stop calls POST /tasks/:id/cancel for the active task only; kill switch stays separate. PASS (composer-stop tests) |
| Refresh/close recovery | Coding reattach (PR #216); Slide/Document/Spreadsheet artifacts are workspace files re-read on load; Research report re-fetched by id. PASS for artifacts; live Research run reattach BELUM DIUJI |
| Failed mid-stage resume | Slide skeleton slides persist (fill resumes skeletons); checkpoint restore file/task/workspace in Changes panel. Resume-from-stage for Document/Research BELUM DIUJI |
| Cross-engine handoff | Research → Document/Slide and Spreadsheet → Document buttons carry summary/cited claims/workbook reference into the target composer. PASS (unit) |
| Artifact provenance | Engine completion records artifact refs (engine, goal label, path) via core workflow artifacts translator. PASS (code) |
| Validation gates | Slide deck validator + PPTX zip/XML verified; Document validate + Extract-empty warning; Spreadsheet verify gate; self-repair MAX_STAGE_ATTEMPTS=3 in slide/document/sheet pipelines. PASS |
| Token budget/cap | Per-task token cap (composer budget) + Research query/source budget in plan. PASS (code/UAT 24) |
| Concurrent engines | Two concurrent tasks no mixing PASS (UAT 27); Slide+Research concurrently BELUM DIUJI |
| Labels/final report/changes | Final report + Changes panels shared across engines; report download added. PASS |
| ASK/MANUAL/AUTO/PLAN non-Coding | Coding-only autonomy modes; composer states this in non-Coding domains; Slide stage approval = staged outline + Generate press. PASS (UI text) |

Five use cases (mock VM): Coding bug-fix MANUAL + green test + diff —
BELUM DIUJI end-to-end with a live model (mock only in UAT A1);
Slide KP outline edit → PPTX download+validate PASS; Document draft →
DOCX download PASS (Group 3); Spreadsheet CSV → summary/export
download PASS (large/dirty CSV unit + XLSX download); Research cited
report real network BELUM DIUJI (laptop), fixture citation/conflict
flow PASS. Per-criterion: edit intermediate PASS (outline/schema/
blueprint/plan), cancel mid-task PASS (unit), refresh recovery PASS
for artifacts / BELUM for live Research, downloadable artifact PASS
for Slide/Document/Spreadsheet/Coding report.
