# Agent improvements: loops, edits, validation, rules, rewind, context, titles

Seven behaviours added to the shared `@daedalus/core` on 2026-10-05, so the
CLI, interactive chat, and Web all inherit them from the same code path. Each
was implemented from scratch after studying published designs elsewhere;
`docs/THIRD_PARTY.md` records the concept references. No new runtime
dependencies were added.

## 1. Anti-loop warning injection

A model that re-issues the exact same tool call (same tool, same arguments)
used to burn iterations until the `no_progress` stop killed the task. The
`LoopGuard` (`core/src/agent/loop-guard.ts`) now tracks the last 12 call
signatures per task (arguments serialized with sorted keys, so key order
never changes a signature):

- 3rd identical call — executed, but a `LOOP_WARNING` event is emitted and a
  guidance note ("you have repeated … choose a different action …") is
  queued and appended to the **next** model request as an extra user turn.
- 4th and later identical calls — not executed. The model receives the
  cached-repeat result `(repeat suppressed: same call already returned
  above)` instead.
- The `no_progress` stop condition remains the final backstop, with its
  threshold raised from 3 to 6 identical observations, since the guard now
  gets the first chance to talk the model out of the rut. `max_errors` and
  `max_iterations` are unchanged.

The CLI prints `↻ Loop warning: <tool> repeated N×`; the Web timeline shows
a `loop warning` recovery entry.

## 2. Edit guard

After a successful `write_file`/`edit_file`, the runner checks the touched
file (`core/src/agent/edit-guard.ts`) and appends the outcome to the tool
result, so the model can repair a bad write in the same turn:

- `.js`/`.mjs`/`.cjs` → `node --check <file>`
- `.json` → `JSON.parse`
- `.py` → `python3 -c 'compile(...)'` (skipped silently when python3 is
  absent; never writes `__pycache__`)
- If LSP servers are configured for the workspace, `lsp_diagnostics` for the
  file are collected with a 2s budget.

Failures are prefixed `EDIT_GUARD: syntax error in <path>: …`. A clean file
adds a quiet `edit guard: ok` (only when a check actually ran). Everything
is fail-open and time-bounded: a missing interpreter, a missing file, or a
slow server adds nothing and never fails the run. Disable with
`DAEDALUS_EDIT_GUARD=off` (or `settings.editGuard = false`).

## 3. Validation profile per workspace

If `<workspace>/.daedalus/validate.json` exists, validation runs **those**
commands instead of the built-in test/lint/build detection:

```json
{
  "checks": [
    { "name": "check", "command": "node check.mjs" },
    { "name": "docs",  "command": "node scripts/docs.mjs", "required": false }
  ],
  "timeoutMs": 60000
}
```

- Quoted arguments in `command` are honoured (no shell expansion).
- `required: false` checks are reported but never block completion.
- Reports carry `validation_source: "profile" | "default"`; evidence lines
  mark profile checks with `[profile]`.
- A malformed profile never breaks validation: the runner falls back to the
  default checks and records a `validation profile warning: …` evidence
  line. This also fixes the old false "partial" outcome for workspaces that
  simply have no test/lint/build scripts — give them a profile that matches
  what the project actually runs.

## 4. Project rules file

At run start the core loads standing instructions from the workspace, in
priority order: `.daedalus/RULES.md`, then `AGENTS.md`, then
`.daedalus/rules.md`. When several exist they are concatenated in that
order, each under a `## Rules from <file>` header, capped at 8000 chars
(with a truncation note). The result is injected into the system prompt as a
"Project rules" section, and the loaded files are recorded as `rules_files`
on the task state and final report; the CLI status bar shows
`rules <files>`.

## 5. Checkpoint / rewind

Before a task mutates a file for the first time, the runner stores the
pre-mutation content (or a "created" marker for new files) under
`<daedalusHome>/tasks/<taskId>/backups/`, with a manifest `index.json`. The
first record per path wins, so a restore returns the workspace to exactly
the state the task found.

- Core: `store.listBackups(taskId)`, `store.restoreTask(taskId, workspaceRoot?)`.
- CLI: `daedalus restore <task-id> [--cwd <dir>]` prints each restored and
  deleted path.
- Interactive chat: `/rewind` restores the current/last task.

Safety: every restore target is resolved against the workspace root and the
whole restore is refused if any recorded path escapes it; only recorded
files are ever touched.

## 6. Context meter, tool-result clearing, structured task notes

