# Fase 1–3 engineering log (PR #169–#195)

Factual summary of the improvement program executed 2026-12-31 to
2027-01-01, archived before Fase 4. Main at archive time: `fe04e694`
(merge PR #195). Every number below names its PR or report; unmeasured
items are marked BELUM DIUJI (not yet tested) / BELUM ADA (does not exist
yet), never estimated. Full per-phase archive (error→fix lists, live
reports, final evaluation table, screenshots) is kept outside the repo
by the owner; this file is the in-repo index.

## Fase 1 — security (PR #169–#174, plus #175–#179)

| PR | Merge | Change |
|---|---|---|
| #169 | `87716651` | 1.1 daemon token auth on all API endpoints (256-bit, rotated per start, `daemon.json` 0600, timing-safe compare, loopback bootstrap, no wildcard CORS) |
| #170 | `51fd3d12` | 1.2 child-env allowlist + deterministic secret redaction at harness choke points |
| #171 | `b5c80f57` | 1.3 symlink-aware workspace confinement (`core/src/path-confinement.ts`) |
| #172 | `d353a93b` | 1.4 permission engine allow/ask/deny; protected credential/config paths denied even in Auto |
| #173 | `90282c29` | 1.5 OS sandbox for run_command/background/MCP (bubblewrap on Linux, fail closed, network off by default with domain allowlist proxy) |
| #174 | `94d7bcf0` | 1.6 provider API keys in OS keychain; `providers.json` holds `keychain://` references only, verified migration, loud 0600 fallback |
| #175 | `2bee52e4` | `web_fetch` markdown tool, 8 site handlers, SSRF validation reused |
| #176 | `43e2ee0a` | `allowUnlicensedImages` setting, default on, licence labels kept |
| #177 | `67a7dae5` | CodeQL 72 alerts fixed in code (no dismissals) + Dependabot batch |
| #178 | `4fb2a12d` | ENOTEMPTY test-cleanup flake root-caused and fixed |
| #179 | `d2779048` | Residual CodeQL redos + stack-trace exposure closed |

Measured: sandbox spawn overhead +9.79 ms/command median (50 iterations,
PR #173); deterministic suite median +21.1% recorded time after 1.5
(~+13 ms per sandboxed command). After merge + rescan: CodeQL 72 → 0,
Dependabot 99 → 1 medium (glib 0.18.5, deferred Dae Captain GTK stack).
Verified live on the owner's Arch laptop (daemon 401/200, tool-layer
10/10, sandbox allowlist 200/403, core suite 1401+5 skipped).

Notable errors → fixes: `@anthropic-ai/sandbox-runtime@0.0.84` cannot run
wrapped commands in the nested dev VM (`bwrap: Can't mount proc`), so
Linux uses bubblewrap directly behind a `SandboxBackend` seam (#173);
excelize v2.11 `Chart.Title` API break adapted in `66636307` (#177);
ENOTEMPTY flake was fire-and-forget TaskRunner writes outliving tests,
fixed by teardown quiescence, proven 13/13 × 10 runs with zero leaked
dirs (#178); 5 new CodeQL alerts in `fetch-markdown.ts` fixed before CI
went green (#175).

BELUM DIUJI: Windows/WSL2 sandbox live (deferred by owner; code + mock
tests only), macOS Seatbelt live (generated profile, unit-tested text),
Windows Credential Manager, Dae Captain/dae-island live (deferred).

## Fase 2 — evaluation and reliability (PR #180–#186)

| PR | Merge | Change |
|---|---|---|
| #180 | `d2c6e688` | 2.1 suite 12 → 44 tasks (core 12, hard 14 multi-file, terminal 18), held-out validators, mutation proof 32/32 in `check.sh` |
| #181 | `d21a012d` | 2.2 measurement protocol: repetitions mean±sd, single-shot + minimal-loop baselines, 8-class failure taxonomy |
| #182 | `3dbac00e` | 2.3 tool-result clearing + structured task notes (−20.3% total sent chars, −30.4% last request, scripted long-task fixture) |
| #183 | `f279ce2d` | 2.4 repo map + Plan localization (1,045 files / 6,608 symbols on this repo, warm 83 ms, hit@1 9/10, hit@5 10/10) |
| #184 | `1323c063` | 2.5 schema memory, SQLite FTS5/BM25 with provenance (relevance top-1 8/8; 1,000-memory search ~3.2 ms FTS5) |
| #185 | `e3b93b4f` | classifyFailure: provider failures burning the error budget are `provider_error`, not `budget_exceeded` |
| #186 | `5463b225` | pacing for rate-limited providers (`--delay-ms`, backoff, `--max-errors`, body reset hints) |

Live protocol (owner's Arch laptop, 9Router): core suite has a ceiling
effect (sonnet Daedalus 36/36 and single-shot also 36/36); hard/terminal
separate the systems (sonnet hard 13/14+1 partial, terminal 15/18+1
partial+2 stopped, 1 rep; baselines single-shot hard 12/14 terminal 3/18,
minimal-loop hard 12/14 terminal 6/18). Only two models completed the
full fair protocol (NVIDIA nemotron-3.5-super-vl and nemotron-3-ultra);
the rest were quota/rate-limit blocked or stopped by the owner, so the
original "3 models complete" gate was NOT met as stated — Fase 2 was
closed on the available data by owner decision 2027-01-01, with the
final table (1,522 records) archived outside the repo. Quota failures
are recorded as provider errors, never as capability numbers. Mistral
free-tier rate limit vs the ~20.6k-token agentic prompt (unpaced core
2/36, paced 36/36) motivated #186.

BELUM DIUJI: live model behaviour under tool-result clearing (scripted
fixture only); schema-memory paraphrase recall is bounded by lexical
BM25; held-out validators are out-of-fixture, not cryptographic secrecy.

## Fase 3 — routing and ecosystem (PR #187–#195)

| PR | Merge | Change |
|---|---|---|
| #187 | `fd77f03e` | 3.1 per-task/complexity routing + cross-provider fallback (retryable only, `PROVIDER_CHANGED`) |
| #188 | `950a670e` | 3.2 cost transparency from user-configured prices only; unknown = BELUM ADA |
| #189 | `764b9650` | 3.3 MCP tool-description pinning (TOFU hash, rug-pull detection) |
| #190 | `ddf7143e` | 3.4 Claude Code skills/hooks compatibility + nested `AGENTS.md` |
| #191 | `9922af98` | 3.5 headless `-p` + `--output-format` |
| #192 | `27450185` | 3.6 ACP server (Agent Client Protocol v1 subset; limits in `docs/acp.md`) |
| #193 | `4e4a930d` | audit: baseline runner pacing parity with #186 |
| #194 | `9f23dd74` | live fix: headless usage errors exit 2 with one JSON object; external CI smoke |
| #195 | `fe04e694` | live fix: fallback model attribution, empty `tool_rules`, report polling |

Live verification: official `@agentclientprotocol/sdk@2.16.1` client
drove the built `daedalus acp` with a real model (permission round-trip,
file written, cancel kills the command; GUI editor such as Zed BELUM
DIUJI). Fallback live: dead-quota primary failed over once
(`PROVIDER_CHANGED reason=rate_limit`, 60 s cooldown) and the task
succeeded. Cost live used labelled dummy prices (`USD-TEST-DUMMY`);
real prices are BELUM ADA until the user configures them.

Notable errors → fixes: `--mode bogus` in JSON headless mode exited 1
with no JSON on stdout because only `--output-format` parsing was
guarded; all pre-run parsing now shares one usage-error path (exit 2,
exactly one schema-v1 object) (#194). Three Web bugs found live —
fallback model attribution missing (cost falsely BELUM ADA), default
Web task always 400 from empty `tool_rules`, cost panel never rendering
because report polling stopped before `report.json` was stored — fixed
at root cause and re-tested live (#195).

## Status

Fase 1–3 merged and archived 2027-01-01. Fase 4 (git
checkpoints/worktrees, status labels/lint/UAT, audit log, observability,
security regression eval, packaging) not started.
