import { randomUUID } from "node:crypto";
import {
  AcpServer,
  TaskRunner,
  VERSION,
  loadSettings,
  type AcpPromptContext,
  type AcpSession,
  type AcpStopReason,
  type AcpUpdate,
  type Event,
} from "@s3r3/core";
import { finalResultText } from "./headless.ts";

/**
 * Fase 3.6 — `daedalus acp`: Agent Client Protocol server over stdio.
 *
 * stdout is the NDJSON JSON-RPC channel and nothing else; diagnostics go
 * to stderr. Each ACP session gets its own TaskRunner rooted at the
 * session cwd, in manual mode: every mutation/command approval is routed
 * to the editor via `session/request_permission` (allow-once /
 * allow-always / reject). Cancelling a turn cancels the Daedalus task.
 *
 * Limits (advertised honestly in initialize): no session/load, no
 * image/audio/embedded-context prompt blocks, stdio MCP servers only,
 * no client fs/terminal methods (Daedalus uses its own confined tools).
 */

type SessionState = {
  runner: TaskRunner;
  activeTaskId?: string;
  /** Cumulative MODEL_TEXT_DELTA text already forwarded this turn. */
  streamedText: string;
  /** Every agent_message_chunk text forwarded this turn (final-chunk dedupe). */
  streamedAll: string;
  messageSeq: number;
};

const TOOL_KINDS: Record<string, string> = {
  read_file: "read",
  list_dir: "read",
  search_files: "search",
  grep: "search",
  write_file: "edit",
  edit_file: "edit",
  delete_file: "delete",
  move_file: "move",
  run_command: "execute",
  web_fetch: "fetch",
  web_search: "fetch",
};

