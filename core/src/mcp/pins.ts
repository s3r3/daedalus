import { createHash } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { writeFileAtomicSync } from '../fs-atomic.ts';
import type { McpRemoteTool } from './client.ts';

/**
 * Fase 3.3 — MCP tool-description pinning (rug-pull detection).
 *
 * An MCP server can change a tool's description/schema after the user
 * trusted it ("rug pull"): the new text is what the model reads, so a
 * benign-looking tool can quietly become an instruction to exfiltrate.
 * Daedalus pins a SHA-256 hash of (server, tool name, description,
 * inputSchema) on first sight (TOFU) in `<workspace>/.daedalus/mcp-pins.json`.
 * On later connects a changed hash is a pin violation: the tool is denied
 * by default, or the user is asked (mode `ask`); it is never silently
 * accepted. `DAEDALUS_MCP_REPIN=1` is the explicit user action that accepts
 * new descriptions and rewrites the pins. Mode `off` disables pinning
 * entirely (documented escape hatch, never the default).
 */

export const MCP_PINS_RELATIVE_PATH = '.daedalus/mcp-pins.json';

export type McpPinMode = 'deny' | 'ask' | 'off';

export type McpPinViolation = {
  server: string;
  tool: string;
  /** Hash recorded when the tool was first trusted. */
  expectedHash: string;
  /** Hash of the description/schema the server presents now. */
  actualHash: string;
  description: string;
};

export type McpPinsFile = {
  version: 1;
  pins: Record<string, Record<string, string>>;
};

/** Stable JSON: object keys sorted recursively so key order never false-positives. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(',')}}`;
}

export function hashMcpTool(serverName: string, tool: McpRemoteTool): string {
  return createHash('sha256')
    .update(canonicalJson({ server: serverName, name: tool.name, description: tool.description, inputSchema: tool.inputSchema }))
    .digest('hex');
}

export function parseMcpPinMode(value: string | undefined, source = 'DAEDALUS_MCP_PIN_MODE'): McpPinMode {
  if (value === undefined || value.trim() === '') return 'deny';
  const normalized = value.trim().toLowerCase();
  if (normalized === 'deny' || normalized === 'ask' || normalized === 'off') return normalized;
  throw new Error(`Invalid ${source}: ${value} (expected deny, ask, or off)`);
}

export class McpPinStore {
  readonly #path: string;
  #pins: Record<string, Record<string, string>> = {};
  #loaded = false;
  #dirty = false;

  constructor(workspaceRoot: string) {
    this.#path = join(workspaceRoot, MCP_PINS_RELATIVE_PATH);
  }

  get path(): string {
    return this.#path;
  }

  async load(): Promise<void> {
    if (this.#loaded) return;
    this.#loaded = true;
    try {
      const parsed = JSON.parse(await readFile(this.#path, 'utf8')) as Partial<McpPinsFile>;
      if (parsed && typeof parsed === 'object' && parsed.pins && typeof parsed.pins === 'object') {
        for (const [server, tools] of Object.entries(parsed.pins)) {
          if (!tools || typeof tools !== 'object') continue;
          const clean: Record<string, string> = {};
          for (const [tool, hash] of Object.entries(tools as Record<string, unknown>)) {
            if (typeof hash === 'string' && /^[0-9a-f]{64}$/.test(hash)) clean[tool] = hash;
          }
          if (Object.keys(clean).length > 0) this.#pins[server] = clean;
        }
      }
    } catch {
      // Missing/corrupt pin file = no pins yet (first sight pins anew).
      this.#pins = {};
    }
  }

  pinnedHash(server: string, tool: string): string | undefined {
    return this.#pins[server]?.[tool];
  }

  pin(server: string, tool: string, hash: string): void {
    this.#pins[server] = { ...(this.#pins[server] ?? {}), [tool]: hash };
    this.#dirty = true;
  }

  async save(): Promise<void> {
    if (!this.#dirty) return;
    this.#dirty = false;
    await mkdir(dirname(this.#path), { recursive: true });
    const file: McpPinsFile = { version: 1, pins: this.#pins };
    writeFileAtomicSync(this.#path, `${JSON.stringify(file, null, 2)}\n`);
  }
}
