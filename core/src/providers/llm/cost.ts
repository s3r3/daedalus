import type { Usage } from "./types.ts";

/**
 * Fase 3.2 — cost transparency.
 *
 * Daedalus ships NO built-in price table: provider prices change and a
 * guessed price presented as fact would be worse than no number. The user
 * configures prices per model (DAEDALUS_MODEL_PRICES env JSON, or
 * `modelPrices` on a saved provider config); without a configured price for
 * a model that reported usage, the estimate is explicitly
 * `{ status: "unknown" }` — rendered as "NOT AVAILABLE" — never invented.
 *
 * Prices are per 1M tokens, in the entry's currency (default "USD" only as
 * the unit label the user chose by omitting it; the amounts are always the
 * user's own numbers).
 */

export type ModelPrice = {
  /** Price per 1M input (prompt) tokens. */
  inputPer1M: number;
  /** Price per 1M output (completion) tokens. */
  outputPer1M: number;
  currency: string;
};

export type ModelPriceTable = Record<string, ModelPrice>;

export type CostEstimate =
  | {
      status: "estimated";
      amount: number;
      currency: string;
      perModel: Array<{ model: string; amount: number; inputTokens: number; outputTokens: number }>;
    }
  | {
      status: "unknown";
      /** Human reason, e.g. which models have no configured price. */
      reason: string;
      unpricedModels: string[];
    };

function parsePriceEntry(model: string, value: unknown, source: string): ModelPrice {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`Invalid ${source}["${model}"]: expected { inputPer1M, outputPer1M, currency? }`);
  }
  const record = value as Record<string, unknown>;
  const input = record.inputPer1M ?? record.input;
  const output = record.outputPer1M ?? record.output;
  if (typeof input !== "number" || !Number.isFinite(input) || input < 0
    || typeof output !== "number" || !Number.isFinite(output) || output < 0) {
    throw new Error(`Invalid ${source}["${model}"]: inputPer1M/outputPer1M must be non-negative numbers`);
  }
  const currency = typeof record.currency === "string" && record.currency.trim() ? record.currency.trim() : "USD";
  return { inputPer1M: input, outputPer1M: output, currency };
}

/**
 * Parse DAEDALUS_MODEL_PRICES: JSON object
 * `{ "model-id": { "inputPer1M": 3, "outputPer1M": 15, "currency": "USD" } }`.
 * Invalid input fails fast at settings load.
 */
export function parseModelPrices(value: string | undefined, source = "DAEDALUS_MODEL_PRICES"): ModelPriceTable {
  if (value === undefined || value.trim() === "") return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch (error) {
    throw new Error(`Invalid ${source}: not JSON (${(error as Error).message})`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Invalid ${source}: expected a JSON object keyed by model id`);
  }
  const table: ModelPriceTable = {};
  for (const [model, entry] of Object.entries(parsed as Record<string, unknown>)) {
    if (!model.trim()) continue;
    table[model.trim()] = parsePriceEntry(model, entry, source);
  }
  return table;
}

/** Lenient variant for stored provider configs: garbage entries are dropped. */
export function normalizeModelPrices(value: unknown): ModelPriceTable | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const table: ModelPriceTable = {};
  for (const [model, entry] of Object.entries(value as Record<string, unknown>)) {
    try {
      table[model.trim()] = parsePriceEntry(model, entry, "modelPrices");
    } catch {
      // drop malformed entry; the model simply stays unpriced (unknown)
    }
  }
  return Object.keys(table).length > 0 ? table : undefined;
}

export type ModelUsage = { model?: string; usage: Usage };

/**
 * Estimate cost from provider-reported usage per model. Unknown when: no
 * usage was reported, any model that reported usage has no configured
 * price, usage has no model attribution, or priced models mix currencies
 * (summing across currencies would fabricate an exchange rate).
 */
export function estimateCost(entries: readonly ModelUsage[], prices: ModelPriceTable): CostEstimate {
  const byModel = new Map<string, { input: number; output: number }>();
  let unattributed = false;
  for (const entry of entries) {
    if (!entry.model) {
      unattributed = true;
      continue;
    }
    const current = byModel.get(entry.model) ?? { input: 0, output: 0 };
    current.input += entry.usage.prompt_tokens;
    current.output += entry.usage.completion_tokens;
    byModel.set(entry.model, current);
  }
  if (byModel.size === 0) {
    return { status: "unknown", reason: "NOT AVAILABLE: the provider did not report token usage", unpricedModels: [] };
  }
  if (unattributed) {
    return { status: "unknown", reason: "NOT AVAILABLE: some usage is not attributed to a model", unpricedModels: [...byModel.keys()] };
  }
  const unpriced = [...byModel.keys()].filter((model) => !prices[model]);
  if (unpriced.length > 0) {
    return {
      status: "unknown",
      reason: `NOT AVAILABLE: no price configured for ${unpriced.join(", ")} (DAEDALUS_MODEL_PRICES)`,
      unpricedModels: unpriced,
    };
  }
  const currencies = new Set([...byModel.keys()].map((model) => prices[model]!.currency));
  if (currencies.size > 1) {
    return { status: "unknown", reason: `NOT AVAILABLE: mixed currencies (${[...currencies].join(", ")}) are not summed`, unpricedModels: [] };
  }
  const perModel = [...byModel.entries()].map(([model, tokens]) => {
    const price = prices[model]!;
    return {
      model,
      amount: (tokens.input / 1_000_000) * price.inputPer1M + (tokens.output / 1_000_000) * price.outputPer1M,
      inputTokens: tokens.input,
      outputTokens: tokens.output,
    };
  });
  return {
    status: "estimated",
    amount: perModel.reduce((sum, entry) => sum + entry.amount, 0),
    currency: [...currencies][0]!,
    perModel,
  };
}

/** One-line human rendering shared by CLI/Web/eval: never a fabricated number. */
export function formatCostEstimate(cost: CostEstimate): string {
  if (cost.status === "unknown") return `cost ${cost.reason}`;
  return `cost ~${cost.amount.toFixed(4)} ${cost.currency} (estimate from user-configured prices)`;
}
