import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';

/**
 * Fase 3.6 — Agent Client Protocol (ACP) server, spec v1 subset.
 *
 * Grounded in the official specification (agentclientprotocol.com,
 * protocol v1: overview / initialization / session-setup / prompt-turn /
 * tool-calls, read 2027-01-01):
 *  - JSON-RPC 2.0, NDJSON framing over stdio, no batches;
 *  - `initialize` negotiates the integer protocolVersion (agent echoes a
 *    supported version, else answers its latest = 1) and capabilities;
 *  - baseline agent methods: `initialize`, `session/new`, `session/prompt`,
 *    plus the `session/cancel` notification and `session/update`
 *    notifications from the agent;
 *  - `session/request_permission` is an agent→client request with
 *    allow_once/allow_always/reject_once/reject_always options; the client
 *    answers `{outcome:{outcome:"selected",optionId}}` or cancelled;
 *  - prompt content blocks: baseline `text` + `resource_link` (image/audio/
 *    embedded resource are NOT advertised, so they are refused);
 *  - stop reasons: end_turn | max_tokens | max_turn_requests | refusal |
 *    cancelled;
 *  - unknown session = JSON-RPC error -32002 (ACP error page).
 *
 * Honest limits: no `session/load`/`resume`/`list` (loadSession: false),
 * no client fs/terminal methods (the agent uses its own confined tools),
 * MCP servers passed to session/new must be stdio servers (http/sse are
 * not advertised and are refused), one prompt turn at a time per session.
 */

export const ACP_PROTOCOL_VERSION = 1;

export type AcpStopReason = 'end_turn' | 'max_tokens' | 'max_turn_requests' | 'refusal' | 'cancelled';

export type AcpSession = {
  sessionId: string;
  cwd: string;
  mcpServers: Array<{ name: string; command: string; args: string[]; env: Record<string, string> }>;
  /** Prior prompt/result summaries, for multi-turn context. */
  history: string[];
};

export type AcpUpdate =
  | { sessionUpdate: 'agent_message_chunk'; messageId?: string; content: { type: 'text'; text: string } }
  | { sessionUpdate: 'agent_thought_chunk'; messageId?: string; content: { type: 'text'; text: string } }
  | {
      sessionUpdate: 'tool_call';
      toolCallId: string;
      title: string;
      name?: string;
      kind?: string;
      status: 'pending' | 'in_progress' | 'completed' | 'failed';
      rawInput?: unknown;
    }
  | {
      sessionUpdate: 'tool_call_update';
      toolCallId: string;
      status?: 'pending' | 'in_progress' | 'completed' | 'failed';
      content?: Array<{ type: 'content'; content: { type: 'text'; text: string } }>;
      rawOutput?: unknown;
    }
  | { sessionUpdate: 'plan'; entries: Array<{ content: string; priority: 'high' | 'medium' | 'low'; status: 'pending' | 'in_progress' | 'completed' }> };

export type AcpPermissionRequest = {
  toolCallId: string;
  title: string;
  name?: string;
  kind?: string;
  rawInput?: unknown;
};

export type AcpPermissionOutcome = 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always' | 'cancelled';

export type AcpPromptContext = {
  session: AcpSession;
  /** True after session/cancel for this turn. */
  readonly cancelled: boolean;
  update: (update: AcpUpdate) => void;
  /**
   * Ask the client. Only an explicit allow_* selection grants; a reject,
   * cancelled outcome, malformed response, or transport error never does.
   */
  requestPermission: (request: AcpPermissionRequest) => Promise<AcpPermissionOutcome>;
};

export type AcpPromptResult = {
  stopReason: AcpStopReason;
  /** Optional usage block (spec: totalTokens/inputTokens/outputTokens). */
  usage?: { totalTokens: number; inputTokens: number; outputTokens: number };
  /** One-line summary kept in session history for the next turn. */
  summary?: string;
};

export type AcpServerOptions = {
  agentInfo: { name: string; title?: string; version: string };
  onPrompt: (context: AcpPromptContext, promptText: string) => Promise<AcpPromptResult>;
  onCancel?: (session: AcpSession) => void;
  /** Sink for one NDJSON line (without trailing newline handling). */
  write: (line: string) => void;
};

type JsonRpcMessage = {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
};

const ERR = {
  parse: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
  unknownSession: -32002,
} as const;

export class AcpServer {
  readonly #options: AcpServerOptions;
  readonly #sessions = new Map<string, AcpSession>();
  readonly #activeTurns = new Map<string, { cancelled: boolean }>();
  readonly #pendingClientRequests = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  #initialized = false;
  #nextClientRequestId = 1;

  constructor(options: AcpServerOptions) {
    this.#options = options;
  }

