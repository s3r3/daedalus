import type { ToolDefinition } from '../tools/registry.ts';
import type { ToolResult } from '../contracts.ts';
import { McpClient, isPlainObject, sanitizeToolSegment, type McpClientOptions, type McpRemoteTool, type McpServerConfig } from './client.ts';
import { readConfinedFile, resolveConfinedPathSync } from '../path-confinement.ts';
import { McpPinStore, hashMcpTool, type McpPinMode, type McpPinViolation } from './pins.ts';

export type { McpServerConfig } from './client.ts';

export type McpServerStatus = {
  name: string;
  connected: boolean;
  toolCount: number;
  error?: string;
  /** Fase 3.3: tools denied because their pinned description/schema changed. */
  pinViolations?: McpPinViolation[];
};

export type McpManagerOptions = McpClientOptions & {
  /** Pin mode (Fase 3.3); default deny when a workspace root is known. */
  pinMode?: McpPinMode;
  /** Accept changed descriptions and rewrite pins (DAEDALUS_MCP_REPIN). */
  repin?: boolean;
  /** Ask-mode decision seam; absent/false = deny (fail closed). */
  onPinViolation?: (violation: McpPinViolation) => Promise<boolean> | boolean;
};

export const MCP_CONFIG_RELATIVE_PATH = '.daedalus/mcp.json';

/**
 * Load MCP server definitions from `<workspace>/.daedalus/mcp.json`:
 * `{ "servers": [{ "name", "command", "args"?, "env"?, "timeoutMs"? }] }`.
 * A missing or malformed file yields an empty list plus a human-readable
 * problem string instead of throwing, so a broken config never bricks a run.
 */
export async function loadMcpConfig(workspaceRoot: string): Promise<{ servers: McpServerConfig[]; problems: string[] }> {
  let raw: string;
  try {
    // Confined read: a symlinked `.daedalus/` or `mcp.json` pointing
    // outside the workspace must not supply server definitions.
    raw = (await readConfinedFile(workspaceRoot, MCP_CONFIG_RELATIVE_PATH)).toString('utf8');
  } catch (error) {
    if (String(error).includes('escapes workspace root')) {
      return { servers: [], problems: [`${MCP_CONFIG_RELATIVE_PATH}: refused — config path escapes the workspace root (symlink?)`] };
    }
    return { servers: [], problems: [] };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return { servers: [], problems: [`${MCP_CONFIG_RELATIVE_PATH}: invalid JSON (${(error as Error).message})`] };
  }
  if (!isPlainObject(parsed) || !Array.isArray(parsed.servers)) {
    return { servers: [], problems: [`${MCP_CONFIG_RELATIVE_PATH}: expected an object with a "servers" array`] };
  }
  const servers: McpServerConfig[] = [];
  const problems: string[] = [];
  for (const [index, entry] of parsed.servers.entries()) {
    if (!isPlainObject(entry) || typeof entry.name !== 'string' || typeof entry.command !== 'string' || !entry.name || !entry.command) {
      problems.push(`${MCP_CONFIG_RELATIVE_PATH}: servers[${index}] needs string "name" and "command"`);
      continue;
    }
    servers.push({
      name: entry.name,
      command: entry.command,
      args: Array.isArray(entry.args) ? entry.args.filter((arg): arg is string => typeof arg === 'string') : undefined,
      env: isPlainObject(entry.env)
        ? Object.fromEntries(Object.entries(entry.env).filter(([, v]) => typeof v === 'string') as Array<[string, string]>)
        : undefined,
      timeoutMs: typeof entry.timeoutMs === 'number' && entry.timeoutMs > 0 ? entry.timeoutMs : undefined,
    });
  }
  return { servers, problems };
}


const MCP_PATH_KEYS = new Set([
  'path', 'paths', 'file', 'files', 'filepath', 'file_path', 'filename', 'file_name',
  'directory', 'dir', 'cwd', 'root', 'workspace', 'workspace_root', 'uri',
]);

