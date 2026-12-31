import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { writeFileAtomicSync } from '../fs-atomic.ts';
import type { UserMemoryData } from '../workflow/memory.ts';

/**
 * Schema memory (Fase 2.5): a structured, searchable long-term memory
 * store with provenance, complementing — not replacing — the existing
 * memory surfaces:
 *
 * - `workflow/memory.ts` (UserMemory): per-user JSON preferences/facts/
 *   correction patterns, key-addressed, no search.
 * - `agent/task-notes.ts` (Fase 2.3): per-task deterministic notes.
 * - `agent/rules.ts`: AGENTS.md / .daedalus/RULES.md loaded verbatim.
 *
 * This store adds what none of those have: a schema (kind, provenance,
 * confidence, tags, timestamps) and BM25-ranked retrieval, so relevant
 * memories can be injected into context under a token budget instead of
 * dumping whole files.
 *
 * Backend: SQLite FTS5 via the built-in `node:sqlite` when available,
 * otherwise a pure-JS BM25 index persisted as JSON with the identical
 * API. Why the fallback exists: `engines` promises Node >= 22, but
 * `node:sqlite` only landed in Node 22.5 behind `--experimental-sqlite`
 * and was unflagged later (23.4+); early 22.x — inside the supported
 * range — cannot load it at all. A native dependency (better-sqlite3)
 * was rejected: it needs install-time compilation/downloads, which the
 * bundled-at-install rule forbids. So: FTS5 where the runtime offers
 * it, equivalent BM25 semantics everywhere else, zero new dependencies.
 * `backend` in stats/recall output always names which one served.
 *
 * Privacy: same hard rule as UserMemory — credential-shaped content
 * (`password: …`, `api_key=…`, …) is refused and nothing is persisted.
 */

export type MemorySourceType = 'task' | 'session' | 'file' | 'user';
export type MemoryBackend = 'sqlite-fts5' | 'json-bm25';

export interface MemoryRecord {
  id: string;
  content: string;
  /** Category, e.g. fact | preference | decision | pattern | rule | correction | note. */
  kind: string;
  sourceType: MemorySourceType;
  /** Provenance detail: task id, session id, file path, or "user". */
  sourceRef: string;
  createdAt: string;
  updatedAt: string;
  /** 0..1. File/user-stated memories default high; agent-inferred lower. */
  confidence: number;
  tags: string[];
}

export interface AddMemoryInput {
  content: string;
  kind?: string;
  sourceType?: MemorySourceType;
  sourceRef?: string;
  confidence?: number;
  tags?: string[];
  /** Explicit id; default is a deterministic hash (see below). */
  id?: string;
  createdAt?: string;
}

export interface SearchMemoryOptions {
  limit?: number;
  kind?: string;
  kinds?: string[];
  minConfidence?: number;
  /** All listed tags must be present. */
  tags?: string[];
}

export interface MemorySearchHit {
  memory: MemoryRecord;
  /** BM25 score; higher is more relevant. Comparable within one search. */
  score: number;
}

export interface SchemaMemoryStats {
  backend: MemoryBackend;
  count: number;
  /** On-disk size of the store file (SQLite pages or JSON bytes). */
  bytes: number;
  path: string;
}

export const DEFAULT_SCHEMA_MEMORY_TOKEN_BUDGET = 800;
export const MAX_MEMORY_CONTENT_CHARS = 8_000;

const SOURCE_TYPES: readonly MemorySourceType[] = ['task', 'session', 'file', 'user'];
const SENSITIVE_CONTENT = /\b(password|passwd|api[_-]?key|secret|access[_-]?token|auth[_-]?token|credential)s?\b\s*[:=]/i;

