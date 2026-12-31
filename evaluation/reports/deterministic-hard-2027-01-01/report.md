# Daedalus Phase 10 Evaluation Report

Generated: 2026-12-31T20:42:48.226Z

> Deterministic results use a scripted provider to validate the evaluation harness. They are **not** live LLM results. Live rows are included only when a dataset with `mode: "live"` records is aggregated.

## Summary

| Mode | Status | Runs | Success | Partial | Failed | Stopped | Success rate |
|---|---|---:|---:|---:|---:|---:|---:|
| all | recorded | 14 | 14 | 0 | 0 | 0 | 100% |
| deterministic | recorded | 14 | 14 | 0 | 0 | 0 | 100% |
| live | not run | 0 | - | - | - | - | - |

## Deterministic vs live comparison

| Mode | Status | Runs | Success | Partial | Failed | Stopped | Success rate |
|---|---|---:|---:|---:|---:|---:|---:|
| deterministic | recorded | 14 | 14 | 0 | 0 | 0 | 100% |
| live | not run | 0 | - | - | - | - | - |

## By category

| Category | Runs | Success | Success rate | Avg tool calls | Avg wall-clock ms |
|---|---:|---:|---:|---:|---:|
| bug_fix | 0 | 0 | 0% | 0 | 0 |
| feature_addition | 0 | 0 | 0% | 0 | 0 |
| refactor | 0 | 0 | 0% | 0 | 0 |
| multi_file_bug | 14 | 14 | 100% | 2.57 | 289 |

## By suite

| Suite | Runs | Success | Success rate |
|---|---:|---:|---:|
| hard | 14 | 14 | 100% |

## Failure taxonomy

No non-success runs were recorded in this aggregate.

## Runs

| Task | Category | Mode | Outcome | Turns | Tool calls | Wall-clock ms | Validation passed/total | Failure taxonomy |
|---|---|---|---|---:|---:|---:|---:|---|
| hard-cart-discount-rounding | multi_file_bug | deterministic | success | 2 | 2 | 473 | 4/4 | none |
| hard-async-cache-race | multi_file_bug | deterministic | success | 2 | 2 | 230 | 3/3 | none |
| hard-config-merge-precedence | multi_file_bug | deterministic | success | 3 | 3 | 283 | 3/3 | none |
| hard-csv-quoted-fields | multi_file_bug | deterministic | success | 2 | 2 | 235 | 3/3 | none |
| hard-pagination-cursor | multi_file_bug | deterministic | success | 2 | 2 | 223 | 3/3 | none |
| hard-emitter-once-off | multi_file_bug | deterministic | success | 2 | 2 | 229 | 3/3 | none |
| hard-retry-policy-backoff | multi_file_bug | deterministic | success | 3 | 3 | 330 | 4/4 | none |
| hard-schedule-offset-rollover | multi_file_bug | deterministic | success | 2 | 2 | 256 | 3/3 | none |
| hard-inventory-double-release | multi_file_bug | deterministic | success | 3 | 3 | 340 | 3/3 | none |
| hard-search-ranking-ties | multi_file_bug | deterministic | success | 4 | 4 | 364 | 3/3 | none |
| hard-session-sliding-expiry | multi_file_bug | deterministic | success | 4 | 4 | 341 | 3/3 | none |
| hard-money-split-remainder | multi_file_bug | deterministic | success | 2 | 2 | 230 | 3/3 | none |
| hard-template-escape-contexts | multi_file_bug | deterministic | success | 3 | 3 | 281 | 3/3 | none |
| hard-queue-priority-aging | multi_file_bug | deterministic | success | 2 | 2 | 226 | 3/3 | none |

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