  get sessions(): AcpSession[] {
    return [...this.#sessions.values()];
  }

  /** Serve NDJSON lines until the input ends. */
  async serve(input: AsyncIterable<string>): Promise<void> {
    let buffer = '';
    const inFlight = new Set<Promise<void>>();
    const dispatch = (line: string): void => {
      const task = this.handleLine(line).catch(() => undefined);
      inFlight.add(task);
      void task.finally(() => inFlight.delete(task));
    };
    for await (const chunk of input) {
      buffer += chunk;
      let newline = buffer.indexOf('\n');
      while (newline >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line) dispatch(line);
        newline = buffer.indexOf('\n');
      }
    }
    const tail = buffer.trim();
    if (tail) dispatch(tail);
    await Promise.all([...inFlight]);
  }

  async handleLine(line: string): Promise<void> {
    let message: JsonRpcMessage;
    try {
      message = JSON.parse(line) as JsonRpcMessage;
    } catch {
      this.#sendError(null, ERR.parse, 'Parse error');
      return;
    }
    // Response to one of our agent→client requests (request_permission).
    if (message.method === undefined && message.id !== undefined && message.id !== null) {
      const pending = this.#pendingClientRequests.get(String(message.id));
      if (pending) {
        this.#pendingClientRequests.delete(String(message.id));
        if (message.error) pending.reject(new Error(message.error.message));
        else pending.resolve(message.result);
      }
      return;
    }
    if (typeof message.method !== 'string') {
      if (message.id !== undefined) this.#sendError(message.id, ERR.invalidRequest, 'Invalid Request');
      return;
    }
    const isNotification = message.id === undefined;
    try {
      const result = await this.#dispatch(message.method, message.params);
      if (!isNotification) this.#send({ jsonrpc: '2.0', id: message.id, result: result ?? {} });
    } catch (error) {
      if (isNotification) return; // notifications never receive responses
      const rpcError = error as { code?: unknown; message?: unknown };
      const code = typeof rpcError.code === 'number' ? rpcError.code : ERR.internal;
      this.#sendError(message.id ?? null, code, error instanceof Error ? error.message : String(error));
    }
  }

