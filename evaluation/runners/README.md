# Evaluation runners

The runners are headless TypeScript entry points executed with Node's type stripping; they import the shared Daedalus core directly and do not add agent logic outside the core.

## Validate the suite

```bash
cd Daedalus
node --experimental-strip-types evaluation/runners/run-evaluation.ts --validate-suite
```

## Deterministic harness validation

Deterministic mode uses a scripted provider. It validates fixtures, the agent loop, validation gating, event recording, result extraction, and aggregation. It must never be reported as live LLM performance.

Subset:

```bash
node --experimental-strip-types evaluation/runners/run-evaluation.ts \
  --mode deterministic \
  --task bug-fallback-greeting \
  --task feature-clamp-number \
  --output evaluation/reports/deterministic-subset
```

Full deterministic dataset:

```bash
node --experimental-strip-types evaluation/runners/run-evaluation.ts \
  --mode deterministic \
  --output evaluation/reports/deterministic-full
```

## Live mode

Live mode uses `LLM_BASE_URL`, `LLM_API_KEY`, and `LLM_MODEL` from the environment and/or providers registered in `<DAEDALUS_HOME>/providers.json`. Do not run or report a live dataset while the provider endpoint is unreachable.

```bash
node --experimental-strip-types evaluation/runners/run-evaluation.ts \
  --mode live \
  --provider-id nine-router \
  --model <model-id> \
  --output evaluation/reports/live-<date>
```

## Aggregate existing datasets

```bash
node --experimental-strip-types evaluation/runners/aggregate.ts \
  --input evaluation/reports/deterministic-full \
  --output evaluation/reports/aggregate-deterministic
```

Multiple `--input` flags can combine deterministic and live datasets; the report keeps the modes separate and marks a mode `not run` when no records exist for it.

## Suites (Fase 2.1)

`--suite core|hard|terminal|all` selects the task suite (default:
`core`, the original 12 tasks; `--task`/`--category` imply `all`).
Hard (14 multi-file bugs) and terminal (18 shell/file/git tasks) use
held-out validators in `evaluation/held-out/` that are never copied
into the fixture or named in the prompt.

```bash
node --experimental-strip-types evaluation/runners/run-evaluation.ts --mode deterministic --suite hard --output evaluation/reports/deterministic-hard-<date>
node --experimental-strip-types evaluation/runners/run-evaluation.ts --mode deterministic --suite terminal --output evaluation/reports/deterministic-terminal-<date>
```

## Mutation check

Proves every held-out validator fails on the untouched fixture and on
a deliberately wrong/partial fix (`mutationScript`), and passes on the
reference solution. Also runs inside `scripts/check.sh`.

```bash
node --experimental-strip-types evaluation/runners/mutation-check.ts [--suite hard|terminal|all] [--task <id> ...] [--json]
```

## Measurement protocol (Fase 2.2)

Three systems share one record format and one aggregator: `daedalus`
(run-evaluation.ts), `single-shot` and `minimal-loop` (run-baseline.ts;
run-baseline-singleshot.py emits the same records). `--repetitions N`
runs each task N times per system×model×suite cell; aggregation
reports success rate as mean±sd across repetitions and turns /
wall-clock / total tokens (only runs whose provider reported usage,
with n) as mean±sd [min..max], plus failure-taxonomy counts per cell:
`provider_error`, `validation_failed`, `budget_exceeded`, `loop_guard`,
`tool_error`, `timeout`, `approval_blocked`, `other` (`none` = success).

Baselines are deliberately minimal: single-shot is one model call with
no tools; minimal-loop is a plain ReAct loop over the same core
ToolRegistry and provider/model, with no planning, memory, loop
guards, approval layer, recovery, or validation feedback. Validators
(including held-out) are identical across systems and run once after
the system stops.

```bash
# Deterministic protocol proof (also in scripts/check.sh)
node --experimental-strip-types evaluation/runners/protocol-check.ts

# Live protocol cell (example): core x3 repetitions, all three systems
node --experimental-strip-types evaluation/runners/run-evaluation.ts --mode live --suite core --repetitions 3 --provider-id nine-router-local --model <model> --output evaluation/reports/fase2-<model>-daedalus-core
node --experimental-strip-types evaluation/runners/run-baseline.ts --system single-shot --mode live --suite core --repetitions 3 --provider-id nine-router-local --model <model> --output evaluation/reports/fase2-<model>-single-shot-core
node --experimental-strip-types evaluation/runners/run-baseline.ts --system minimal-loop --mode live --suite core --repetitions 3 --provider-id nine-router-local --model <model> --output evaluation/reports/fase2-<model>-minimal-loop-core
node --experimental-strip-types evaluation/runners/aggregate.ts --input <daedalus-dir> --input <single-shot-dir> --input <minimal-loop-dir> --output evaluation/reports/fase2-<model>-combined
```

Quota rule: skip/stop a model on provider errors and record the
taxonomy counts; do not retry a model that is erroring into the
dataset. Timebox a hanging model at 30 minutes and record it.
