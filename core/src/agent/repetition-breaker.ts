/**
 * Repetition / token-burn circuit breaker (closing package step 1).
 *
 * The incident this answers (Zed GUI via ACP, 2027-01-02): a weak model
 * repeated the same answer dozens of times on a trivial task and burned
 * ~260k tokens before the iteration budget (`max_turn_requests`) ended
 * it. The existing anti-loop guard only watches TOOL calls (warn →
 * suppress → hard-pause); identical assistant TEXT — a repeated `done:`
 * claim the completion gate keeps bouncing, or the same prose answer
 * resent after every repair directive — was invisible to it, and the
 * only backstops were max_iterations and the input-token budget.
 *
 * This breaker watches three repetition shapes, all on normalized
 * hashes so cosmetic variation does not evade it:
 *   1. Whole assistant responses: the same (or near-identical, word-set
 *      Jaccard ≥ 0.85) text-only response `threshold` times in a row,
 *      or the same response `threshold + 1` times inside a 10-response
 *      window (alternating paraphrases must not reset the streak).
 *      Responses carrying tool calls are NOT counted here — a repeated
 *      preamble before different tool calls is normal work; identical
 *      tool calls are shape 3.
 *   2. Chunks inside one response: the same long line repeated
 *      `threshold + 2` times consecutively within a single answer
 *      (the model degenerating into a paragraph loop). The bar is
 *      higher than shape 1 because one response is already paid for
 *      and legitimate answers repeat short structural lines.
 *   3. Tool calls: the same normalized call (tool + canonical args with
 *      string whitespace collapsed) `threshold + 3` times consecutively.
 *      The offset preserves the existing warn(3) → suppress(4) →
 *      hard-pause(5, user decides) ladder for exact repeats; this shape
 *      catches the normalized variants that evade that ladder's exact
 *      signature (e.g. `read_file` with `" page.txt "` vs `"page.txt"`)
 *      and any repeat run that continues past a hard-pause continue.
 *      Polling tools (`command_status`) are exempt, like in LoopGuard.
 *
 * Defaults: threshold 3 (`DAEDALUS_REPETITION_THRESHOLD`, 0 disables).
 * Three identical text-only answers in a row is not progress under any
 * reading — the second already ignored a repair directive — while two
 * can still be a legitimate resend. Normal varying output never trips:
 * any different response/call resets the streak.
 *
 * The per-task token cap lives here too: cumulative metered tokens
 * (harness context estimate for input + provider-reported or estimated
 * output) against a cap, warning once at 80% and stopping at 100%.
 * Metering input on the harness estimate — not billed prompt_tokens —
 * follows the input-token budget's documented reasoning: relay
 * endpoints bill for prompt tokens this harness never sent, so a
 * billed meter would kill legitimate tasks. Default cap 200,000
 * (`DAEDALUS_TASK_TOKEN_CAP`, 0 disables); the tighter 100k input-only
 * budget still applies underneath it.
 */

import { createHash } from 'node:crypto';
import { stableSerialize } from './loop-guard.ts';

export const DEFAULT_REPETITION_THRESHOLD = 3;
export const DEFAULT_TASK_TOKEN_CAP = 200_000;
export const TOKEN_CAP_WARNING_FRACTION = 0.8;

/** Shortest normalized response that can count toward a text streak. */
const MIN_RESPONSE_CHARS = 12;
/** Shortest normalized line that can count toward an intra-response chunk streak. */
const MIN_CHUNK_CHARS = 40;
/** Word-set Jaccard at/above which two responses count as near-identical. */
const NEAR_IDENTICAL_JACCARD = 0.85;
/** Near-identical comparison needs enough words to mean anything. */
const NEAR_IDENTICAL_MIN_WORDS = 8;

/** Tools designed to be polled with identical arguments (mirrors LoopGuard). */
const POLLING_TOOLS: ReadonlySet<string> = new Set(['command_status']);

export type RepetitionKind = 'response' | 'chunk' | 'tool_call';

