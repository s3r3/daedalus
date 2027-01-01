import type { Event } from "@s3r3/core";

/**
 * Live-render helpers shared by the CLI's two human surfaces (the
 * fullscreen chat and one-shot `run`). The Web grew these first —
 * streamed model text and a per-task token line — while the CLI
 * stayed on per-turn blocks; this module is the CLI's half of that
 * parity, kept pure so both surfaces render identical numbers.
 */

/**
 * The one spinner glyph cycle — the same design token the Web reads
 * from its motion-tokens (braille, ~50ms cadence, glyph painted with
 * the working gradient primary → accent). CLI surfaces must use
 * these frames, never a private cycle.
 */
export const SPINNER_FRAMES = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";

/** Spinner frame for an animation tick (wraps; safe for any tick). */
export function spinnerGlyph(tick: number): string {
  return SPINNER_FRAMES[((tick % SPINNER_FRAMES.length) + SPINNER_FRAMES.length) % SPINNER_FRAMES.length] ?? "";
}


const SCRAMBLE_GLYPHS = "ABCDEFGHJKMNPQRSTUVWXYZ23456789#$%&*+=<>";

/**
 * Decode/scramble effect for the working label: characters resolve
 * left-to-right over the first frames while unresolved positions
 * cycle random letters and digits, then the label holds steady.
 * Punctuation and spaces are never scrambled. Pure and injectable —
 * pass a seeded rng in tests; the shell passes Math.random.
 */
export function scrambleText(target: string, frame: number, rng: () => number = Math.random): string {
  let out = "";
  for (let i = 0; i < target.length; i++) {
    const char = target[i] ?? "";
    if (!/[A-Za-z0-9]/.test(char) || frame > i + 1) {
      out += char;
    } else {
      out += SCRAMBLE_GLYPHS[Math.floor(rng() * SCRAMBLE_GLYPHS.length)] ?? char;
    }
  }
  return out;
}

/** Thousands-separated integer, matching the Web's token lines. */
export function formatCount(value: number): string {
  return Math.round(value).toLocaleString("en-US");
}

/**
 * "tokens 91,065 in · 2,263 out · 93,328 total · 6 requests" — the
 * Web transcript's footer format. Undefined when nothing was
 * reported (never invent numbers).
 */
export function tokenSummary(
  metrics: {
    tokens_input?: number;
    tokens_output?: number;
    tokens_total?: number;
    model_requests?: number;
  },
  cost?: { status: "estimated"; amount: number; currency: string } | { status: "unknown"; reason: string },
): string | undefined {
  const total = metrics.tokens_total ?? 0;
  if (!total) return undefined;
  const requests = metrics.model_requests ?? 0;
  const base = `tokens ${formatCount(metrics.tokens_input ?? 0)} in · ${formatCount(metrics.tokens_output ?? 0)} out · ${formatCount(total)} total${requests ? ` · ${requests} request${requests === 1 ? "" : "s"}` : ""}`;
  // Fase 3.2: cost only from user-configured prices; unknown stays BELUM ADA.
  if (!cost) return base;
  return cost.status === "estimated"
    ? `${base} · cost ~${cost.amount.toFixed(4)} ${cost.currency}`
    : `${base} · cost ${cost.reason}`;
}

/**
 * MODEL_TEXT_DELTA payloads carry the turn's CUMULATIVE text. A
 * terminal that prints raw increments needs the suffix since the
 * previous delta of the same turn; this tracker computes it and
 * stays safe when a provider's cumulative text is not a prefix
 * extension of the last one (then the whole text is re-emitted and
 * the caller decides how to present it).
 */
export class DeltaSuffixTracker {
  #turnId: string | undefined;
  #printed = "";

  /** Returns the new text to print for this delta ("" when none). */
  push(event: Event): string {
    if (event.type !== "MODEL_TEXT_DELTA") return "";
    const payload = event.payload as { text?: unknown };
    const text = typeof payload.text === "string" ? payload.text : "";
    const turnId = event.turn_id ?? event.task_id;
    if (turnId !== this.#turnId) {
      this.#turnId = turnId;
      this.#printed = "";
    }
    const suffix = text.startsWith(this.#printed) ? text.slice(this.#printed.length) : text;
    this.#printed = text;
    return suffix;
  }

  /** The current turn's full text (for surfaces that re-render). */
  get currentText(): string {
    return this.#printed;
  }

  reset(): void {
    this.#turnId = undefined;
    this.#printed = "";
  }
}
