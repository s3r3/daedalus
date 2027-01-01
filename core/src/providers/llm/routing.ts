import type { ModelTier } from "../../contracts.ts";
import { isModelPoolRetryableError, modelPoolFailureReason } from "./model-pool.ts";
import type { ChatOptions, ChatResponse, LLMProvider, Message, RoutingRule, StreamChunk, TaskComplexity, ToolDefinition } from "./types.ts";

/**
 * Fase 3.1 — routing per task type/complexity + cross-provider fallback.
 *
 * Existing tailor routing already ordered models inside ONE endpoint by
 * phase (explore/edit/repair/question). This layer adds:
 *  - a deterministic complexity classifier for the goal text, stamped on
 *    every request (`ChatOptions.complexity` + `taskType`) so the pool can
 *    spend `strong` models on complex work and `fast` models on simple work;
 *  - user routing rules (DAEDALUS_ROUTING_RULES, JSON) that override the
 *    built-in tier preference per task type / complexity / phase;
 *  - a fallback chain ACROSS providers (different endpoints/keys): when the
 *    primary provider fails with a retryable error (429/quota/timeout/5xx/
 *    network), the same request continues on the next configured provider
 *    instead of ending the turn. Content-policy refusals and caller aborts
 *    never fail over — routing around a refusal would change the safety
 *    outcome, exactly as in the model pool.
 */

const COMPLEX_MARKERS = [
  "refactor", "migrate", "migration", "architecture", "arsitektur", "security", "keamanan",
  "redesign", "rewrite", "multi-file", "seluruh", "semua file", "database schema", "skema database",
  "concurrency", "race condition", "performance", "optimasi", "optimize", "audit",
];
const SIMPLE_MARKERS = [
  "apa itu", "what is", "jelaskan", "explain", "ringkas", "summarize", "terjemahkan", "translate",
  "rename", "ganti nama", "typo", "format", "lint",
];

/** Deterministic goal-complexity estimate; no model call, no invented signal. */
export function classifyTaskComplexity(goal: string, options: { attachments?: number } = {}): TaskComplexity {
  const text = goal.trim().toLowerCase();
  const attachments = options.attachments ?? 0;
  let score = 0;
  if (text.length > 600) score += 2;
  else if (text.length > 240) score += 1;
  if (attachments >= 3) score += 2;
  else if (attachments >= 1) score += 1;
  for (const marker of COMPLEX_MARKERS) if (text.includes(marker)) score += 2;
  const sentences = text.split(/[.!?\n]/).filter((part) => part.trim().length > 0).length;
  if (sentences >= 6) score += 1;
  if (score >= 3) return "complex";
  const simple = SIMPLE_MARKERS.some((marker) => text.includes(marker));
  if (score === 0 && (simple || text.length <= 60)) return "simple";
  return "standard";
}

const TIERS: readonly ModelTier[] = ["strong", "balanced", "fast"];
const COMPLEXITIES: readonly TaskComplexity[] = ["simple", "standard", "complex"];
const PHASES = ["explore", "edit", "repair", "question"] as const;

/**
 * Parse DAEDALUS_ROUTING_RULES: a JSON array of
 * `{ "taskType"?: string, "complexity"?: "simple|standard|complex",
 *    "phase"?: "explore|edit|repair|question", "tier": "strong|balanced|fast" }`.
 * Invalid input fails fast at settings load (same contract as LLM_MODEL_TIERS).
 */
export function parseRoutingRules(value: string | undefined, source = "DAEDALUS_ROUTING_RULES"): RoutingRule[] {
  if (value === undefined || value.trim() === "") return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch (error) {
    throw new Error(`Invalid ${source}: not JSON (${(error as Error).message})`);
  }
  if (!Array.isArray(parsed)) throw new Error(`Invalid ${source}: expected a JSON array of routing rules`);
  return parsed.map((entry, index) => {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      throw new Error(`Invalid ${source}[${index}]: expected an object`);
    }
    const record = entry as Record<string, unknown>;
    const tier = typeof record.tier === "string" ? record.tier.trim().toLowerCase() : "";
    if (!(TIERS as readonly string[]).includes(tier)) {
      throw new Error(`Invalid ${source}[${index}].tier: ${String(record.tier)} (expected strong|balanced|fast)`);
    }
    const rule: RoutingRule = { tier: tier as ModelTier };
    if (record.taskType !== undefined) {
      if (typeof record.taskType !== "string" || record.taskType.trim() === "") throw new Error(`Invalid ${source}[${index}].taskType: expected a non-empty string`);
      rule.taskType = record.taskType.trim().toLowerCase();
    }
    if (record.complexity !== undefined) {
      const complexity = typeof record.complexity === "string" ? record.complexity.trim().toLowerCase() : "";
      if (!(COMPLEXITIES as readonly string[]).includes(complexity)) throw new Error(`Invalid ${source}[${index}].complexity: ${String(record.complexity)}`);
      rule.complexity = complexity as TaskComplexity;
    }
    if (record.phase !== undefined) {
      const phase = typeof record.phase === "string" ? record.phase.trim().toLowerCase() : "";
      if (!(PHASES as readonly string[]).includes(phase)) throw new Error(`Invalid ${source}[${index}].phase: ${String(record.phase)}`);
      rule.phase = phase as RoutingRule["phase"];
    }
    return rule;
  });
}

