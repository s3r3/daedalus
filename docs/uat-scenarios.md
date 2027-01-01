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