/**
 * Validate path-shaped MCP tool arguments against the workspace before the
 * call leaves Daedalus. Since Fase 1.5 MCP server processes are also
 * OS-sandboxed (writes only workspace + tmp, credentials masked,
 * network off by default), but defense in depth still applies: the
 * harness must not hand them a path that resolves outside the
 * workspace through `../`, an
 * absolute spelling, a UNC/drive spelling, `~` expansion, or a symlink.
 * Only well-known path argument names are inspected; other strings are
 * opaque tool data. Returns an error message, or undefined when clean.
 */
export function validateMcpPathArguments(args: unknown, workspaceRoot: string): string | undefined {
  const visit = (value: unknown, key: string | undefined): string | undefined => {
    if (typeof value === 'string') {
      if (!key || !MCP_PATH_KEYS.has(key) || value.trim().length === 0) return undefined;
      let candidate = value.trim();
      if (/^file:/i.test(candidate)) {
        try {
          candidate = decodeURIComponent(new URL(candidate).pathname);
        } catch {
          return `MCP path argument "${key}" is not a valid file URI`;
        }
      } else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate)) {
        return undefined; // non-file URI: not a filesystem path
      }
      if (candidate === '~' || candidate.startsWith('~/') || candidate.startsWith('~\\')) {
        return `MCP path argument "${key}" escapes the workspace root (home-relative path)`;
      }
      try {
        resolveConfinedPathSync(workspaceRoot, candidate);
      } catch {
        return `MCP path argument "${key}" escapes the workspace root`;
      }
      return undefined;
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        const problem = visit(item, key);
        if (problem) return problem;
      }
      return undefined;
    }
    if (isPlainObject(value)) {
      for (const [childKey, childValue] of Object.entries(value)) {
        const problem = visit(childValue, childKey.toLowerCase());
        if (problem) return problem;
      }
    }
    return undefined;
  };
  return visit(args, undefined);
}

const MAX_TOOL_OUTPUT = 16_000;

/**
 * Owns every configured MCP server connection for one run. Servers connect in
 * parallel; a server that fails to start is recorded in `status()` and simply
 * contributes no tools — the task itself never fails because of it.
 */
export class McpManager {
  readonly #configs: McpServerConfig[];
  readonly #clientOptions: McpManagerOptions;
  readonly #pinStore?: McpPinStore;
  readonly #entries = new Map<string, { client: McpClient; tools: McpRemoteTool[] }>();
  readonly #statuses = new Map<string, McpServerStatus>();

  constructor(servers: McpServerConfig[] = [], clientOptions: McpManagerOptions = {}) {
    this.#configs = servers;
    this.#clientOptions = clientOptions;
    if (clientOptions.workspaceRoot && (clientOptions.pinMode ?? 'deny') !== 'off') {
      this.#pinStore = new McpPinStore(clientOptions.workspaceRoot);
    }
    for (const server of servers) {
      this.#statuses.set(server.name, { name: server.name, connected: false, toolCount: 0 });
    }
  }