export type RepetitionObservation = {
  tripped: boolean;
  kind: RepetitionKind;
  /** Consecutive repeats including this one. */
  streak: number;
  /** SHA-256 of the normalized repeated content (never the raw text). */
  hash: string;
  /** Streak length at which this shape trips. */
  threshold: number;
};

/**
 * Normalize assistant text for repeat comparison: NFKC, lowercase,
 * punctuation/symbols become spaces, whitespace collapsed. Cosmetic
 * re-rolls of the same answer (casing, trailing punctuation, blank
 * lines) compare equal; genuinely different wording does not.
 */
export function normalizeAssistantText(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function repetitionHash(normalized: string): string {
  return createHash('sha256').update(normalized).digest('hex');
}

function wordSet(normalized: string): Set<string> {
  return new Set(normalized.split(' ').filter(Boolean));
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const word of a) if (b.has(word)) intersection += 1;
  return intersection / (a.size + b.size - intersection);
}

/** Recursively collapse string whitespace so arg variants hash alike. */
function normalizeArgValue(value: unknown): unknown {
  if (typeof value === 'string') return value.replace(/\s+/g, ' ').trim();
  if (Array.isArray(value)) return value.map(normalizeArgValue);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, entry]) => [key, normalizeArgValue(entry)]),
    );
  }
  return value;
}

/** Normalized tool-call signature: tool + canonical args, whitespace-insensitive. */
export function normalizedToolCallSignature(tool: string, args: unknown): string {
  return `${tool}:${stableSerialize(normalizeArgValue(args ?? {}))}`;
}

/**
 * Per-task repetition tracker. One instance per task; the agent loop
 * feeds every text-only assistant response and every tool call.
 * `threshold <= 0` disables the breaker entirely.
 */
export class RepetitionBreaker {
  readonly #threshold: number;
  #responseHash: string | undefined;
  #responseWords: Set<string> | undefined;
  #responseStreak = 0;
  /** Recent text-response hashes (live closing verify 2027-01-02: the
   * looping model alternated `done: BANANA42` with paraphrases, so a
   * consecutive-only streak reset every other turn and 25 turns /
   * 227k billed tokens burned). A hash recurring threshold+1 times
   * inside this window trips even when interleaved. */
  #responseWindow: string[] = [];
  #toolSignature: string | undefined;
  #toolStreak = 0;

  constructor(threshold: number = DEFAULT_REPETITION_THRESHOLD) {
    this.#threshold = Number.isInteger(threshold) && threshold >= 0 ? threshold : DEFAULT_REPETITION_THRESHOLD;
  }

  get enabled(): boolean {
    return this.#threshold > 0;
  }

  get threshold(): number {
    return this.#threshold;
  }

  /** Streak at which consecutive identical tool calls trip (see header). */
  get toolCallThreshold(): number {
    return this.#threshold + 3;
  }

  /** Streak at which a repeated chunk inside one response trips. */
  get chunkThreshold(): number {
    return this.#threshold + 2;
  }

