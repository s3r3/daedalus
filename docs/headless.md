# Headless / CI mode (Fase 3.5)

```bash
daedalus -p "<goal>"                          # print final answer text only
daedalus -p "<goal>" --output-format json     # one stable JSON object
daedalus run "<goal>" --print --output-format stream-json
daedalus run "<goal>" --json                  # legacy alias of stream-json
daedalus run "<goal>" --ci                    # CI: stream-json, never prompts
```

Print mode never prompts: mutating approvals are denied unless `--yolo`
is passed deliberately. Stdout carries only the result; diagnostics go to
stderr.

## `--output-format json` schema (version 1)

One JSON object on stdout, described by
[`headless-result.schema.json`](./headless-result.schema.json):

```json
{
  "schema_version": 1,
  "type": "result",
  "outcome": "success | partial | failed | stopped",
  "exit_code": 0,
  "result": "final answer text",
  "task_id": "…",
  "report": { "task_id": "…", "outcome": "…", "diff": "…", "evidence": [], "metrics": {}, "cost": {"status": "unknown", "reason": "BELUM ADA: …"} }
}
```

On a thrown error the object is
`{"schema_version":1,"type":"result","outcome":"failed","exit_code":1,"result":"","error":"…"}`.

`stream-json` emits one NDJSON event per line (the core `Event` shape:
`seq`, `task_id`, `type`, `payload`, `ts`), then the final
`{"report": …, "outcome": …}` line (`--ci` adds `exit_code`).

## Exit codes (stable)

| Code | Meaning |
|---:|---|
| 0 | success |
| 1 | failed / thrown error |
| 2 | partial (also usage errors, e.g. invalid `--output-format`) |
| 3 | stopped |
| 130 | SIGINT |
