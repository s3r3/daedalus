import { createHash } from 'node:crypto';
import { appendFileSync, closeSync, mkdirSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Hash-chained append-only audit log (Fase 4.3).
 *
 * One JSONL file at `<daedalusHome>/audit.jsonl`. Every entry carries
 * `prev` (the previous entry's hash, or the genesis constant) and
 * `hash = SHA-256(prev + canonical(entry without hash))`. Verification
 * recomputes the whole chain: modifying, reordering, inserting, or
 * deleting any entry except a tail truncation breaks the chain at that
 * point. Tail truncation is NOT detectable from the file alone (that
 * needs an external anchor) — stated honestly, not hidden.
 *
 * Appends are synchronous single writes; a crash can lose the last
 * entry but cannot silently rewrite history.
 */

export const AUDIT_GENESIS = 'daedalus-audit-genesis-v1';

export type AuditEntry = {
  seq: number;
  ts: string;
  type: string;
  actor?: string;
  task_id?: string;
  detail?: Record<string, unknown>;
  prev: string;
  hash: string;
};

export type AuditVerifyResult =
  | { ok: true; entries: number; head: string }
  | { ok: false; entries: number; brokenAtSeq: number; reason: string };

/** Deterministic JSON: object keys sorted recursively. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

function entryHash(entry: Omit<AuditEntry, 'hash'>): string {
  return createHash('sha256').update(entry.prev).update('\n').update(canonicalJson(entry)).digest('hex');
}

export class AuditLog {
  readonly file: string;

  constructor(daedalusHome: string) {
    this.file = join(daedalusHome, 'audit.jsonl');
  }

  #readAll(): AuditEntry[] {
    let raw: string;
    try {
      raw = readFileSync(this.file, 'utf8');
    } catch {
      return [];
    }
    const entries: AuditEntry[] = [];
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      entries.push(JSON.parse(line) as AuditEntry);
    }
    return entries;
  }

  #lastEntry(): AuditEntry | undefined {
    let size: number;
    try { size = statSync(this.file).size; } catch { return undefined; }
    if (size === 0) return undefined;
    const window = Math.min(size, 64 * 1024);
    const buffer = Buffer.alloc(window);
    const fd = openSync(this.file, 'r');
    try { readSync(fd, buffer, 0, window, size - window); } finally { closeSync(fd); }
    const lines = buffer.toString('utf8').split('\n').filter((line) => line.trim());
    const lastLine = lines[lines.length - 1];
    if (!lastLine) return undefined;
    try { return JSON.parse(lastLine) as AuditEntry; } catch { return this.#readAll().at(-1); }
  }

  append(input: { type: string; actor?: string; task_id?: string; detail?: Record<string, unknown> }): AuditEntry {
    const last = this.#lastEntry();
    const base: Omit<AuditEntry, 'hash'> = {
      seq: (last?.seq ?? 0) + 1,
      ts: new Date().toISOString(),
      type: input.type,
      ...(input.actor ? { actor: input.actor } : {}),
      ...(input.task_id ? { task_id: input.task_id } : {}),
      ...(input.detail ? { detail: input.detail } : {}),
      prev: last?.hash ?? AUDIT_GENESIS,
    };
    const entry: AuditEntry = { ...base, hash: entryHash(base) };
    mkdirSync(join(this.file, '..'), { recursive: true });
    appendFileSync(this.file, `${JSON.stringify(entry)}\n`, 'utf8');
    return entry;
  }

  entries(): AuditEntry[] {
    return this.#readAll();
  }

  verify(): AuditVerifyResult {
    let entries: AuditEntry[];
    try {
      entries = this.#readAll();
    } catch (error) {
      return { ok: false, entries: 0, brokenAtSeq: 0, reason: `unparseable audit log: ${String(error)}` };
    }
    let prev = AUDIT_GENESIS;
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]!;
      if (entry.seq !== i + 1) {
        return { ok: false, entries: entries.length, brokenAtSeq: entry.seq, reason: `seq gap/reorder at position ${i + 1} (found seq ${entry.seq})` };
      }
      if (entry.prev !== prev) {
        return { ok: false, entries: entries.length, brokenAtSeq: entry.seq, reason: `prev hash mismatch at seq ${entry.seq} (entry inserted, deleted, or reordered)` };
      }
      const { hash, ...rest } = entry;
      if (entryHash(rest) !== hash) {
        return { ok: false, entries: entries.length, brokenAtSeq: entry.seq, reason: `hash mismatch at seq ${entry.seq} (entry content was modified)` };
      }
      prev = hash;
    }
    return { ok: true, entries: entries.length, head: prev };
  }
}