  /**
   * Observe one text-only assistant response. Returns an observation
   * when the response is long enough to count, else undefined (short
   * or empty replies neither build nor reset a streak — the
   * invalid-action budget bounds those).
   */
  observeResponse(text: string): RepetitionObservation | undefined {
    if (!this.enabled) return undefined;
    const normalized = normalizeAssistantText(text);
    if (normalized.length < MIN_RESPONSE_CHARS) return undefined;

    // Shape 2 first: a single response degenerating into the same long
    // line over and over trips on its own, first occurrence included.
    const chunk = this.#chunkStreak(text);
    if (chunk && chunk.streak >= this.chunkThreshold) {
      return { tripped: true, kind: 'chunk', streak: chunk.streak, hash: chunk.hash, threshold: this.chunkThreshold };
    }

    const hash = repetitionHash(normalized);
    const words = wordSet(normalized);
    const identical = hash === this.#responseHash;
    const nearIdentical = !identical
      && this.#responseWords !== undefined
      && words.size >= NEAR_IDENTICAL_MIN_WORDS
      && this.#responseWords.size >= NEAR_IDENTICAL_MIN_WORDS
      && jaccard(words, this.#responseWords) >= NEAR_IDENTICAL_JACCARD;
    if (identical || nearIdentical) {
      this.#responseStreak += 1;
      // The reference stays the streak's first response so slow drift
      // (one word changed per turn) cannot walk away from the breaker.
    } else {
      this.#responseHash = hash;
      this.#responseWords = words;
      this.#responseStreak = 1;
    }
    this.#responseWindow.push(hash);
    if (this.#responseWindow.length > 10) this.#responseWindow.shift();
    const windowCount = this.#responseWindow.filter((h) => h === hash).length;
    const windowTripped = windowCount >= this.#threshold + 1;
    return {
      tripped: this.#responseStreak >= this.#threshold || windowTripped,
      kind: 'response',
      streak: Math.max(this.#responseStreak, windowCount),
      // Set in both branches above (kept reference or fresh streak).
      hash: this.#responseHash ?? hash,
      threshold: this.#threshold,
    };
  }

  /** Longest run of consecutive identical long lines inside one response. */
  #chunkStreak(text: string): { streak: number; hash: string } | undefined {
    let best: { streak: number; hash: string } | undefined;
    let currentHash: string | undefined;
    let current = 0;
    for (const line of text.split(/\r?\n/)) {
      const normalized = normalizeAssistantText(line);
      if (normalized.length < MIN_CHUNK_CHARS) {
        currentHash = undefined;
        current = 0;
        continue;
      }
      const hash = repetitionHash(normalized);
      current = hash === currentHash ? current + 1 : 1;
      currentHash = hash;
      if (!best || current > best.streak) best = { streak: current, hash };
    }
    return best;
  }

  /** Observe one tool call (any response shape). Polling tools are exempt. */
  observeToolCall(tool: string, args: unknown): RepetitionObservation | undefined {
    if (!this.enabled || POLLING_TOOLS.has(tool)) return undefined;
    const signature = normalizedToolCallSignature(tool, args);
    if (signature === this.#toolSignature) {
      this.#toolStreak += 1;
    } else {
      this.#toolSignature = signature;
      this.#toolStreak = 1;
    }
    return {
      tripped: this.#toolStreak >= this.toolCallThreshold,
      kind: 'tool_call',
      streak: this.#toolStreak,
      hash: repetitionHash(signature),
      threshold: this.toolCallThreshold,
    };
  }

  /** Re-arm the tool-call streak (hard-pause continue: the user chose to go on). */
  resetToolStreak(): void {
    this.#toolSignature = undefined;
    this.#toolStreak = 0;
  }
}

export type TokenCapObservation = {
  /** Cumulative metered tokens for the task, including this response. */
  total: number;
  cap: number;
  /** True exactly once: the response that crossed the warning fraction. */
  warning: boolean;
  exceeded: boolean;
};

/**
 * Per-task token cap tracker. `cap <= 0` disables. The warning fires
 * once when cumulative spend crosses {@link TOKEN_CAP_WARNING_FRACTION}
 * of the cap, so the user sees the burn coming before the stop.
 */
export class TaskTokenCap {
  readonly #cap: number;
  #total = 0;
  #warned = false;

  constructor(cap: number = DEFAULT_TASK_TOKEN_CAP) {
    this.#cap = Number.isFinite(cap) && cap > 0 ? Math.floor(cap) : 0;
  }

  get enabled(): boolean {
    return this.#cap > 0;
  }

  get cap(): number {
    return this.#cap;
  }

  get total(): number {
    return this.#total;
  }

  observe(tokens: number): TokenCapObservation {
    if (Number.isFinite(tokens) && tokens > 0) this.#total += Math.floor(tokens);
    const warning = this.enabled && !this.#warned && this.#total >= this.#cap * TOKEN_CAP_WARNING_FRACTION;
    if (warning) this.#warned = true;
    return { total: this.#total, cap: this.#cap, warning, exceeded: this.enabled && this.#total >= this.#cap };
  }
}