  get configuredServers(): McpServerConfig[] {
    return [...this.#configs];
  }

  status(): McpServerStatus[] {
    return this.#configs.map((server) => this.#statuses.get(server.name) ?? { name: server.name, connected: false, toolCount: 0 });
  }

  async connectAll(): Promise<McpServerStatus[]> {
    await Promise.all(this.#configs.map(async (config) => {
      const client = new McpClient(config, this.#clientOptions);
      try {
        await client.connect();
        const listed = await client.listTools();
        const { allowed, violations } = await this.#verifyPins(config.name, listed);
        this.#entries.set(config.name, { client, tools: allowed });
        this.#statuses.set(config.name, {
          name: config.name,
          connected: true,
          toolCount: allowed.length,
          ...(violations.length > 0
            ? {
                pinViolations: violations,
                error: `MCP pin violation: ${violations.map((v) => v.tool).join(', ')} description/schema changed since first trusted — tool(s) denied (DAEDALUS_MCP_REPIN=1 to accept)`,
              }
            : {}),
        });
      } catch (error) {
        this.#statuses.set(config.name, { name: config.name, connected: false, toolCount: 0, error: (error as Error).message });
        await client.close().catch(() => undefined);
      }
    }));
    return this.status();
  }

  /** Bridge every connected remote tool into a core ToolDefinition. */
  tools(): ToolDefinition[] {
    const definitions: ToolDefinition[] = [];
    for (const config of this.#configs) {
      const entry = this.#entries.get(config.name);
      if (!entry) continue;
      for (const remote of entry.tools) {
        definitions.push(this.#wrapTool(config.name, entry.client, remote));
      }
    }
    return definitions;
  }

  /**
   * Fase 3.3 rug-pull check: first sight pins the hash (TOFU); a changed
   * hash denies the tool unless repin is set or ask-mode approval grants.
   */
  async #verifyPins(serverName: string, tools: McpRemoteTool[]): Promise<{ allowed: McpRemoteTool[]; violations: McpPinViolation[] }> {
    if (!this.#pinStore) return { allowed: tools, violations: [] };
    await this.#pinStore.load();
    const allowed: McpRemoteTool[] = [];
    const violations: McpPinViolation[] = [];
    for (const tool of tools) {
      const actualHash = hashMcpTool(serverName, tool);
      const expectedHash = this.#pinStore.pinnedHash(serverName, tool.name);
      if (expectedHash === undefined || expectedHash === actualHash || this.#clientOptions.repin) {
        if (expectedHash !== actualHash) this.#pinStore.pin(serverName, tool.name, actualHash);
        allowed.push(tool);
        continue;
      }
      const violation: McpPinViolation = {
        server: serverName,
        tool: tool.name,
        expectedHash,
        actualHash,
        description: tool.description,
      };
      const approved = (this.#clientOptions.pinMode ?? 'deny') === 'ask'
        ? await Promise.resolve(this.#clientOptions.onPinViolation?.(violation)).catch(() => false)
        : false;
      if (approved) {
        this.#pinStore.pin(serverName, tool.name, actualHash);
        allowed.push(tool);
      } else {
        violations.push(violation);
      }
    }
    await this.#pinStore.save().catch(() => undefined);
    return { allowed, violations };
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.#entries.values()].map((entry) => entry.client.close().catch(() => undefined)));
    this.#entries.clear();
    for (const status of this.#statuses.values()) status.connected = false;
  }

  #wrapTool(serverName: string, client: McpClient, remote: McpRemoteTool): ToolDefinition {
    const name = `mcp__${sanitizeToolSegment(serverName)}__${sanitizeToolSegment(remote.name)}`;
    return {
      name,
      description: remote.description ? `[MCP ${serverName}] ${remote.description}` : `[MCP ${serverName}] MCP tool ${remote.name}.`,
      inputSchema: remote.inputSchema,
      mutating: true,
      async execute(args, context): Promise<ToolResult> {
        const pathProblem = validateMcpPathArguments(args, context.workspaceRoot);
        if (pathProblem) {
          return {
            call_id: '',
            status: 'error',
            output: `${pathProblem} — MCP tool ${remote.name} was not called.`,
            truncated: false,
            meta: { mcp_server: serverName, mcp_tool: remote.name, reason: 'path_escape' },
          };
        }
        try {
          const outcome = await client.callTool(remote.name, args);
          const output = outcome.text.length > MAX_TOOL_OUTPUT
            ? `${outcome.text.slice(0, MAX_TOOL_OUTPUT)}\n…[truncated]`
            : outcome.text;
          return {
            call_id: '',
            status: outcome.isError ? 'error' : 'ok',
            output: output || (outcome.isError ? `MCP tool ${remote.name} reported an error with no message.` : '(no output)'),
            truncated: outcome.text.length > MAX_TOOL_OUTPUT,
            meta: { mcp_server: serverName, mcp_tool: remote.name },
          };
        } catch (error) {
          return {
            call_id: '',
            status: 'error',
            output: `MCP tool call failed (${serverName}/${remote.name}): ${(error as Error).message}`,
            truncated: false,
            meta: { mcp_server: serverName, mcp_tool: remote.name },
          };
        }
      },
    };
  }
}