Every `MODEL_REQUEST_STARTED` / `MODEL_REQUEST_FINISHED` /
`MODEL_REQUEST_FAILED` event carries:

- `context_estimate_tokens` — chars/4 estimate of the outgoing message list
- `context_limit_tokens` — from `DAEDALUS_CONTEXT_LIMIT` (default `128000`;
  an invalid value is a settings error)
- `context_percent` — estimate as a percentage of the limit (capped at 100)
- `cleared_tool_results` / `cleared_tool_chars` — clearing present in that
  request (placeholder count + chars removed from the model-visible
  history); the final report surfaces the maximum single-request figures
  as `context_cleared_tool_results` / `context_cleared_chars`

The CLI status line and sidebar show `ctx NN%`; the Web top bar shows a
`ctx NN%` chip (warning tone ≥70%, error ≥90%) and the timeline's "Thinking"
entries append the same reading.

**Tool-result clearing** (Fase 2.3, `core/src/agent/tool-result-clearing.ts`)
replaces the old generic condense placeholder. When the estimate exceeds
the threshold (default 70% of the budget, `DAEDALUS_CONDENSE_THRESHOLD`),
old large tool results (>1,000 chars) are replaced in the model-visible
history by a compact placeholder naming the tool, a summary of its
arguments (payload fields like `content` are never echoed), how many chars
were removed, and how to get the content back (re-read path, spill file, or
re-run). Clearing stops as soon as the estimate fits again. Never cleared:
the 6 most recent results, error/denied/timeout results (recovery
context), `ask_user` answers (user decisions), and small results. If the
recent-6 window alone still exceeds the hard budget, the window shrinks to
the last 2 — a placeholder beats dropping whole units. `tool_call_id`
structure is preserved so providers still accept the request, and the full
output always remains in the task event log (`events.jsonl`) and any spill
file; clearing changes only what the model sees. It runs inside
`DefaultContextManager` against its token budget (before the compact pass,
which would otherwise drop the oldest units whole — compact also rescues
error/ask_user units instead of dropping them) and again in the agent loop
against `DAEDALUS_CONTEXT_LIMIT` as a second valve for history-carrying
custom context managers. Disable with `DAEDALUS_CONDENSE=off` (restores
the pre-clearing behaviour exactly).

**Structured task notes** (Fase 2.3, `core/src/agent/task-notes.ts`) are a
compact record of decisions (answered `ask_user` questions), files touched,
findings (reads/searches/commands), and errors, extracted deterministically
from recorded tool calls — no model-invoked notes tool, so weak routed
models cannot forget to maintain them and no turns are spent on bookkeeping.
Notes persist per task in `<daedalusHome>/tasks/<taskId>/notes.json` +
`notes.md`, are injected into every model request (capped at 1,400 chars,
with unfinished plan steps as TODO), and therefore survive clearing. A
re-run of the same task id reloads and merges them; a follow-up task in the
same conversation starts with fresh notes. Disable with
`DAEDALUS_TASK_NOTES=off`.

Measured (scripted long-task fixture, `core/tests/context-engineering.test.ts`:
24 large `read_file` results + 1 write, production 16k context budget,
clearing+notes on vs off, task succeeds both ways): 26 requests sent
1,229,258 chars off vs 979,907 on (−20.3%; estimated input tokens
307,395 → 245,207), and the final request shrank 58,829 → 40,955 chars
(−30.4%). The notes injection cost is included in the "on" figures.

**Repo map + Plan localization** (Fase 2.4, `core/src/agent/repo-map.ts`).
Plan mode's prompt now carries a deterministic symbol/import map of the
workspace plus candidate files/symbols ranked against the goal, so plan
steps cite exact workspace-relative paths and symbol names instead of
vague areas; candidates are labelled "candidates, not proof" and the
model must verify them with read tools. Other modes' prompts are
unchanged. Parser choice: tree-sitter is not in the tree and its Node
binding is a native module (rejected); the TypeScript compiler API is
already present but only as a devDependency, so it is loaded
opportunistically for exact TS/JS AST extraction and a deterministic
regex extractor covers TS/JS when it is absent plus Python, Go, Rust,
Java/Kotlin, Ruby, PHP, C/C++, C#, Swift, Scala, Lua, and shell.
Generation is incrementally cached per workspace (mtime+size, then
content hash — a touch without an edit reuses the parse) and rendering
is bounded by an approximate token budget, ranked by structural
importance (import in-degree, exported symbols). Localization is
lexical and explainable (exact path/symbol mentions, IDF-weighted
path/symbol token matches, per-token saturation, test demotion), with
a human-readable reason per candidate — no embeddings, no model call.
Disable with `DAEDALUS_REPO_MAP=off`; size it with
`DAEDALUS_REPO_MAP_TOKENS` (default 1200).