/**
 * Preferred tier for one request. User rules win (first full match in config
 * order); otherwise complexity decides (complex→strong, simple→fast), and
 * with neither signal the caller keeps its phase ordering (undefined).
 */
export function preferredTierForRoute(
  route: { taskType?: string; complexity?: TaskComplexity; phase?: RoutingRule["phase"] },
  rules: readonly RoutingRule[] = [],
): ModelTier | undefined {
  for (const rule of rules) {
    if (rule.taskType !== undefined && rule.taskType !== route.taskType?.toLowerCase()) continue;
    if (rule.complexity !== undefined && rule.complexity !== route.complexity) continue;
    if (rule.phase !== undefined && rule.phase !== route.phase) continue;
    return rule.tier;
  }
  if (route.complexity === "complex") return "strong";
  if (route.complexity === "simple") return "fast";
  return undefined;
}

/** One fallback target: a saved provider id plus an optional model on it. */
export type FallbackChainEntry = { providerId: string; model?: string };

/**
 * Parse DAEDALUS_FALLBACK_CHAIN: comma-separated `providerId` or
 * `providerId:model` entries, tried in order after the primary provider.
 * Model ids may themselves contain `:` (e.g. `llama3:8b`) — only the first
 * colon separates the provider id.
 */
export function parseFallbackChain(value: string | undefined, source = "DAEDALUS_FALLBACK_CHAIN"): FallbackChainEntry[] {
  if (value === undefined || value.trim() === "") return [];
  const entries: FallbackChainEntry[] = [];
  for (const raw of value.split(",")) {
    const entry = raw.trim();
    if (!entry) continue;
    const separator = entry.indexOf(":");
    const providerId = (separator >= 0 ? entry.slice(0, separator) : entry).trim();
    const model = separator >= 0 ? entry.slice(separator + 1).trim() : "";
    if (!providerId) throw new Error(`Invalid ${source} entry: ${entry} (expected providerId or providerId:model)`);
    entries.push(model ? { providerId, model } : { providerId });
  }
  return entries;
}

export type FallbackSwitch = {
  from: string;
  to: string;
  reason: string;
  error: string;
  attempt: number;
};

export type FallbackChainEntryProvider = {
  label: string;
  provider: LLMProvider;
  /**
   * Model this entry serves, when known up front. Used for usage/cost
   * attribution (Fase 3.2): without it the chain falls back to the
   * provider's own `lastAttemptedModel`/`model` after each attempt.
   */
  model?: string;
};

export type FallbackChainOptions = {
  name?: string;
  /** Ordered providers; the first is the primary. Labels name them in events. */
  entries: FallbackChainEntryProvider[];
  onSwitch?: (event: FallbackSwitch) => void | Promise<void>;
  /** How long a provider is skipped after a retryable failure. 0 disables. */
  cooldownMs?: number;
  now?: () => number;
};

export const DEFAULT_FALLBACK_COOLDOWN_MS = 60_000;

/**
 * Cross-provider fallback: the same request walks the configured provider
 * chain on retryable failures (429/quota/timeout/5xx/network/format-empty).
 * Streaming only fails over before the first chunk (restarting after bytes
 * were yielded could duplicate output), mirroring ModelPoolProvider.
 */
export class FallbackChainProvider implements LLMProvider {
  readonly name: string;
  readonly #entries: FallbackChainEntryProvider[];
  readonly #onSwitch?: FallbackChainOptions["onSwitch"];
  readonly #cooldownMs: number;
  readonly #now: () => number;
  readonly #cooldownUntil = new Map<string, number>();
  #lastAttemptedLabels: string[] = [];
  #lastAttemptedModels: string[] = [];

  constructor(options: FallbackChainOptions) {
    if (options.entries.length === 0) throw new Error("FallbackChainProvider requires at least one provider");
    this.#entries = options.entries;
    this.#onSwitch = options.onSwitch;
    this.#cooldownMs = options.cooldownMs ?? DEFAULT_FALLBACK_COOLDOWN_MS;
    this.#now = options.now ?? Date.now;
    this.name = options.name ?? "fallback-chain";
  }

  get labels(): string[] {
    return this.#entries.map((entry) => entry.label);
  }

