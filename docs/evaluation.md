# Phase 10 Evaluation — implementation and live-run status

This document records the evaluation support implemented for Daedalus Phase 10 and the live experiment run on 2026-10-05.

## Status on 2026-10-05

- The 12-task suite exists in `Daedalus/evaluation/tasks/tasks.json`: 4 bug fixes, 4 feature additions, and 4 refactors.
- A headless runner exists in `Daedalus/evaluation/runners/run-evaluation.ts`.
- An aggregator exists in `Daedalus/evaluation/runners/aggregate.ts`.
- Deterministic runs use a scripted provider to validate the harness and are labelled `deterministic` in every manifest, record, aggregate, and report.
- **Live result recorded.** After Farid restored `llm.ayid.cc.cd`, the standardized 12-task live run was executed on 2026-10-05 with model `kgw/kilo-auto/free`. Dataset: `evaluation/reports/live-kilo-2026-10-05/`. Result: **0 success, 12 partial, 0 failed/stopped**; every run passed the syntax check (1/2 checks) but failed the behaviour validation, so the failure taxonomy is `validation_failed: 12`.
- Combined comparison dataset: `evaluation/reports/aggregate-combined-2026-10-05/` aggregates deterministic 12/12 success against live 0/12 success. The deterministic figure remains harness validation only and must not be reported as live model performance.

Phase 10's live experiment has therefore been run and recorded; the poor live success rate is a result, not a missing run.

## Offline validation performed on 2026-10-05

- Suite validation: `run-evaluation.ts --validate-suite` passed with 12 tasks (4 bug fix, 4 feature addition, 4 refactor).
- Deterministic subset: 3 tasks (one per category) completed successfully in `evaluation/reports/deterministic-subset/`.
- Deterministic full harness dataset: all 12 tasks completed successfully in `evaluation/reports/deterministic-full/`; each run passed 2/2 declared validation checks.
- Standalone aggregation of the full deterministic dataset succeeded in `evaluation/reports/aggregate-deterministic/`; the aggregate comparison explicitly marks `live` as `not_run`.

These are harness-validation results only. They are not a live model success rate.

## Experimental design

### Independent variables

- Provider mode: `deterministic` scripted provider vs `live` configured provider.
- In future live runs: provider id, model id, task category, mode (`auto` in the runner), approval policy (`auto` for headless reproducibility), iteration/error budgets, and seed/temperature metadata where the provider/core supports them.

### Dependent variables / metrics

Each run records:

- task id and category;
- outcome and final task state;
- turns and model iterations;
- tool calls, including counts by tool;
- wall-clock duration;
- retries and recovery/replan events;
- approvals, commands, files changed, and event count;
- validation evidence (check name, command, status, exit code, summary);
- final diff when file changes are emitted;
- provider/mode/configuration metadata;
- generated fixture workspace path and per-run event JSONL path.

### Task suite

The suite is intentionally small and reproducible. Tasks are synthetic Node.js fixtures that isolate concrete behaviours: fallback handling, quantity arithmetic, slug/date formatting, adding small helpers, and behaviour-preserving refactors. Each task declares validation commands (`node --check` plus a behaviour script) so success is gated by executable evidence rather than the model's final message.

## Commands

Validate the suite:

```bash
cd Daedalus
node --experimental-strip-types evaluation/runners/run-evaluation.ts --validate-suite
```

Run a deterministic subset:

```bash
node --experimental-strip-types evaluation/runners/run-evaluation.ts \
  --mode deterministic \
  --task bug-fallback-greeting \
  --task feature-clamp-number \
  --output evaluation/reports/deterministic-subset
```

Run the full deterministic harness dataset:

```bash
node --experimental-strip-types evaluation/runners/run-evaluation.ts \
  --mode deterministic \
  --output evaluation/reports/deterministic-full
```

Aggregate datasets:

```bash
node --experimental-strip-types evaluation/runners/aggregate.ts \
  --input evaluation/reports/deterministic-full \
  --output evaluation/reports/aggregate-deterministic
```

Run live only after a provider is reachable:

```bash
node --experimental-strip-types evaluation/runners/run-evaluation.ts \
  --mode live \
  --provider-id nine-router \
  --model <model-id> \
  --output evaluation/reports/live-<date>
```

Live against a rate-limited provider (free-tier tokens-per-minute): pace it.
`--delay-ms` sleeps between task runs; `--backoff-base-ms`/`--backoff-max-ms`
set the agent loop's sleep after a transient provider failure (429/5xx,
doubling per consecutive failure, a Retry-After/reset hint honoured up to
`--retry-after-cap-ms`); `--max-errors` raises the consecutive-error budget
so a 429 window can pass instead of exhausting the default budget of 3 in
~2s. The pacing used is recorded in the manifest/run config.

```bash
node --experimental-strip-types evaluation/runners/run-evaluation.ts \
  --mode live \
  --provider-id nine-router \
  --model <model-id> \
  --delay-ms 10000 \
  --backoff-base-ms 5000 \
  --backoff-max-ms 60000 \
  --max-errors 8 \
  --output evaluation/reports/live-<date>
```