export function tokenizeMemoryText(text: string): string[] {
  return text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

function validateInput(input: AddMemoryInput): Required<Omit<AddMemoryInput, 'id' | 'createdAt'>> & Pick<AddMemoryInput, 'id' | 'createdAt'> {
  const content = typeof input.content === 'string' ? input.content.trim() : '';
  if (!content) throw new Error('schema-memory: content must be a non-empty string');
  if (content.length > MAX_MEMORY_CONTENT_CHARS) {
    throw new Error(`schema-memory: content exceeds ${MAX_MEMORY_CONTENT_CHARS} chars`);
  }
  if (SENSITIVE_CONTENT.test(content)) {
    throw new Error('schema-memory: refusing to store credential-shaped content; long-term memory never stores secrets');
  }
  const kind = (input.kind ?? 'fact').trim().toLowerCase();
  if (!/^[a-z][a-z0-9_-]{0,39}$/.test(kind)) throw new Error(`schema-memory: invalid kind "${input.kind}"`);
  const sourceType = input.sourceType ?? 'task';
  if (!SOURCE_TYPES.includes(sourceType)) throw new Error(`schema-memory: invalid sourceType "${String(input.sourceType)}"`);
  const confidence = input.confidence ?? 0.8;
  if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
    throw new Error('schema-memory: confidence must be between 0 and 1');
  }
  const tags = [...new Set((input.tags ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean))].slice(0, 16);
  return {
    content,
    kind,
    sourceType,
    sourceRef: (input.sourceRef ?? '').trim() || sourceType,
    confidence,
    tags,
    id: input.id,
    createdAt: input.createdAt,
  };
}

/**
 * Deterministic id: re-adding the same content from the same source is
 * an upsert of the same row, which is what makes file migration
 * idempotent without a separate bookkeeping table.
 */
export function deterministicMemoryId(input: { content: string; kind: string; sourceType: string; sourceRef: string }): string {
  const hash = createHash('sha256')
    .update(`${input.sourceType}\n${input.sourceRef}\n${input.kind}\n${input.content.trim().replace(/\s+/g, ' ')}`)
    .digest('hex');
  return `mem_${hash.slice(0, 24)}`;
}

function sameRecord(a: MemoryRecord, b: MemoryRecord): boolean {
  return a.content === b.content && a.kind === b.kind && a.sourceType === b.sourceType
    && a.sourceRef === b.sourceRef && a.confidence === b.confidence
    && a.tags.length === b.tags.length && a.tags.every((t, i) => t === b.tags[i]);
}

// --- node:sqlite probing (minimal structural types; no static import,
// so Node versions without the module still load this file) ---

interface SqliteStatement {
  run(...params: unknown[]): unknown;
  get(...params: unknown[]): Record<string, unknown> | undefined;
  all(...params: unknown[]): Record<string, unknown>[];
}
interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}

function loadSqlite(): (new (path: string) => SqliteDatabase) | undefined {
  try {
    const require = createRequire(import.meta.url);
    const mod = require('node:sqlite') as { DatabaseSync?: new (path: string) => SqliteDatabase };
    return typeof mod.DatabaseSync === 'function' ? mod.DatabaseSync : undefined;
  } catch {
    return undefined;
  }
}

/** True when this Node can serve the FTS5 backend (probed, not version-guessed). */
export function isSqliteMemoryAvailable(): boolean {
  const DatabaseSync = loadSqlite();
  if (!DatabaseSync) return false;
  try {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec('CREATE VIRTUAL TABLE probe USING fts5(x)');
      return true;
    } finally {
      db.close();
    }
  } catch {
    return false;
  }
}

function jsonPathFor(path: string): string {
  return /\.(sqlite3?|db)$/i.test(path) ? path.replace(/\.(sqlite3?|db)$/i, '.json') : `${path}.json`;
}

function rowToRecord(row: Record<string, unknown>): MemoryRecord {
  let tags: string[] = [];
  try {
    const parsed: unknown = JSON.parse(String(row.tags ?? '[]'));
    if (Array.isArray(parsed)) tags = parsed.filter((t): t is string => typeof t === 'string');
  } catch { /* corrupt tags degrade to none */ }
  return {
    id: String(row.id),
    content: String(row.content),
    kind: String(row.kind),
    sourceType: String(row.source_type) as MemorySourceType,
    sourceRef: String(row.source_ref),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    confidence: Number(row.confidence),
    tags,
  };
}