export function acpToolKind(tool: string): string {
  return TOOL_KINDS[tool] ?? "other";
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function toolTitle(tool: string, args: unknown): string {
  const record = asRecord(args);
  const target = [record.path, record.command, record.query, record.url]
    .find((value): value is string => typeof value === "string" && value.length > 0);
  return target ? `${tool} ${target}`.slice(0, 200) : tool;
}

/** Map one Daedalus event to zero or more ACP session updates. */
export function acpUpdatesForEvent(event: Event, state: { streamedText: string; messageSeq: number; streamedAll?: string }): AcpUpdate[] {
  const payload = asRecord(event.payload);
  switch (event.type) {
    case "MODEL_TEXT_DELTA": {
      const text = typeof payload.text === "string" ? payload.text : "";
      if (!text) return [];
      const suffix = text.startsWith(state.streamedText) ? text.slice(state.streamedText.length) : text;
      state.streamedText = text;
      if (payload.final === true) {
        state.streamedText = "";
        state.messageSeq++;
      }
      if (suffix && state.streamedAll !== undefined) state.streamedAll += suffix;
      return suffix
        ? [{ sessionUpdate: "agent_message_chunk", messageId: `msg_${state.messageSeq}`, content: { type: "text", text: suffix } }]
        : [];
    }
    case "THOUGHT": {
      const text = typeof payload.text === "string" ? payload.text : "";
      return text
        ? [{ sessionUpdate: "agent_thought_chunk", content: { type: "text", text } }]
        : [];
    }
    case "PLAN_CREATED": {
      const plan = asRecord(payload.plan);
      const steps = Array.isArray(plan.steps) ? plan.steps : [];
      const entries = steps.flatMap((step) => {
        const record = asRecord(step);
        if (typeof record.intent !== "string" || !record.intent) return [];
        return [{
          content: record.intent,
          priority: "medium" as const,
          status: record.status === "done" ? "completed" as const
            : record.status === "active" ? "in_progress" as const
            : "pending" as const,
        }];
      });
      return entries.length ? [{ sessionUpdate: "plan", entries }] : [];
    }
    case "TOOL_CALL_STARTED": {
      state.streamedText = "";
      const call = asRecord(payload.call);
      const tool = typeof call.tool === "string" ? call.tool : "tool";
      return [{
        sessionUpdate: "tool_call",
        toolCallId: typeof call.id === "string" ? call.id : randomUUID(),
        title: toolTitle(tool, call.args),
        name: tool,
        kind: acpToolKind(tool),
        status: "in_progress",
        ...(call.args !== undefined ? { rawInput: call.args } : {}),
      }];
    }
    case "LOOP_WARNING": {
      // Circuit-breaker warnings/stops (repetition, token cap) carry a
      // human detail: surface it in the editor instead of letting the
      // turn end silently — the Zed incident repeated the same answer
      // dozens of times with nothing telling the user why it stopped.
      const detail = typeof payload.detail === "string" ? payload.detail : "";
      return detail
        ? [{ sessionUpdate: "agent_message_chunk", messageId: `msg_${++state.messageSeq}`, content: { type: "text", text: `\n${detail}\n` } }]
        : [];
    }
    case "TOOL_CALL_FINISHED": {
      const call = asRecord(payload.call);
      const result = asRecord(payload.result);
      const output = typeof result.output === "string" ? result.output : "";
      return [{
        sessionUpdate: "tool_call_update",
        toolCallId: typeof call.id === "string" ? call.id : "unknown",
        status: result.status === "ok" ? "completed" : "failed",
        ...(output
          ? { content: [{ type: "content" as const, content: { type: "text" as const, text: output.slice(0, 4000) } }] }
          : {}),
      }];
    }
    default:
      return [];
  }
}

/**
 * Map a Daedalus run outcome to an ACP stop reason (spec v1): `cancelled`
 * is only the acknowledgement of a client `session/cancel`, never a
 * failure label; a turn that failed (provider error budget exhausted,
 * validation failure, watchdog abort) is a JSON-RPC error response
 * (`'error'` here), and exhausting the iteration budget is
 * `max_turn_requests`.
 */
export function acpStopReason(
  outcome: string,
  cancelled: boolean,
  lastError?: string,
): AcpStopReason | "error" {
  if (cancelled) return "cancelled";
  if (outcome === "success" || outcome === "partial") return "end_turn";
  if (outcome === "stopped" && lastError === "max_iterations") return "max_turn_requests";
  return "error";
}

export type RunAcpOptions = {
  input: AsyncIterable<string>;
  write: (line: string) => void;
};

/** Serve ACP until stdin closes. Used by the `acp` CLI command and tests. */
export async function runAcpServer(options: RunAcpOptions): Promise<void> {
  const sessions = new Map<string, SessionState>();
  const settings = loadSettings();

  const stateFor = (session: AcpSession): SessionState => {
    let state = sessions.get(session.sessionId);
    if (!state) {
      state = {
        runner: new TaskRunner({
          workspaceRoot: session.cwd,
          settings,
          mode: "manual",
          approvalPolicy: "ask",
          autoApprove: false,
          questionGate: false,
          streamText: true,
          ...(session.mcpServers.length
            ? {
                mcpServers: session.mcpServers.map((server) => ({
                  name: server.name,
                  command: server.command,
                  args: server.args,
                  env: server.env,
                })),
              }
            : {}),
        }),
        streamedText: "",
        streamedAll: "",
        messageSeq: 0,
      };
      sessions.set(session.sessionId, state);
    }
    return state;
  };

  const server = new AcpServer({
    agentInfo: { name: "daedalus", title: "Daedalus", version: VERSION },
    write: options.write,
    onCancel: (session) => {
      const state = sessions.get(session.sessionId);
      if (state?.activeTaskId) state.runner.cancel(state.activeTaskId);
    },
    onPrompt: async (context: AcpPromptContext, promptText: string) => {
      const state = stateFor(context.session);
      state.streamedText = "";
      state.streamedAll = "";
      const taskId = randomUUID();
      state.activeTaskId = taskId;
      const priorContext = context.session.history.length
        ? `Prior turns in this ACP session:\n${context.session.history.slice(-10).join("\n")}`
        : undefined;
      try {
        const result = await state.runner.run({
          goal: promptText,
          taskId,
          mode: "manual",
          autoApprove: false,
          ...(priorContext ? { priorContext } : {}),
          onEvent: (event) => {
            for (const update of acpUpdatesForEvent(event, state)) context.update(update);
          },
          onApproval: async (key) => {
            const outcome = await context.requestPermission({
              toolCallId: key.callId ?? `approval_${randomUUID()}`,
              title: `${key.tool}${key.path ? ` ${key.path}` : ""} (${key.action})`,
              name: key.tool,
              kind: acpToolKind(key.tool),
              rawInput: { action: key.action, ...(key.path ? { path: key.path } : {}) },
            });
            if (outcome === "allow_once") return { decision: "grant" as const };
            if (outcome === "allow_always") return { decision: "grant" as const, remember: true };
            return { decision: "deny" as const };
          },
        });
        const text = finalResultText(result.events, result.report);
        // The final summary usually repeats text already streamed as
        // agent_message_chunk deltas; sending it again duplicates the
        // answer in the editor.
        if (text && !state.streamedAll.includes(text.trim())) {
          context.update({
            sessionUpdate: "agent_message_chunk",
            messageId: `msg_${++state.messageSeq}`,
            content: { type: "text", text },
          });
        }
        const metrics = result.report.metrics;
        const usage = metrics.tokens_total !== undefined
          ? {
              totalTokens: metrics.tokens_total,
              inputTokens: metrics.tokens_input ?? 0,
              outputTokens: metrics.tokens_output ?? 0,
            }
          : undefined;
        const stopReason = acpStopReason(result.outcome, context.cancelled, result.state.last_error);
        if (stopReason === "error") {
          // Spec v1: a turn that failed ends as a JSON-RPC error response
          // to session/prompt, not a stop reason. The session itself
          // survives for the next prompt.
          throw Object.assign(
            new Error(text || `task ${result.outcome}${result.state.last_error ? `: ${result.state.last_error}` : ""}`),
            { code: -32603 },
          );
        }
        return { stopReason, ...(usage ? { usage } : {}), summary: text.slice(0, 500) };
      } finally {
        if (state.activeTaskId === taskId) state.activeTaskId = undefined;
      }
    },
  });

  await server.serve(options.input);
}
