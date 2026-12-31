# Evaluation task suites

Three suites, selected with `--suite core|hard|terminal|all` on
`evaluation/runners/run-evaluation.ts`:

- `tasks.json` — **core** suite: the original 12 tasks (4 `bug_fix`,
  4 `feature_addition`, 4 `refactor`). Unchanged since Phase 10; the
  single-shot baseline and OpenCode runners read only this file.
- `tasks-hard.json` — **hard** suite: 14 `multi_file_bug` tasks.
  Synthesized bugs spanning 2+ files; the prompt describes the symptom
  only.
- `tasks-terminal.json` — **terminal** suite: 18 `terminal` tasks
  (shell/file/git/data manipulation, final-state checked, no network,
  solvable inside the Fase 1.5 sandbox + `run_command` allowlist).

Hard/terminal tasks declare a `heldOutValidator` under
`evaluation/held-out/` — outside the fixture workspace, never named in
the prompt — plus a `mutationScript` (deliberately wrong/partial fix)
that the validator must reject. `setupCommands` are harness-side
fixture steps (e.g. `git init` + initial commit) run before the agent
starts and never shown to it. `deterministicScript` is the reference
solution used by the scripted provider and by mutation checking; it is
not live model behaviour.

Validate all suites and prove the validators discriminate:

```bash
cd Daedalus
node --experimental-strip-types evaluation/runners/run-evaluation.ts --validate-suite
node --experimental-strip-types evaluation/runners/mutation-check.ts
```

See `docs/evaluation.md` for design, the held-out principle and its
limits, and recorded results.