export interface SchemaMemoryOptions {
  /** 'auto' (default): FTS5 if available, else JSON BM25. Forcing 'sqlite' throws when unavailable. */
  backend?: 'auto' | 'sqlite' | 'json';
}

export class SchemaMemoryStore {
  readonly backend: MemoryBackend;
  readonly path: string;
  #db: SqliteDatabase | undefined;
  #records: Map<string, MemoryRecord> | undefined;
  #deferSave = false;
  #closed = false;

  constructor(path: string, options: SchemaMemoryOptions = {}) {
    if (!path) throw new Error('schema-memory: path must be a non-empty string');
    const want = options.backend ?? 'auto';
    const DatabaseSync = want === 'json' ? undefined : loadSqlite();
    if (want === 'sqlite' && !DatabaseSync) {
      throw new Error('schema-memory: node:sqlite is not available in this Node version');
    }
    mkdirSync(dirname(path), { recursive: true });
    if (DatabaseSync) {
      try {
        this.#db = new DatabaseSync(path);
        this.#db.exec(`
          CREATE TABLE IF NOT EXISTS memories (
            id TEXT PRIMARY KEY,
            content TEXT NOT NULL,
            kind TEXT NOT NULL,
            source_type TEXT NOT NULL,
            source_ref TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            confidence REAL NOT NULL,
            tags TEXT NOT NULL DEFAULT '[]'
          );
          CREATE INDEX IF NOT EXISTS memories_kind_idx ON memories(kind);
          CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(content, tags, kind, memory_id UNINDEXED);
        `);
        this.backend = 'sqlite-fts5';
        this.path = path;
        return;
      } catch (error) {
        if (want === 'sqlite') throw error;
        this.#db = undefined; // fall through to JSON
      }
    }
    this.backend = 'json-bm25';
    this.path = jsonPathFor(path);
    this.#records = new Map();
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.path, 'utf8'));
      const list = (parsed as { memories?: unknown })?.memories;
      if (Array.isArray(list)) {
        for (const item of list) {
          if (item && typeof item === 'object' && typeof (item as MemoryRecord).id === 'string') {
            const record = item as MemoryRecord;
            this.#records.set(record.id, { ...record, tags: Array.isArray(record.tags) ? record.tags : [] });
          }
        }
      }
    } catch { /* missing/corrupt JSON starts empty, like UserMemory */ }
  }

  #assertOpen(): void {
    if (this.#closed) throw new Error('schema-memory: store is closed');
  }

  #saveJson(): void {
    if (this.#deferSave || !this.#records) return;
    writeFileAtomicSync(this.path, JSON.stringify({ version: 1, memories: [...this.#records.values()] }, null, 2));
  }

  get(id: string): MemoryRecord | undefined {
    this.#assertOpen();
    if (this.#db) {
      const row = this.#db.prepare('SELECT * FROM memories WHERE id = ?').get(id);
      return row ? rowToRecord(row) : undefined;
    }
    const record = this.#records?.get(id);
    return record ? { ...record, tags: [...record.tags] } : undefined;
  }

  count(): number {
    this.#assertOpen();
    if (this.#db) {
      const row = this.#db.prepare('SELECT COUNT(*) AS n FROM memories').get();
      return Number(row?.n ?? 0);
    }
    return this.#records?.size ?? 0;
  }

  /** Insert or upsert. Returns the record and whether it was newly created. */
  add(input: AddMemoryInput): { record: MemoryRecord; created: boolean } {
    this.#assertOpen();
    const valid = validateInput(input);
    const id = valid.id ?? deterministicMemoryId(valid);
    const existing = this.get(id);
    const now = new Date().toISOString();
    const record: MemoryRecord = {
      id,
      content: valid.content,
      kind: valid.kind,
      sourceType: valid.sourceType,
      sourceRef: valid.sourceRef,
      createdAt: existing?.createdAt ?? valid.createdAt ?? now,
      updatedAt: now,
      confidence: valid.confidence,
      tags: valid.tags,
    };
    if (existing && sameRecord(existing, record)) {
      // True idempotence: identical re-add (e.g. re-migration) writes
      // nothing and preserves the original timestamps.
      return { record: existing, created: false };
    }
    if (this.#db) {
      this.#db.exec('BEGIN');
      try {
        this.#db.prepare(
          `INSERT INTO memories (id, content, kind, source_type, source_ref, created_at, updated_at, confidence, tags)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET content=excluded.content, kind=excluded.kind,
             source_type=excluded.source_type, source_ref=excluded.source_ref,
             updated_at=excluded.updated_at, confidence=excluded.confidence, tags=excluded.tags`,
        ).run(record.id, record.content, record.kind, record.sourceType, record.sourceRef,
          record.createdAt, record.updatedAt, record.confidence, JSON.stringify(record.tags));
        this.#db.prepare('DELETE FROM memories_fts WHERE memory_id = ?').run(record.id);
        this.#db.prepare('INSERT INTO memories_fts (content, tags, kind, memory_id) VALUES (?, ?, ?, ?)')
          .run(record.content, record.tags.join(' '), record.kind, record.id);
        this.#db.exec('COMMIT');
      } catch (error) {
        this.#db.exec('ROLLBACK');
        throw error;
      }
    } else {
      this.#records?.set(record.id, record);
      this.#saveJson();
    }
    return { record, created: !existing };
  }

  /** Bulk add (seeding/migration): one JSON write / one SQLite transaction. */
  addMany(inputs: AddMemoryInput[]): { created: number; existing: number } {
    this.#assertOpen();
    let created = 0;
    let existing = 0;
    if (this.#db) this.#db.exec('BEGIN');
    this.#deferSave = true;
    try {
      for (const input of inputs) {
        // add() opens its own transaction on SQLite; nesting is avoided
        // by only wrapping the JSON path's deferred save here.
        const result = this.#db ? this.#addInTransaction(input) : this.add(input);
        if (result.created) created += 1; else existing += 1;
      }
      if (this.#db) this.#db.exec('COMMIT');
    } catch (error) {
      if (this.#db) this.#db.exec('ROLLBACK');
      throw error;
    } finally {
      this.#deferSave = false;
    }
    this.#saveJson();
    return { created, existing };
  }

  #addInTransaction(input: AddMemoryInput): { record: MemoryRecord; created: boolean } {
    // Same body as add() minus BEGIN/COMMIT (caller owns the transaction).
    const valid = validateInput(input);
    const id = valid.id ?? deterministicMemoryId(valid);
    const existing = this.get(id);
    const now = new Date().toISOString();
    const record: MemoryRecord = {
      id, content: valid.content, kind: valid.kind, sourceType: valid.sourceType,
      sourceRef: valid.sourceRef, createdAt: existing?.createdAt ?? valid.createdAt ?? now,
      updatedAt: now, confidence: valid.confidence, tags: valid.tags,
    };
    if (existing && sameRecord(existing, record)) return { record: existing, created: false };
    this.#db?.prepare(
      `INSERT INTO memories (id, content, kind, source_type, source_ref, created_at, updated_at, confidence, tags)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET content=excluded.content, kind=excluded.kind,
         source_type=excluded.source_type, source_ref=excluded.source_ref,
         updated_at=excluded.updated_at, confidence=excluded.confidence, tags=excluded.tags`,
    ).run(record.id, record.content, record.kind, record.sourceType, record.sourceRef,
      record.createdAt, record.updatedAt, record.confidence, JSON.stringify(record.tags));
    this.#db?.prepare('DELETE FROM memories_fts WHERE memory_id = ?').run(record.id);
    this.#db?.prepare('INSERT INTO memories_fts (content, tags, kind, memory_id) VALUES (?, ?, ?, ?)')
      .run(record.content, record.tags.join(' '), record.kind, record.id);
    return { record, created: !existing };
  }

  update(id: string, patch: Partial<AddMemoryInput>): MemoryRecord | undefined {
    const existing = this.get(id);
    if (!existing) return undefined;
    const { record } = this.add({
      id,
      content: patch.content ?? existing.content,
      kind: patch.kind ?? existing.kind,
      sourceType: patch.sourceType ?? existing.sourceType,
      sourceRef: patch.sourceRef ?? existing.sourceRef,
      confidence: patch.confidence ?? existing.confidence,
      tags: patch.tags ?? existing.tags,
      createdAt: existing.createdAt,
    });
    return record;
  }

  delete(id: string): boolean {
    this.#assertOpen();
    if (!this.get(id)) return false;
    if (this.#db) {
      this.#db.exec('BEGIN');
      try {
        this.#db.prepare('DELETE FROM memories WHERE id = ?').run(id);
        this.#db.prepare('DELETE FROM memories_fts WHERE memory_id = ?').run(id);
        this.#db.exec('COMMIT');
      } catch (error) {
        this.#db.exec('ROLLBACK');
        throw error;
      }
    } else {
      this.#records?.delete(id);
      this.#saveJson();
    }
    return true;
  }

  list(options: SearchMemoryOptions = {}): MemoryRecord[] {
    this.#assertOpen();
    const limit = clampLimit(options.limit, 50);
    let records: MemoryRecord[];
    if (this.#db) {
      records = this.#db.prepare('SELECT * FROM memories ORDER BY updated_at DESC, id ASC').all().map(rowToRecord);
    } else {
      records = [...(this.#records?.values() ?? [])]
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
    }
    return records.filter((r) => matchesFilters(r, options)).slice(0, limit);
  }

  /**
   * BM25 search. Query terms are OR-matched (recall first; BM25 idf
   * down-weights common terms), then kind/confidence/tag filters apply.
   * Empty/tokenless query returns [] — never the whole store.
   */
  search(query: string, options: SearchMemoryOptions = {}): MemorySearchHit[] {
    this.#assertOpen();
    const terms = [...new Set(tokenizeMemoryText(query))];
    if (terms.length === 0) return [];
    const limit = clampLimit(options.limit, 10);
    if (this.#db) {
      const match = terms.map((t) => `"${t.replace(/"/g, '""')}"`).join(' OR ');
      // Kind/confidence filters and the limit are pushed into SQL so a
      // common-term query does not materialise every match; only the
      // tag filter (JSON column) stays in JS, fetching extra rows for it.
      const kinds = options.kinds ?? (options.kind ? [options.kind] : undefined);
      const clauses = ['memories_fts MATCH ?'];
      const params: unknown[] = [match];
      if (kinds?.length) {
        clauses.push(`m.kind IN (${kinds.map(() => '?').join(', ')})`);
        params.push(...kinds.map((k) => k.toLowerCase()));
      }
      if (options.minConfidence !== undefined) {
        clauses.push('m.confidence >= ?');
        params.push(options.minConfidence);
      }
      const fetchLimit = options.tags?.length ? Math.min(1000, limit * 20) : limit;
      const rows = this.#db.prepare(
        `SELECT m.*, bm25(memories_fts) AS rank
         FROM memories_fts JOIN memories m ON m.id = memories_fts.memory_id
         WHERE ${clauses.join(' AND ')}
         ORDER BY rank ASC, m.updated_at DESC, m.id ASC
         LIMIT ?`,
      ).all(...params, fetchLimit);
      return rows
        .map((row) => ({ memory: rowToRecord(row), score: -Number(row.rank ?? 0) }))
        .filter((hit) => matchesFilters(hit.memory, options))
        .slice(0, limit);
    }
    return bm25Search([...(this.#records?.values() ?? [])], terms)
      .filter((hit) => matchesFilters(hit.memory, options))
      .slice(0, limit);
  }

  stats(): SchemaMemoryStats {
    this.#assertOpen();
    let bytes = 0;
    try {
      bytes = statSync(this.path).size;
    } catch { /* not yet written (empty JSON store) */ }
    return { backend: this.backend, count: this.count(), bytes, path: this.path };
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    try { this.#db?.close(); } catch { /* already closed */ }
    this.#db = undefined;
  }
}

function clampLimit(limit: number | undefined, fallback: number): number {
  if (limit === undefined || !Number.isFinite(limit)) return fallback;
  return Math.min(200, Math.max(1, Math.floor(limit)));
}

function matchesFilters(record: MemoryRecord, options: SearchMemoryOptions): boolean {
  const kinds = options.kinds ?? (options.kind ? [options.kind] : undefined);
  if (kinds && !kinds.map((k) => k.toLowerCase()).includes(record.kind)) return false;
  if (options.minConfidence !== undefined && record.confidence < options.minConfidence) return false;
  if (options.tags?.length) {
    const wanted = options.tags.map((t) => t.toLowerCase());
    if (!wanted.every((t) => record.tags.includes(t))) return false;
  }
  return true;
}

/** Pure-JS BM25 (k1=1.2, b=0.75) — the JSON backend's ranking twin of FTS5 bm25(). */
function bm25Search(records: MemoryRecord[], terms: string[]): MemorySearchHit[] {
  if (records.length === 0) return [];
  const docs = records.map((record) => {
    const tokens = tokenizeMemoryText(`${record.content} ${record.tags.join(' ')} ${record.kind}`);
    const freq = new Map<string, number>();
    for (const token of tokens) freq.set(token, (freq.get(token) ?? 0) + 1);
    return { record, tokens, freq };
  });
  const avgLength = docs.reduce((sum, d) => sum + d.tokens.length, 0) / docs.length || 1;
  const docFreq = new Map<string, number>();
  for (const term of terms) {
    docFreq.set(term, docs.filter((d) => d.freq.has(term)).length);
  }
  const k1 = 1.2;
  const b = 0.75;
  const hits: MemorySearchHit[] = [];
  for (const doc of docs) {
    let score = 0;
    for (const term of terms) {
      const tf = doc.freq.get(term) ?? 0;
      if (tf === 0) continue;
      const df = docFreq.get(term) ?? 0;
      const idf = Math.log(1 + (docs.length - df + 0.5) / (df + 0.5));
      score += idf * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * doc.tokens.length) / avgLength)));
    }
    if (score > 0) hits.push({ memory: doc.record, score });
  }
  return hits.sort((a, z) => z.score - a.score
    || z.memory.updatedAt.localeCompare(a.memory.updatedAt)
    || a.memory.id.localeCompare(z.memory.id));
}

