# ACP server (`daedalus acp`)

Daedalus speaks the [Agent Client Protocol](https://agentclientprotocol.com)
(protocol v1) so ACP-capable editors can drive it as their agent:

```sh
daedalus acp
```

Transport is NDJSON JSON-RPC 2.0 over stdio: stdout carries only protocol
messages, diagnostics go to stderr. Point your editor's ACP agent command at
`daedalus acp` (model/provider configuration is the usual Daedalus settings /
`LLM_*` environment).

## Supported subset (advertised honestly in `initialize`)

- `initialize` — protocol version negotiation (v1), capabilities, agent info.
- `session/new` — absolute `cwd`; stdio `mcpServers` are bridged as tools
  (subject to the MCP pin checks). Each session gets its own runner rooted at
  `cwd`, and prior turns ride into the next prompt as context.
- `session/prompt` — baseline content blocks: `text` and `resource_link`.
  Progress streams back as `session/update` notifications
  (`agent_message_chunk`, `agent_thought_chunk`, `plan`, `tool_call`,
  `tool_call_update`); the response carries `stopReason`
  (`end_turn` / `cancelled` / `refusal`) and token `usage` when the provider
  reported it.
- `session/request_permission` — sessions run in manual mode: every mutation
  or command asks the editor first (`allow_once`, `allow_always`,
  `reject_once`, `reject_always`). Anything other than an explicit allow
  selection is a denial.
- `session/cancel` — cancels the running Daedalus task; the prompt response
  then reports `stopReason: "cancelled"`.

## Limits

- No `session/load` / `resume` / `list` (`loadSession: false`): sessions live
  for the process lifetime.
- No image / audio / embedded-context prompt blocks (not advertised; such
  blocks are refused with `-32602`).
- MCP servers must be stdio (`mcpCapabilities.http/sse: false`).
- No client file-system or terminal methods: Daedalus uses its own confined
  tools inside the session `cwd`, with the same sandbox and permission rules
  as the CLI/Web.
- One prompt turn at a time per session.
