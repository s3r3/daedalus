# Daedalus Phase 10 Evaluation Report

Generated: 2026-12-31T20:42:54.459Z

> Deterministic results use a scripted provider to validate the evaluation harness. They are **not** live LLM results. Live rows are included only when a dataset with `mode: "live"` records is aggregated.

## Summary

| Mode | Status | Runs | Success | Partial | Failed | Stopped | Success rate |
|---|---|---:|---:|---:|---:|---:|---:|
| all | recorded | 18 | 18 | 0 | 0 | 0 | 100% |
| deterministic | recorded | 18 | 18 | 0 | 0 | 0 | 100% |
| live | not run | 0 | - | - | - | - | - |

## Deterministic vs live comparison

| Mode | Status | Runs | Success | Partial | Failed | Stopped | Success rate |
|---|---|---:|---:|---:|---:|---:|---:|
| deterministic | recorded | 18 | 18 | 0 | 0 | 0 | 100% |
| live | not run | 0 | - | - | - | - | - |

## By category

| Category | Runs | Success | Success rate | Avg tool calls | Avg wall-clock ms |
|---|---:|---:|---:|---:|---:|
| bug_fix | 0 | 0 | 0% | 0 | 0 |
| feature_addition | 0 | 0 | 0% | 0 | 0 |
| refactor | 0 | 0 | 0% | 0 | 0 |
| terminal | 18 | 18 | 100% | 2.11 | 182 |

## By suite

| Suite | Runs | Success | Success rate |
|---|---:|---:|---:|
| terminal | 18 | 18 | 100% |

## Failure taxonomy

No non-success runs were recorded in this aggregate.

## Runs

| Task | Category | Mode | Outcome | Turns | Tool calls | Wall-clock ms | Validation passed/total | Failure taxonomy |
|---|---|---|---|---:|---:|---:|---:|---|
| term-log-error-report | terminal | deterministic | success | 2 | 2 | 323 | 1/1 | none |
| term-csv-sales-summary | terminal | deterministic | success | 2 | 2 | 143 | 1/1 | none |
| term-rename-photos | terminal | deterministic | success | 2 | 2 | 166 | 1/1 | none |
| term-dedupe-emails | terminal | deterministic | success | 2 | 2 | 155 | 1/1 | none |
| term-large-files-report | terminal | deterministic | success | 2 | 2 | 155 | 1/1 | none |
| term-merge-config-json | terminal | deterministic | success | 2 | 2 | 152 | 1/1 | none |
| term-extract-todos | terminal | deterministic | success | 2 | 2 | 154 | 1/1 | none |
| term-git-stage-src-only | terminal | deterministic | success | 2 | 2 | 222 | 1/1 | none |
| term-git-restore-config | terminal | deterministic | success | 2 | 2 | 173 | 1/1 | none |
| term-git-log-report | terminal | deterministic | success | 2 | 2 | 202 | 1/1 | none |
| term-git-find-introducing-commit | terminal | deterministic | success | 2 | 2 | 262 | 1/1 | none |
| term-fix-runnable-script | terminal | deterministic | success | 3 | 3 | 169 | 1/1 | none |
| term-repair-symlink | terminal | deterministic | success | 2 | 2 | 152 | 1/1 | none |
| term-sha256-manifest | terminal | deterministic | success | 2 | 2 | 166 | 1/1 | none |
| term-env-to-json | terminal | deterministic | success | 2 | 2 | 150 | 1/1 | none |
| term-markdown-toc | terminal | deterministic | success | 2 | 2 | 154 | 1/1 | none |
| term-cleanup-tmp-files | terminal | deterministic | success | 2 | 2 | 155 | 1/1 | none |
| term-python-report-script | terminal | deterministic | success | 3 | 3 | 223 | 1/1 | none |

## Threats to validity

- Small synthetic fixture repositories limit external validity; they are designed to exercise specific bug-fix, feature, and refactor behaviours rather than represent full production codebases.
- Deterministic scripted-provider runs measure harness reliability, event recording, validation gating, and fixture reproducibility. They do not measure model reasoning quality, prompt quality, token cost, or live-provider latency.
- If live runs are absent, live model performance remains pending; no success rate for a real model should be inferred from this report.
- Wall-clock timings depend on the local machine, Node.js version, filesystem, and provider/network conditions for live runs.
- Validation is limited to the commands declared by each fixture (syntax plus a behaviour script). Passing fixtures does not prove absence of regressions outside those assertions.
- Provider/model configuration, temperature support, and provider-side nondeterminism must be recorded with any future live dataset; the current core forwards timeout configuration but not a universal temperature control through TaskRunner.

## Caveats

- Deterministic runs use a scripted provider and validate the harness/loop; they are not live LLM performance.
- No live-provider runs are included; live evaluation remains pending and must not be inferred from deterministic results.
- Fixture tasks are small synthetic repositories; results do not generalize directly to large real-world projects.