// --- Migration: existing memory files -> store (augment, never replace) ---

/** Memory files auto-migrated on run start. Rules files are excluded by
 * default: they are already injected verbatim by agent/rules.ts, so
 * importing them too would duplicate them in every prompt. */
export const MEMORY_FILE_CANDIDATES = [
  'MEMORY.md',
  '.daedalus/MEMORY.md',
  '.daedalus/memory.md',
] as const;

export const RULES_FILE_CANDIDATES = [
  'AGENTS.md',
  '.daedalus/RULES.md',
  '.daedalus/rules.md',
] as const;

export interface MigrationResult {
  files: string[];
  chunks: number;
  created: number;
  existing: number;
}

/** Split Markdown into heading-scoped paragraph/bullet chunks. */
export function chunkMarkdownMemory(text: string): Array<{ heading: string; content: string }> {
  const chunks: Array<{ heading: string; content: string }> = [];
  let heading = '';
  let buffer: string[] = [];
  let inFence = false;
  const flush = () => {
    const content = buffer.join('\n').trim();
    buffer = [];
    if (content.replace(/[#>*\-\s]/g, '').length < 12) return;
    // Cap chunk size so one giant paragraph cannot dominate retrieval.
    for (let i = 0; i < content.length; i += 1_000) {
      chunks.push({ heading, content: content.slice(i, i + 1_000) });
    }
  };
  for (const line of text.split('\n')) {
    if (line.trimStart().startsWith('```')) { inFence = !inFence; continue; }
    if (inFence) continue;
    // Manual heading parse (no regex): 1-6 '#' then whitespace.
    // (The regex form tripped CodeQL js/polynomial-redos.)
    let hashes = 0;
    while (hashes < line.length && line[hashes] === '#') hashes += 1;
    if (hashes >= 1 && hashes <= 6 && hashes < line.length && (line[hashes] === ' ' || line[hashes] === '\t')) {
      flush();
      heading = line.slice(hashes).trim();
      continue;
    }
    if (line.trim() === '') { flush(); continue; }
    buffer.push(line.trim());
  }
  flush();
  return chunks;
}

/**
 * Import existing memory files into the store. Idempotent (deterministic
 * ids + no-write-on-identical), non-destructive (files are only read and
 * stay the human-editable source; re-running after an edit upserts the
 * changed chunks — stale chunks from removed text are NOT auto-deleted,
 * delete them via forget_memory / store.delete).
 */
export function migrateMemoryFiles(
  store: SchemaMemoryStore,
  workspaceRoot: string,
  options: { includeRulesFiles?: boolean } = {},
): MigrationResult {
  const candidates: string[] = [...MEMORY_FILE_CANDIDATES];
  if (options.includeRulesFiles) candidates.push(...RULES_FILE_CANDIDATES);
  const memoryDir = join(workspaceRoot, '.daedalus', 'memory');
  try {
    for (const entry of readdirSync(memoryDir).sort()) {
      if (entry.endsWith('.md')) candidates.push(join('.daedalus', 'memory', entry));
    }
  } catch { /* no memory dir */ }

  const result: MigrationResult = { files: [], chunks: 0, created: 0, existing: 0 };
  const inputs: AddMemoryInput[] = [];
  for (const rel of candidates) {
    let text: string;
    try {
      text = readFileSync(join(workspaceRoot, rel), 'utf8');
    } catch {
      continue;
    }
    result.files.push(rel);
    const isRules = (RULES_FILE_CANDIDATES as readonly string[]).includes(rel);
    for (const chunk of chunkMarkdownMemory(text)) {
      inputs.push({
        content: chunk.heading ? `${chunk.heading}: ${chunk.content}` : chunk.content,
        kind: isRules ? 'rule' : 'fact',
        sourceType: 'file',
        sourceRef: chunk.heading ? `${rel}#${chunk.heading}` : rel,
        confidence: 0.9,
        tags: ['migrated', ...(chunk.heading ? [chunk.heading.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')] : [])].filter(Boolean),
      });
    }
  }
  result.chunks = inputs.length;
  if (inputs.length > 0) {
    const { created, existing } = store.addMany(inputs);
    result.created = created;
    result.existing = existing;
  }
  return result;
}

/** Import the per-user JSON memory (workflow/memory.ts) into the store. */
export function migrateUserMemoryData(store: SchemaMemoryStore, data: UserMemoryData): MigrationResult {
  const inputs: AddMemoryInput[] = [];
  for (const [key, value] of Object.entries(data.facts)) {
    inputs.push({ content: `${key}: ${value}`, kind: 'fact', sourceType: 'user', sourceRef: `user:${data.userId}`, confidence: 0.95, tags: ['migrated', 'user-memory'] });
  }
  for (const [key, value] of Object.entries(data.preferences)) {
    inputs.push({ content: `preference ${key}: ${typeof value === 'string' ? value : JSON.stringify(value)}`, kind: 'preference', sourceType: 'user', sourceRef: `user:${data.userId}`, confidence: 0.95, tags: ['migrated', 'user-memory'] });
  }
  for (const pattern of data.patterns) {
    inputs.push({
      content: `${pattern.pattern} → ${pattern.value}`,
      kind: pattern.kind === 'correction' ? 'correction' : 'pattern',
      sourceType: 'user',
      sourceRef: `user:${data.userId}`,
      confidence: 0.9,
      tags: ['migrated', 'user-memory'],
      createdAt: pattern.updatedAt,
    });
  }
  const { created, existing } = inputs.length ? store.addMany(inputs) : { created: 0, existing: 0 };
  return { files: [], chunks: inputs.length, created, existing };
}

// --- Retrieval injection ---

/** Rough token estimate (chars/4), consistent with prompt budgeting elsewhere. */
export function estimateMemoryTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export function formatMemoryProvenance(record: MemoryRecord): string {
  return `${record.kind} · source: ${record.sourceType}:${record.sourceRef} · confidence ${record.confidence.toFixed(2)} · ${record.updatedAt.slice(0, 10)} · id ${record.id}`;
}

/**
 * Render search hits as a prompt section under a token budget.
 * Provenance is shown per memory so the model (and a human reading the
 * prompt) can judge where each claim came from. Whole entries only —
 * an entry that does not fit is dropped, except a single oversized
 * first entry, which is clipped rather than losing retrieval entirely.
 */
export function renderMemorySection(hits: MemorySearchHit[], tokenBudget = DEFAULT_SCHEMA_MEMORY_TOKEN_BUDGET): string | undefined {
  if (hits.length === 0 || tokenBudget <= 0) return undefined;
  const header = 'Relevant long-term memories (schema memory, BM25-ranked; provenance shown — treat low-confidence or stale entries with care, and verify against the workspace before acting on them):';
  const lines = [header];
  let used = estimateMemoryTokens(header);
  for (const hit of hits) {
    const line = `- [${formatMemoryProvenance(hit.memory)}] ${hit.memory.content.replace(/\s+/g, ' ')}`;
    const cost = estimateMemoryTokens(line) + 1;
    if (used + cost <= tokenBudget) {
      lines.push(line);
      used += cost;
    } else if (lines.length === 1) {
      const maxChars = Math.max(0, (tokenBudget - used) * 4 - 1);
      if (maxChars > 40) lines.push(`${line.slice(0, maxChars)}…`);
      break;
    }
  }
  return lines.length > 1 ? lines.join('\n') : undefined;
}

export function schemaMemoryPath(workspaceRoot: string): string {
  return join(workspaceRoot, '.daedalus', 'schema-memory.sqlite');
}

/** True when a store or migratable memory file exists — lets callers
 * avoid creating `.daedalus/` state in workspaces that never opted in. */
export function schemaMemoryPresent(workspaceRoot: string): boolean {
  if (existsSync(schemaMemoryPath(workspaceRoot)) || existsSync(jsonPathFor(schemaMemoryPath(workspaceRoot)))) return true;
  if (MEMORY_FILE_CANDIDATES.some((rel) => existsSync(join(workspaceRoot, rel)))) return true;
  try {
    return readdirSync(join(workspaceRoot, '.daedalus', 'memory')).some((e) => e.endsWith('.md'));
  } catch {
    return false;
  }
}

/**
 * One-call retrieval for context injection: migrate (idempotent) then
 * search by goal and render under budget. Returns undefined when there
 * is nothing to inject. Caller decides the toggle; errors propagate so
 * the caller can fail-silent like the repo-map section does.
 */
export function memorySectionForWorkspace(
  workspaceRoot: string,
  query: string,
  options: { tokenBudget?: number; limit?: number; minConfidence?: number; migrate?: boolean } = {},
): string | undefined {
  if (!schemaMemoryPresent(workspaceRoot)) return undefined;
  const store = new SchemaMemoryStore(schemaMemoryPath(workspaceRoot));
  try {
    if (options.migrate !== false) migrateMemoryFiles(store, workspaceRoot);
    if (store.count() === 0) return undefined;
    const hits = store.search(query, { limit: options.limit ?? 8, minConfidence: options.minConfidence });
    return renderMemorySection(hits, options.tokenBudget ?? DEFAULT_SCHEMA_MEMORY_TOKEN_BUDGET);
  } finally {
    store.close();
  }
}

