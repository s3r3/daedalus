import {
  SchemaMemoryStore,
  formatMemoryProvenance,
  migrateMemoryFiles,
  schemaMemoryPath,
  schemaMemoryPresent,
} from '../agent/schema-memory.ts';
import type { ToolDefinition } from './registry.ts';

/**
 * Schema-memory agent tools (Fase 2.5): remember / recall / forget over
 * the per-workspace store (`<workspace>/.daedalus/schema-memory.sqlite`,
 * or the JSON BM25 twin where node:sqlite is unavailable).
 *
 * These extend — not duplicate — the existing memory surfaces: there was
 * no agent-facing memory tool before (UserMemory is server-side per-user
 * JSON; task notes are harness-maintained). The runtime registers these
 * only when schema memory is enabled (DAEDALUS_SCHEMA_MEMORY, default on),
 * so the default tool surface and its per-call schema bill stay
 * toggleable as one unit with the context injection.
 */

function openStore(workspaceRoot: string, migrate: boolean): SchemaMemoryStore {
  const store = new SchemaMemoryStore(schemaMemoryPath(workspaceRoot));
  if (migrate) {
    try {
      migrateMemoryFiles(store, workspaceRoot);
    } catch {
      // Migration is best-effort augmentation; the tool itself must work.
    }
  }
  return store;
}

function errorResult(error: unknown) {
  return { call_id: '', status: 'error' as const, output: error instanceof Error ? error.message : String(error), truncated: false, meta: {} };
}

export const rememberMemoryTool: ToolDefinition = {
  name: 'remember_memory',
  description: 'Store a durable fact/preference/decision in long-term schema memory so future tasks in this workspace can recall it. Use for things worth remembering across sessions (project conventions, user preferences, decisions and why). Never store credentials or secrets. Re-remembering the same content from the same task updates in place.',
  mutating: true,
  inputSchema: {
    type: 'object',
    required: ['content'],
    properties: {
      content: { type: 'string', description: 'The memory, self-contained (it will be read without this conversation).' },
      kind: { type: 'string', enum: ['fact', 'preference', 'decision', 'pattern', 'correction', 'note'] },
      confidence: { type: 'number', minimum: 0, maximum: 1, description: 'Default 0.8; lower for inferences, higher for user-stated facts.' },
      tags: { type: 'array', items: { type: 'string' } },
    },
    additionalProperties: false,
  },
  async execute(args, context) {
    const a = args as { content?: unknown; kind?: unknown; confidence?: unknown; tags?: unknown };
    if (typeof a.content !== 'string') return errorResult(new Error('content must be a string'));
    const store = openStore(context.workspaceRoot, false);
    try {
      const { record, created } = store.add({
        content: a.content,
        kind: typeof a.kind === 'string' ? a.kind : 'fact',
        sourceType: 'task',
        sourceRef: context.taskId ?? 'agent',
        confidence: typeof a.confidence === 'number' ? a.confidence : undefined,
        tags: Array.isArray(a.tags) ? a.tags.filter((t): t is string => typeof t === 'string') : undefined,
      });
      return {
        call_id: '', status: 'ok' as const, truncated: false,
        output: `${created ? 'Remembered' : 'Already remembered (updated in place)'} [${formatMemoryProvenance(record)}] ${record.content}`,
        meta: { id: record.id, created, backend: store.backend },
      };
    } catch (error) {
      return errorResult(error);
    } finally {
      store.close();
    }
  },
};

export const recallMemoryTool: ToolDefinition = {
  name: 'recall_memory',
  description: 'Search long-term schema memory (BM25-ranked) for facts/preferences/decisions from earlier tasks or migrated memory files. Results show provenance (source, confidence, date, id). Relevant memories are also auto-injected into context; call this for a deeper or differently-worded search.',
  mutating: false,
  inputSchema: {
    type: 'object',
    required: ['query'],
    properties: {
      query: { type: 'string' },
      kind: { type: 'string' },
      min_confidence: { type: 'number', minimum: 0, maximum: 1 },
      limit: { type: 'integer', minimum: 1, maximum: 50 },
    },
    additionalProperties: false,
  },
  async execute(args, context) {
    const a = args as { query?: unknown; kind?: unknown; min_confidence?: unknown; limit?: unknown };
    if (typeof a.query !== 'string') return errorResult(new Error('query must be a string'));
    if (!schemaMemoryPresent(context.workspaceRoot)) {
      return { call_id: '', status: 'ok' as const, output: 'No schema memory in this workspace yet (nothing remembered, no memory files to migrate).', truncated: false, meta: { count: 0 } };
    }
    const store = openStore(context.workspaceRoot, true);
    try {
      const hits = store.search(a.query, {
        kind: typeof a.kind === 'string' ? a.kind : undefined,
        minConfidence: typeof a.min_confidence === 'number' ? a.min_confidence : undefined,
        limit: typeof a.limit === 'number' ? a.limit : 10,
      });
      const output = hits.length
        ? hits.map((hit) => `- [${formatMemoryProvenance(hit.memory)} · score ${hit.score.toFixed(3)}] ${hit.memory.content}`).join('\n')
        : `No memories matched "${a.query}" (${store.count()} stored).`;
      return { call_id: '', status: 'ok' as const, output, truncated: false, meta: { count: hits.length, backend: store.backend } };
    } catch (error) {
      return errorResult(error);
    } finally {
      store.close();
    }
  },
};

export const forgetMemoryTool: ToolDefinition = {
  name: 'forget_memory',
  description: 'Delete one long-term memory by id (ids are shown in recall_memory results and injected memories). Use when a memory is wrong or stale.',
  mutating: true,
  inputSchema: {
    type: 'object',
    required: ['id'],
    properties: { id: { type: 'string' } },
    additionalProperties: false,
  },
  async execute(args, context) {
    const a = args as { id?: unknown };
    if (typeof a.id !== 'string') return errorResult(new Error('id must be a string'));
    if (!schemaMemoryPresent(context.workspaceRoot)) {
      return { call_id: '', status: 'ok' as const, output: 'No schema memory in this workspace; nothing to forget.', truncated: false, meta: { deleted: false } };
    }
    const store = openStore(context.workspaceRoot, false);
    try {
      const deleted = store.delete(a.id);
      return {
        call_id: '', status: 'ok' as const, truncated: false,
        output: deleted ? `Forgot memory ${a.id}.` : `No memory with id ${a.id}.`,
        meta: { deleted, backend: store.backend },
      };
    } catch (error) {
      return errorResult(error);
    } finally {
      store.close();
    }
  },
};

export const MEMORY_TOOLS: ToolDefinition[] = [rememberMemoryTool, recallMemoryTool, forgetMemoryTool];