Measured on the Daedalus repo itself (1,045 source files): cold map
2,646 ms (includes loading the TS compiler), 6,608 symbols (3,218
exported), 3,554 import edges of which 1,774 resolve inside the
workspace; warm regeneration from cache 83 ms with 0 files re-parsed;
the regex fallback maps the same tree in 571 ms (6,171 symbols, 1,503
resolved edges). Rendering at the default budget is 4,754 chars
(~1,189 estimated tokens). Localization on 10 tasks derived from
recent PRs (expected file = the PR's main file): **hit@1 9/10,
hit@5 10/10**; the one rank-2 case is the evaluation-protocol task
(`evaluation/runners/evaluation-core.ts` behind
`core/src/providers/llm/text-protocol.ts`, 45.1 vs 45.9).

**Schema memory** (Fase 2.5, `core/src/agent/schema-memory.ts` +
`core/src/tools/memory.ts`). A structured long-term memory store per
workspace (`.daedalus/schema-memory.sqlite`) complementing the existing
surfaces — per-user JSON memory (`workflow/memory.ts`, key-addressed),
per-task notes (Fase 2.3), and verbatim rules files (`AGENTS.md`) —
with what none of them have: a schema (`id`, `content`, `kind`,
provenance `sourceType`/`sourceRef` over task/session/file/user,
timestamps, `confidence` 0–1, `tags`) and BM25-ranked retrieval.
Backend: SQLite FTS5 (`bm25()`) via the built-in `node:sqlite` when the
runtime offers it; otherwise a pure-JS BM25 index persisted as JSON
(`schema-memory.json`) with the identical API. The fallback exists
because `engines` promises Node >= 22 while `node:sqlite` landed in
22.5 behind a flag and was unflagged later — early 22.x cannot load it;
a native dependency was rejected (install-time compilation/downloads).
Agent tools `remember_memory` / `recall_memory` / `forget_memory` are
registered by the runtime only when enabled, as one unit with the
context injection: BM25-relevant memories for the goal are injected
under a token budget with provenance shown per entry. Existing memory
files (`MEMORY.md`, `.daedalus/MEMORY.md`, `.daedalus/memory.md`,
`.daedalus/memory/*.md`) are migrated in idempotently (deterministic
ids; identical re-import writes nothing) and stay readable/editable —
migration augments, never replaces; rules files are excluded from
auto-migration because they are already injected verbatim (opt in via
`migrateMemoryFiles(..., { includeRulesFiles: true })`). Stale chunks
from edited-out text are not auto-deleted. Credential-shaped content is
refused, same hard rule as per-user memory. A workspace with no store
and no memory files gets no section and nothing is created on disk.
Disable with `DAEDALUS_SCHEMA_MEMORY=off`; size the injection with
`DAEDALUS_SCHEMA_MEMORY_TOKENS` (default 800).

Measured (`core/tests/schema-memory.test.ts`, both backends): relevance
fixture (12 memories, 8 known queries) **top-1 8/8 and top-3 8/8** on
FTS5 and on JSON BM25. Seeded corpus of 1,000 memories: FTS5 search
avg ~3.2 ms / p95 ~3.9 ms, index 589,824 bytes; JSON BM25 avg ~7.7 ms /
p95 ~13.7 ms, file 427,908 bytes (seed: ~241 ms FTS5 vs ~9 ms JSON).
Retrieval is lexical BM25 only — no embeddings, no model call — so
paraphrase recall is bounded by shared vocabulary.

## 7. Helper model for titles

With `DAEDALUS_HELPER_MODEL` set (same base URL/API key as the main model),
`TaskRunner` asks the helper model for a 3–6 word title of the goal at task
start — 5s timeout, fail-silent, quotes stripped, capped at 80 chars. The
title lands on the task state, the final report (`report.title`), and the
`TASK_STARTED` event, so:

- the CLI run header prints `Task: <title> — <goal>`,
- the Web task picker prefers the title over the raw goal text.

When the variable is unset, the helper errors, or it times out, `title`
stays undefined and every UI falls back to the goal text exactly as before.
Child (orchestrator sub-) tasks are not titled.

## 8. Command-output compression

Caps alone keep the head and tail of a noisy command log; the signal (a
failure three screens in, the final verdict) is what the model actually
needs. So foreground `run_command` results pass through semantic
per-family filters (`core/src/agent/output-compression.ts`, an original
RTK-style implementation — concept provenance in `docs/THIRD_PARTY.md`)
before the caps+spill shaping:

- Families: `git` (status/diff/log, plus a `+A -R` diff census), `test`
  (runner summaries kept, passing noise folded), `build` (tsc/eslint/
  bundler verdicts + warnings), `install` (package changes + audit),
  `listing`, and a `generic` head/tail filter. Command families without a
  filter get `generic`; file reads and other tools are never compressed.
- Failure/error lines are kept verbatim in every family, repeated lines
  fold with `(×N)` counts, and the compression note appended for the
  model carries the raw→compressed char counts and the exit code.
- Nothing is destroyed: the raw output is written to the task store
  (`tool-output/` spill files) and the note names the path; read it back
  with `read_file` offset/limit. Compression only engages above 2,000
  chars or 40 lines, never returns text longer than the input, and the
  event log keeps the executor's untouched result either way.
- Savings are audited on the final report: `compressed_outputs`,
  `output_chars_before_compression`, `output_chars_after_compression`.

Default on. Disable with `DAEDALUS_OUTPUT_COMPRESSION=off`, the Web
Settings → "output compression" toggle, or `settings.outputCompression
= false`; with it off, command output reaches shaping byte-identical.

## 9. Read pagination + unchanged-read stub

`read_file` paginates by whole lines inside a 2,000-line / 50,000-char
budget (aligned with the tool-output caps, so a normal ~200-line file
can never truncate). Every result states its range in a header
(`[read_file <path> — lines X–Y of Z]`); a partial view ends with a
`…[truncated] PARTIAL view` notice stating the total, the shown range,
how many lines were received, and the exact continuation call
(`read_file(path="…", offset=<Y+1>, limit=<N>)`). A single line longer
than the budget is cut mid-line with a notice that it is not pageable
(use `run_command` byte tools). Before this, the file tools sliced at
16k chars with no continuation path — re-reading was rational, and the
model did it 8×.

A repeat `read_file`/`list_dir` whose content matches what the task was
already served (compared against the freshly executed result, so any
edit invalidates it by content, not by clock) is answered with a short
stub — "unchanged since your earlier read … already in your context" —
instead of re-emitting the file into history. The stub is only claimed
for ranges actually received in full: a shaped (truncated) serve records
nothing, and if context condensing has dropped older results since the
serve, the record is forgotten and the file is served fresh. The event
log keeps the raw result and flags the stub additively
(`unchanged_stub`).

## 10. Loop breaker, stall backstop, input-token budget, repetition/token-burn circuit breaker

Identical calls (tool + canonicalized args) are counted across the
whole task, not just a sliding window: **warn at 3** (with a specific
directive), **suppress at 4**, and at the **5th** the task hard-pauses —
the user is asked via a question card (continue a different way / stop
the task); continue re-arms the breaker with the directive injected
into the next turn, stop (or no answer path) ends the task. Suppressed
calls never execute.

Independently, the loop tracks *stalls*: a tool result is progress only
if it is a file change, a successful command, a download, or a NEW
observation (a result this task has not already seen). Anything else —
re-reads, repeated searches, stubs, errors — accrues, so alternating
read/search cycles stall out exactly like one repeated call (the old
identical-observation backstop reset on every alternation and let a
live run reach 14 requests / 264k input tokens). At 3 stalls the tailor
early-trigger fires (above); at 6 the task ends as **partial** with
honest evidence (`stuck: … no file change, no successful command, no
download, no new information`). The same partial treatment applies to
hard-pause stops and to the per-task **input-token budget**
(`DAEDALUS_INPUT_TOKEN_BUDGET`, default 100,000 provider-reported or
harness-estimated input tokens), which stops a runaway task with the
spend stated instead of letting it burn unbounded turns.

The tool-call guard cannot see identical assistant TEXT. A live Zed
GUI run via ACP (2027-01-02) repeated the same answer dozens of times
on a trivial task and burned ~260k tokens before `max_turn_requests`
ended it. The repetition circuit breaker
(`core/src/agent/repetition-breaker.ts`) therefore watches normalized
hashes (NFKC, lowercase, punctuation/whitespace collapsed) of three
shapes: the same or near-identical (word-set Jaccard ≥ 0.85) text-only
response `DAEDALUS_REPETITION_THRESHOLD` times in a row (default **3**;
responses carrying tool calls are exempt — a repeated preamble before
different calls is normal work), the same long chunk repeated
threshold + 2 times inside one response, and the same normalized tool
call (whitespace-variant args included) threshold + 3 times
consecutively — past the warn/suppress/hard-pause ladder above, which
keeps owning exact repeats and the user's continue choice. Tripping
stops the task as **stalled** (`repetition_stalled`, reported partial
with the reason as evidence, canonical status label `stalled`), emits
`LOOP_WARNING` + `TASK_STALLED`, and writes the reason (hash + streak,
never raw model text) to the hash-chained audit log. `0` disables it.
Any different response/call resets the streak, so normal varying
output never trips.

On top of that, a per-task token cap
(`DAEDALUS_TASK_TOKEN_CAP`, default **200,000**, `0` disables) meters
cumulative harness-estimated input plus provider-reported (or
estimated) output tokens — the same honest meter as the input budget,
since relay endpoints bill for prompt tokens this harness never sent.
At 80% a visible warning lands in Web/CLI/ACP; at 100% the task stops
cleanly as `budget_exhausted` with the spend stated and an audit-log
entry. The 100k input-only budget still applies underneath; raise the
cap too when raising the input budget. Both budgets and the threshold
are env-configurable as documented in the settings table below
(`DAEDALUS_INPUT_TOKEN_BUDGET=0` now disables the input budget too).

Parsed tool-call arguments are validated against the tool's schema
before dispatch (and before they can enter history): a malformed call —
e.g. the router-corrupted `start_line: "3,10"` string — is never
executed and never silently substituted; it returns a typed
`tool_call parse error` observation naming the field, the expected
type, and the schema, and counts on the same mistake ladder. The text
tool-call protocol also accepts the Anthropic `<invoke>`/`<parameter>`
dialect and turns orphan fragments (a leaked `</invoke>`) into a
malformed→repair exchange naming the exact accepted format instead of
silence.

## Settings summary

| Variable | Default | Effect |
|---|---|---|
| `DAEDALUS_EDIT_GUARD` | on | `off` disables post-edit syntax/LSP checks |
| `DAEDALUS_CONTEXT_LIMIT` | `128000` | Token budget for the context meter + condense threshold |
| `DAEDALUS_CONDENSE` | on | `off` disables tool-result clearing (old large results become placeholders) |
| `DAEDALUS_CONDENSE_THRESHOLD` | `0.7` | Fraction of the context budget past which clearing triggers |
| `DAEDALUS_TASK_NOTES` | on | `off` disables structured task notes (persisted + injected each request) |
| `DAEDALUS_REPO_MAP` | on | `off` disables the repo map + localization section in Plan mode |
| `DAEDALUS_REPO_MAP_TOKENS` | `1200` | Approximate token budget for the Plan-mode repo-map section |
| `DAEDALUS_SCHEMA_MEMORY` | on | `off` disables schema-memory injection + remember/recall/forget tools |
| `DAEDALUS_SCHEMA_MEMORY_TOKENS` | `800` | Approximate token budget for the injected schema-memory section |
| `DAEDALUS_HELPER_MODEL` | unset | Cheap model used only to title tasks |
| `DAEDALUS_OUTPUT_COMPRESSION` | on | `off` disables semantic filtering of `run_command` output (caps+spill still apply) |
| `DAEDALUS_TAILOR_EARLY_ESCALATION` | on | `off` disables pinning a looping task to the strongest pool model (directive + fail-fast remain) |
| `DAEDALUS_INPUT_TOKEN_BUDGET` | `100000` | Per-task input-token budget; crossing it stops the task as partial with the spend stated; `0` disables |
| `DAEDALUS_REPETITION_THRESHOLD` | `3` | Consecutive identical/near-identical text-only responses that stop the task as stalled (`repetition_stalled`); `0` disables, minimum 2 |
| `DAEDALUS_TASK_TOKEN_CAP` | `200000` | Per-task token cap (metered input estimate + output); warning at 80%, clean `budget_exhausted` stop at 100%; `0` disables |