  async #dispatch(method: string, params: unknown): Promise<unknown> {
    switch (method) {
      case 'initialize':
        return this.#initialize(params);
      case 'session/new':
        this.#requireInitialized();
        return this.#sessionNew(params);
      case 'session/prompt':
        this.#requireInitialized();
        return this.#sessionPrompt(params);
      case 'session/cancel':
        this.#sessionCancel(params);
        return {};
      case 'authenticate':
        // No auth methods are advertised; nothing to authenticate.
        return {};
      default:
        throw rpcError(ERR.methodNotFound, `Method not found: ${method}`);
    }
  }

  #requireInitialized(): void {
    if (!this.#initialized) throw rpcError(ERR.invalidRequest, 'initialize must be called first');
  }

  #initialize(params: unknown): unknown {
    const record = asRecord(params);
    const requested = record.protocolVersion;
    if (typeof requested !== 'number' || !Number.isInteger(requested)) {
      throw rpcError(ERR.invalidParams, 'protocolVersion (integer) is required');
    }
    this.#initialized = true;
    return {
      // Echo a supported version; otherwise answer our latest (spec).
      protocolVersion: requested === ACP_PROTOCOL_VERSION ? requested : ACP_PROTOCOL_VERSION,
      agentCapabilities: {
        loadSession: false,
        promptCapabilities: { image: false, audio: false, embeddedContext: false },
        mcpCapabilities: { http: false, sse: false },
      },
      agentInfo: this.#options.agentInfo,
      authMethods: [],
    };
  }

  #sessionNew(params: unknown): unknown {
    const record = asRecord(params);
    const cwd = record.cwd;
    if (typeof cwd !== 'string' || !isAbsolute(cwd)) {
      throw rpcError(ERR.invalidParams, 'cwd must be an absolute path');
    }
    const mcpServers: AcpSession['mcpServers'] = [];
    const rawServers = record.mcpServers ?? [];
    if (!Array.isArray(rawServers)) throw rpcError(ERR.invalidParams, 'mcpServers must be an array');
    for (const entry of rawServers) {
      const server = asRecord(entry);
      if (typeof server.type === 'string' && server.type !== 'stdio') {
        throw rpcError(ERR.invalidParams, `MCP server type "${server.type}" is not supported (stdio only)`);
      }
      if (typeof server.name !== 'string' || typeof server.command !== 'string') {
        throw rpcError(ERR.invalidParams, 'each mcpServer needs string name and command');
      }
      const env: Record<string, string> = {};
      if (Array.isArray(server.env)) {
        for (const pair of server.env) {
          const item = asRecord(pair);
          if (typeof item.name === 'string' && typeof item.value === 'string') env[item.name] = item.value;
        }
      } else if (server.env && typeof server.env === 'object') {
        for (const [key, value] of Object.entries(server.env as Record<string, unknown>)) {
          if (typeof value === 'string') env[key] = value;
        }
      }
      mcpServers.push({
        name: server.name,
        command: server.command,
        args: Array.isArray(server.args) ? server.args.filter((arg): arg is string => typeof arg === 'string') : [],
        env,
      });
    }
    const session: AcpSession = {
      sessionId: `sess_${randomUUID().replace(/-/g, '')}`,
      cwd,
      mcpServers,
      history: [],
    };
    this.#sessions.set(session.sessionId, session);
    return { sessionId: session.sessionId };
  }

  async #sessionPrompt(params: unknown): Promise<unknown> {
    const record = asRecord(params);
    const sessionId = record.sessionId;
    const session = typeof sessionId === 'string' ? this.#sessions.get(sessionId) : undefined;
    if (!session) throw rpcError(ERR.unknownSession, `Unknown session: ${String(sessionId)}`);
    if (this.#activeTurns.has(session.sessionId)) {
      throw rpcError(ERR.invalidRequest, 'a prompt turn is already active for this session');
    }
    const promptText = promptBlocksToText(record.prompt);
    const turn = { cancelled: false };
    this.#activeTurns.set(session.sessionId, turn);
    const context: AcpPromptContext = {
      session,
      get cancelled() { return turn.cancelled; },
      update: (update) => {
        this.#send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: { sessionId: session.sessionId, update },
        });
      },
      requestPermission: async (request) => {
        if (turn.cancelled) return 'cancelled';
        const result = await this.#callClient('session/request_permission', {
          sessionId: session.sessionId,
          toolCall: {
            toolCallId: request.toolCallId,
            title: request.title,
            ...(request.name ? { name: request.name } : {}),
            ...(request.kind ? { kind: request.kind } : {}),
            status: 'pending',
            ...(request.rawInput !== undefined ? { rawInput: request.rawInput } : {}),
          },
          options: [
            { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'allow-always', name: 'Allow always', kind: 'allow_always' },
            { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
            { optionId: 'reject-always', name: 'Reject always', kind: 'reject_always' },
          ],
        }).catch(() => undefined);
        const outcome = asRecord(asRecord(result).outcome);
        if (outcome.outcome !== 'selected') return 'cancelled';
        switch (outcome.optionId) {
          case 'allow-once': return 'allow_once';
          case 'allow-always': return 'allow_always';
          case 'reject-always': return 'reject_always';
          default: return 'reject_once';
        }
      },
    };
    try {
      const result = await this.#options.onPrompt(context, promptText);
      session.history.push(`user: ${promptText.slice(0, 500)}`);
      if (result.summary) session.history.push(`agent: ${result.summary.slice(0, 500)}`);
      return {
        stopReason: turn.cancelled ? 'cancelled' : result.stopReason,
        ...(result.usage ? { usage: result.usage } : {}),
      };
    } catch (error) {
      if (turn.cancelled) return { stopReason: 'cancelled' };
      throw error;
    } finally {
      this.#activeTurns.delete(session.sessionId);
    }
  }

  #sessionCancel(params: unknown): void {
    const record = asRecord(params);
    const session = typeof record.sessionId === 'string' ? this.#sessions.get(record.sessionId) : undefined;
    if (!session) return;
    const turn = this.#activeTurns.get(session.sessionId);
    if (turn) turn.cancelled = true;
    this.#options.onCancel?.(session);
  }

  #callClient(method: string, params: unknown): Promise<unknown> {
    const id = this.#nextClientRequestId++;
    return new Promise((resolve, reject) => {
      this.#pendingClientRequests.set(String(id), { resolve, reject });
      this.#send({ jsonrpc: '2.0', id, method, params });
    });
  }

  #send(message: unknown): void {
    this.#options.write(`${JSON.stringify(message)}\n`);
  }

  #sendError(id: string | number | null, code: number, message: string): void {
    this.#send({ jsonrpc: '2.0', id, error: { code, message } });
  }
}

function rpcError(code: number, message: string): Error & { code: number } {
  return Object.assign(new Error(message), { code });
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

/** Baseline prompt blocks: text + resource_link; anything else is refused. */
export function promptBlocksToText(prompt: unknown): string {
  if (!Array.isArray(prompt)) throw rpcError(ERR.invalidParams, 'prompt must be an array of content blocks');
  const parts: string[] = [];
  for (const block of prompt) {
    const record = asRecord(block);
    if (record.type === 'text' && typeof record.text === 'string') {
      parts.push(record.text);
    } else if (record.type === 'resource_link' && typeof record.uri === 'string') {
      parts.push(`[resource: ${typeof record.name === 'string' ? record.name : record.uri} (${record.uri})]`);
    } else {
      throw rpcError(ERR.invalidParams, `unsupported prompt content block type: ${String(record.type)} (baseline text/resource_link only)`);
    }
  }
  return parts.join('\n');
}