  /** Labels actually attempted by the most recent call, in order. */
  get lastAttemptedLabels(): string[] {
    return [...this.#lastAttemptedLabels];
  }

  get lastAttemptedLabel(): string | undefined {
    return this.#lastAttemptedLabels[this.#lastAttemptedLabels.length - 1];
  }

  /**
   * Models actually attempted by the most recent call, in order — the same
   * surface ModelPoolProvider exposes, so the agent loop can stamp
   * MODEL_REQUEST_FINISHED with the serving model and Fase 3.2 cost can
   * attribute usage. Entries whose model cannot be resolved are omitted
   * (attribution stays honestly unknown, never guessed from the label).
   */
  get lastAttemptedModels(): string[] {
    return [...this.#lastAttemptedModels];
  }

  get lastAttemptedModel(): string | undefined {
    return this.#lastAttemptedModels[this.#lastAttemptedModels.length - 1];
  }

  /** Model that served the most recent call, when resolvable. */
  get model(): string | undefined {
    return this.lastAttemptedModel;
  }

  #recordAttemptedModel(entry: FallbackChainEntryProvider): void {
    const candidate = entry.provider as { lastAttemptedModel?: unknown; model?: unknown };
    const model = entry.model
      ?? (typeof candidate.lastAttemptedModel === "string" && candidate.lastAttemptedModel ? candidate.lastAttemptedModel : undefined)
      ?? (typeof candidate.model === "string" && candidate.model ? candidate.model : undefined);
    if (model) this.#lastAttemptedModels.push(model);
  }

  async chat(messages: Message[], tools?: ToolDefinition[], options: ChatOptions = {}): Promise<ChatResponse> {
    const order = this.#attemptOrder();
    this.#lastAttemptedLabels = [];
    this.#lastAttemptedModels = [];
    let lastError: unknown;
    for (let attempt = 0; attempt < order.length; attempt++) {
      const entry = order[attempt]!;
      this.#lastAttemptedLabels.push(entry.label);
      try {
        const response = await entry.provider.chat(messages, tools, options);
        this.#recordAttemptedModel(entry);
        this.#cooldownUntil.delete(entry.label);
        return response;
      } catch (error) {
        this.#recordAttemptedModel(entry);
        lastError = error;
        if (options.signal?.aborted) throw error;
        if (!isModelPoolRetryableError(error)) throw error;
        this.#startCooldown(entry.label);
        const next = order[attempt + 1];
        if (next) await this.#emitSwitch(entry.label, next.label, error, attempt + 1);
      }
    }
    throw lastError ?? new Error("fallback chain returned no response");
  }

  async *stream(messages: Message[], tools?: ToolDefinition[], options: ChatOptions = {}): AsyncIterable<StreamChunk> {
    const order = this.#attemptOrder();
    this.#lastAttemptedLabels = [];
    this.#lastAttemptedModels = [];
    let lastError: unknown;
    for (let attempt = 0; attempt < order.length; attempt++) {
      const entry = order[attempt]!;
      this.#lastAttemptedLabels.push(entry.label);
      let yielded = false;
      try {
        for await (const chunk of entry.provider.stream(messages, tools, options)) {
          yielded = true;
          yield chunk;
        }
        this.#recordAttemptedModel(entry);
        this.#cooldownUntil.delete(entry.label);
        return;
      } catch (error) {
        this.#recordAttemptedModel(entry);
        lastError = error;
        if (yielded || options.signal?.aborted || !isModelPoolRetryableError(error)) throw error;
        this.#startCooldown(entry.label);
        const next = order[attempt + 1];
        if (next) await this.#emitSwitch(entry.label, next.label, error, attempt + 1);
      }
    }
    throw lastError ?? new Error("fallback chain returned no response");
  }

  #attemptOrder(): FallbackChainEntryProvider[] {
    if (this.#cooldownMs <= 0) return this.#entries;
    const now = this.#now();
    const available = this.#entries.filter((entry) => (this.#cooldownUntil.get(entry.label) ?? 0) <= now);
    if (available.length > 0) return available;
    // All cooling down: one earliest-expiring probe beats a fabricated error.
    const earliest = [...this.#entries].sort(
      (a, b) => (this.#cooldownUntil.get(a.label) ?? 0) - (this.#cooldownUntil.get(b.label) ?? 0),
    )[0];
    return earliest ? [earliest] : this.#entries;
  }

  #startCooldown(label: string): void {
    if (this.#cooldownMs <= 0) return;
    this.#cooldownUntil.set(label, this.#now() + this.#cooldownMs);
  }

  async #emitSwitch(from: string, to: string, error: unknown, attempt: number): Promise<void> {
    if (!this.#onSwitch) return;
    const text = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    await this.#onSwitch({
      from,
      to,
      reason: modelPoolFailureReason(error),
      error: text.replace(/authorization\s*:\s*bearer\s+\S+/gi, "authorization: Bearer «redacted»").slice(0, 300),
      attempt,
    });
  }
}