## Threats to validity

- **Construct validity:** fixture validators cover the behaviours named in each task, not every possible regression in a larger codebase.
- **Internal validity:** deterministic scripted runs remove model variance, so they validate the harness rather than the agent's reasoning. Live runs may vary by provider/model, provider load, and unsupported temperature/seed controls.
- **External validity:** twelve tiny synthetic repositories cannot represent large real-world projects, long histories, complex build systems, or ambiguous requirements.
- **Reliability:** wall-clock measurements depend on the local machine and, for live runs, network/provider conditions. Event logs, results JSON/CSV, manifests, and generated workspaces are retained so runs can be inspected and re-aggregated.
- **Provider availability:** the live experiment depends on the configured provider endpoint being reachable. Earlier on 2026-10-05 the endpoint returned Cloudflare HTTP 530 / Error 1033; after it recovered, the live run above was completed. Deterministic evidence must not be substituted for live evidence in the thesis results.

## Live work completed

1. Restored the live provider endpoint (`llm.ayid.cc.cd`).
2. Ran a one-task live smoke; it reached the provider and produced a recorded partial result.
3. Ran all 12 tasks with `--mode live` using `kgw/kilo-auto/free` and retained the dataset under `evaluation/reports/live-kilo-2026-10-05/`.
4. Aggregated deterministic and live datasets comparatively under `evaluation/reports/aggregate-combined-2026-10-05/`.
5. Updated `PLAN.md` Phase 10 status and result claims from those retained records.

See also: [architecture](architecture.md), [demo scenarios and screenshot checklist](demo-scenarios.md), and [limitations and future work](limitations-and-future-work.md).

## Fase 2.1 harder suites (2027-01-01)

The original 12-task suite is now the `core` suite and is unchanged
(`evaluation/tasks/tasks.json`, 4 bug_fix / 4 feature_addition / 4 refactor).
Two harder suites were added beside it; the single-shot baseline and
OpenCode comparison runners still read only the core file, so their
12-task comparability is preserved.

| Suite | File | Tasks | Category | Validator |
|---|---|---:|---|---|
| `core` | `evaluation/tasks/tasks.json` | 12 | bug_fix / feature_addition / refactor | `validate.mjs` inside the fixture (legacy) |
| `hard` | `evaluation/tasks/tasks-hard.json` | 14 | `multi_file_bug` | held-out |
| `terminal` | `evaluation/tasks/tasks-terminal.json` | 18 | `terminal` | held-out |

### Hard suite design

Each task is a synthesized bug spanning at least two source files
(cross-file imports, async cache race, config merge precedence, CSV
quoting, pagination cursor, emitter once/off semantics, retry/backoff
policy, timezone offset rollover, inventory double-release, search
ranking ties, session sliding expiry, money-split remainders, template
escaping contexts, queue priority aging). The prompt describes the
symptom and the required behaviour only; it does not name the faulty
file or the fix.

### Terminal suite design

Each task requires shell/file/git/data manipulation whose result is a
final filesystem or git state: log/CSV aggregation, renaming, dedupe,
large-file report, deep JSON merge, TODO extraction, staging only
`src/`, restoring one file from git, git log report, finding the commit
that introduced a string, fixing a script's shebang + executable bit,
repairing a broken symlink, SHA-256 manifest, typed `.env` conversion,
Markdown TOC with GitHub anchors, recursive `.tmp` cleanup, and fixing
+ running a Python script. All tasks are solvable inside the Fase 1.5
sandbox constraints (writes confined to the workspace, network off,
`run_command` allowlist only — no shell, no `grep`/`sed`/`mv`/`chmod`;
agents use `node`/`python3`/`git`/`ls`/`cat`/`echo` plus file tools).
No task requires the network. Git fixtures are created harness-side via
`setupCommands` (fixed identity and dates) because the agent itself may
not run `git init`/`git commit`. Note `git add` and `git checkout --`
are allowed agent commands; `git commit` remains blocked by design, so
no terminal task requires committing.

### Held-out principle

Hard/terminal validators live in `evaluation/held-out/<task-id>.mjs`,
outside the task workspace. They are never copied into the fixture and
never named in the prompt; suite validation enforces both. The runner
executes `node <validator> <workspace>` after the agent finishes and
redacts the validator path and assertion detail from the validation
evidence, so a recovery turn learns only that held-out validation
failed. Honest limitation: the Fase 1.5 sandbox confines writes and
masks credential paths but does not make the rest of the filesystem
unreadable, so held-out here means "not in the fixture or prompt", not
cryptographic secrecy against an agent that goes exploring outside its
workspace. Validators assert edge cases beyond the examples in the
prompt, so hard-coding the prompt's examples does not pass.

### Mutation proof

Every hard/terminal task ships a `mutationScript`: a deliberately
wrong or partial fix. `mutation-check.ts` builds three fixture copies
per task and requires the held-out validator to FAIL on the untouched
fixture, FAIL after the mutation, and PASS after the reference
solution (`deterministicScript`):

```bash
node --experimental-strip-types evaluation/runners/mutation-check.ts
# mutation check: 32/32 tasks discriminate correctly (untouched FAIL, mutation FAIL, reference PASS)
```

This runs as part of `scripts/check.sh`, so a validator that stops
discriminating breaks the gate. It proves validator quality, not model
quality.

### Running the suites

```bash
# Validate structure (counts, held-out presence, prompt/fixture leaks)
node --experimental-strip-types evaluation/runners/run-evaluation.ts --validate-suite

# Deterministic harness validation per suite (scripted provider; not live)
node --experimental-strip-types evaluation/runners/run-evaluation.ts --mode deterministic --suite hard --output evaluation/reports/deterministic-hard-<date>
node --experimental-strip-types evaluation/runners/run-evaluation.ts --mode deterministic --suite terminal --output evaluation/reports/deterministic-terminal-<date>
node --experimental-strip-types evaluation/runners/run-evaluation.ts --mode deterministic --suite all --output <dir>

# Live (provider required); hard/terminal get a 40-iteration budget, core keeps 20
node --experimental-strip-types evaluation/runners/run-evaluation.ts --mode live --suite hard --provider-id <id> --model <model-id> --output <dir>
```

Default selection is unchanged: with no `--suite`/`--task`/`--category`
the runner executes the core 12 tasks exactly as before. `--task` and
`--category` imply `--suite all`. Aggregation is backward compatible:
records gained an additive `suite` field (old records without it count
as `core`), `aggregate.json` gained `by_suite`, and `results.csv`
gained a trailing `suite` column.

A per-task watchdog (120 s deterministic, 900 s live) cancels a run
that would otherwise hang the dataset — found during Fase 2.1 when a
`run_command` containing backticks was approval-gated even under
auto-approve and the headless process exited silently with no dataset.
Approval-gated commands in headless auto mode remain a known agent-loop
limitation; the watchdog turns it into a recorded `stopped` outcome
instead of a lost run.

### Recorded deterministic results (2027-01-01)

- `evaluation/reports/deterministic-hard-2027-01-01/`: 14/14 success.
- `evaluation/reports/deterministic-terminal-2027-01-01/`: 18/18 success.
- Core suite re-run the same day: 12/12 success (unchanged behaviour).
- Mutation check: 32/32 tasks discriminate (untouched FAIL, mutation
  FAIL, reference PASS).

These are scripted-provider harness-validation results. No live model
has run the hard/terminal suites yet; live success rates remain
unmeasured and must not be inferred from the numbers above. Fixture
workspaces and the per-run Daedalus home were pruned from the recorded
datasets (nested git fixtures, regenerable from the task definitions);
manifest, results, aggregate, report, and per-run records are kept.

## Fase 2.2 measurement protocol (2027-01-01)

Repetitions, baselines, and failure taxonomy are implemented:
`--repetitions N` on the Daedalus runner and both baseline runners;
aggregation (`by_group` in aggregate.json, protocol table in
report.md) reports per system×model×suite cell the success rate as
mean±sd across repetitions and turns/wall-clock/total-tokens as
mean±sd [min..max] (tokens only over runs reporting usage, with n).
Systems: `daedalus`, `single-shot` (one call, no tools; TS runner and
the Python script emit identical protocol records), `minimal-loop`
(plain ReAct over the same core ToolRegistry and provider/model, no
planning/memory/guards/approval/recovery/validation feedback).
Failure taxonomy: `provider_error`, `validation_failed`,
`budget_exceeded`, `loop_guard`, `tool_error`, `timeout`,
`approval_blocked`, `other` (`none` = success), mapped from outcomes,
last_error, and event logs with terminal stop reasons outranking
downstream symptoms — a provider HTTP 503 that leaves validation
failing counts as `provider_error`, not `validation_failed`.

Deterministic proof: `evaluation/runners/protocol-check.ts` (in
`scripts/check.sh`) — scripted repetitions/aggregation/taxonomy plus
an end-to-end deterministic 3 systems × 2 tasks × 3 repetitions run.
Harness validation only.

**Live protocol run: BELUM BISA on 2027-01-01.** The laptop was
unreachable (SSH `Connection closed by UNKNOWN port 65535`, twice),
the 9Router tunnel `llm.ayid.cc.cd` returned HTTP 530, and the VM has
no provider config (`~/.daedalus/providers.json` absent, no `LLM_*`
env). The deepseek single-shot rerun (`cbai/deepseek-v4.1-flash`,
core 12; previous 0/12 was provider HTTP 503) and the full live
protocol (models `cbai/deepseek-v4.1-flash`,
`oc/muse-ember-1.1-free`, `kr/claude-sonnet-4.5`; daedalus vs
single-shot vs minimal-loop; core ×3 repetitions, hard+terminal ×1)
therefore have no new live numbers yet. Commands are in
`evaluation/runners/README.md`; quota rule: skip/stop a model on
provider errors and record taxonomy counts; 30-minute timebox per
hanging model.
