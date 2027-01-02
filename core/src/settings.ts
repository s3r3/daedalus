import { mkdirSync, readFileSync } from "node:fs";
import { writeFileAtomicSync } from "./fs-atomic.ts";
import { dirname, join, resolve } from "node:path";
import type { DomainModelSettings, EditFormat, ModelTier, PromptFamilySetting, TaskDomain, ThinkingLevel } from "./contracts.ts";
import type { RoleModelConfig } from "./workflow/model-roles.ts";
import { normalizeModelList, normalizeModelTiers, parseModelStrategy, parseModelTiers, type ModelStrategy } from "./providers/llm/model-pool.ts";
import { parsePromptFamilySetting } from "./agent/prompt-dialects.ts";
import { parsePromptCacheMechanism, type PromptCacheMechanism } from "./providers/llm/prompt-cache.ts";
import { parseToolProtocol, type ToolProtocol } from "./providers/llm/text-protocol.ts";
import { parseFallbackChain, parseRoutingRules, type FallbackChainEntry } from "./providers/llm/routing.ts";
import { parseModelPrices, type ModelPriceTable } from "./providers/llm/cost.ts";
import { parseMcpPinMode, type McpPinMode } from "./mcp/pins.ts";
import type { RoutingRule } from "./providers/llm/types.ts";
import { TOOL_OUTPUT_MAX_CHARS, TOOL_OUTPUT_MAX_LINES, type ToolOutputLimits } from "./agent/tool-output.ts";

export type { ToolProtocol };

export type Settings = {
  llm: { baseUrl: string; apiKey: string; model: string; models: string[]; modelStrategy: ModelStrategy; timeoutMs: number | null; helperModel: string; toolProtocol: ToolProtocol; modelTiers: Record<string, ModelTier>; promptFamily: PromptFamilySetting; editFormat: EditFormat; promptCache: PromptCacheMechanism; /** Default sampling temperature for every model call (LLM_TEMPERATURE, 0..2). */ temperature: number; /** UI toggle for the prompt-caching engine (DAEDALUS_PROMPT_CACHING); the wire marker is emitted only when the engine's promptCache mechanism is positively detected. */ promptCaching: boolean; /** Cross-provider fallback chain (DAEDALUS_FALLBACK_CHAIN); empty = primary only. */ fallbackChain?: FallbackChainEntry[]; /** User routing rules (DAEDALUS_ROUTING_RULES). */ routingRules?: RoutingRule[]; /** User price table (DAEDALUS_MODEL_PRICES); empty = cost BELUM ADA. */ modelPrices?: ModelPriceTable };
  server: { host: string; port: number };
  /**
   * Session thinking controls. `thinkingLevel` is the current setting
   * (DAEDALUS_THINKING_LEVEL); `thinking` is the deprecated boolean
   * alias — kept so old configs and fixtures keep loading exactly as
   * before (thinking=false ≡ level 'off').
   */
  session: { thinking: boolean; thinkingLevel: ThinkingLevel };
  /** Per-domain model overrides; every field unset = follow the global setting (DAEDALUS_DOMAIN_<DOMAIN>_MODEL|_TEMPERATURE|_MAX_ITERATIONS). */
  domains: Record<TaskDomain, DomainModelSettings>;
  /**
   * Tailor suite: harness features that make weaker routed models perform
   * above their weight. Routing/escalation default on (they are no-ops
   * without a tiered multi-model pool); the review gate defaults off.
   */
  tailor: { modelRouting: boolean; qualityEscalation: boolean; reviewGate: boolean; earlyEscalation: boolean };
  /** Run the post-edit syntax/LSP guard on files the agent writes (DAEDALUS_EDIT_GUARD). */
  editGuard: boolean;
  /** Run project hooks from .daedalus/hooks.json around tool calls (DAEDALUS_HOOKS). */
  hooks?: boolean;
  /** MCP description pinning (Fase 3.3): deny (default) | ask | off; repin accepts changed descriptions. */
  mcpPinMode?: McpPinMode;
  mcpRepin?: boolean;
  /**
   * Context-window budgeting: token limit estimate + tool-result
   * clearing (DAEDALUS_CONTEXT_LIMIT / DAEDALUS_CONDENSE /
   * DAEDALUS_CONDENSE_THRESHOLD, the fraction of the budget past which
   * old large tool results become placeholders) + structured task
   * notes (DAEDALUS_TASK_NOTES). The two Fase 2.3 fields are optional
   * in the type so older settings literals keep loading; loadSettings
   * always sets them.
   */
  context: { limitTokens: number; condense: boolean; condenseThreshold?: number; taskNotes?: boolean; inputTokenBudget: number; /** Repetition circuit breaker: consecutive identical/near-identical text-only responses that stop the task as stalled (DAEDALUS_REPETITION_THRESHOLD, default 3; 0 disables). Optional in the type so older settings literals keep loading; loadSettings always sets it. */ repetitionThreshold?: number; /** Per-task token cap, metered on harness input estimate + output (DAEDALUS_TASK_TOKEN_CAP, default 200000; 0 disables; warning at 80%). Optional in the type like repetitionThreshold. */ taskTokenCap?: number; /** Repo map + Plan localization (DAEDALUS_REPO_MAP / DAEDALUS_REPO_MAP_TOKENS, Fase 2.4). Optional in the type so older settings literals keep loading; loadSettings always sets them. */ repoMap?: boolean; repoMapTokenBudget?: number; /** Schema memory retrieval injection + memory tools (DAEDALUS_SCHEMA_MEMORY / DAEDALUS_SCHEMA_MEMORY_TOKENS, Fase 2.5). Optional in the type like repoMap. */ schemaMemory?: boolean; schemaMemoryTokenBudget?: number };
  /**
   * Hard tool-output caps + spill files: over-cap results enter the model
   * context head+tail with the full text saved under the task store
   * (DAEDALUS_TOOL_OUTPUT_MAX_CHARS / DAEDALUS_TOOL_OUTPUT_MAX_LINES /
   * DAEDALUS_TOOL_SPILL=off disables the spill file; caps still apply).
   */
  toolOutput: ToolOutputLimits;
  /**
   * RTK-style semantic compression of `run_command` output before it
   * enters the model context (agent/output-compression.ts): per-family
   * filters keep failures + the exit signal verbatim and summarize the
   * rest, raw text spilled to the task store. Default on;
   * DAEDALUS_OUTPUT_COMPRESSION=off disables (the hard caps + spill in
   * `toolOutput` still apply either way).
   */
  outputCompression: boolean;
  /**
   * Pre-build question gate (DAEDALUS_QUESTION_GATE): a creation-shaped,
   * underspecified brief in Auto/Manual mode owes the user one ask_user
   * round before the first workspace change — enforced by the agent
   * loop, so the model cannot spend a whole run building its own guess.
   * Default on; off restores pre-gate behavior exactly.
   */
  questionGate: boolean;
  /**
   * Include search_images results whose licence could not be read
   * (DAEDALUS_ALLOW_UNLICENSED_IMAGES). Default ON (Farid's decision:
   * most use is personal; results stay flagged UNKNOWN with license
   * labels visible and reuse responsibility is the user's). Persisted
   * via settings.json in the Daedalus home when toggled in Settings;
   * an explicit env var wins over the persisted value.
   */
  allowUnlicensedImages: boolean;
  /**
   * Global default max loop iterations (DAEDALUS_MAX_ITERATIONS). Unset =
   * 25. Precedence per run: per-task > domain override > this global >
   * 25. Domain tabs show "ikut global" for empty overrides, which is
   * exactly what the runtime resolves.
   */
  maxIterations?: number;
  /**
   * Batas global task yang berjalan bersamaan (DAEDALUS_MAX_CONCURRENT_TASKS). Unset = 5 (lihat concurrency.ts);
   * 0 = tanpa batas. Task anak (subagent) tidak dihitung.
   */
  maxConcurrentTasks?: number;
  /**
   * Ambang task macet dalam ms (DAEDALUS_TASK_STALL_MS): task tanpa progres selama ini dihentikan watchdog (S4).
   * Unset = 600000 (10 menit); 0 = watchdog nonaktif.
   */
  taskStallMs?: number;
  /**
   * Model per peran — 2 tier (Dae Captain v2, Fase 5). Opsional dan
   * additive: unset = semua peran pakai `llm.model` (smart default, 1
   * model = semua peran). `strong`/`light` override per tier; string
   * kosong = unset. Baca via `roleModelConfigFrom(settings)` dari
   * `core/src/workflow/model-roles.ts`.
   */
  modelRoles?: RoleModelConfig;
  daedalusHome: string;
};

export type Env = Record<string, string | undefined>;

/**
 * Typed settings loader. Secrets come from environment only and are never logged
 * (PLAN.md §10). Missing values fall back to safe defaults where possible.
 */

/**
 * Path of the JSON settings file persisted by the UI/server.
 */
export function settingsPath(home: string): string {
  return join(home, "settings.json");
}

/** Read the persisted JSON settings; missing/invalid file yields an empty object. */
export function loadSettingsFile(home: string): Record<string, unknown> {
  try {
    const raw = readFileSync(settingsPath(home), "utf-8");
    const parsed: Record<string, unknown> = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

/** Write the full settings object to the JSON file (never logs keys). */
export function saveSettingsFile(home: string, settings: Record<string, unknown>): void {
  try {
    const dir = dirname(settingsPath(home));
    mkdirSync(dir, { recursive: true });
    writeFileAtomicSync(settingsPath(home), JSON.stringify(settings, null, 2) + "\n");
  } catch {
    /* best effort */
  }
}

/**
 * Merge persisted user settings (settings.json in the Daedalus home)
 * into a loaded Settings object, in place. Only keys the Settings UI
 * owns are read back; an explicit env var always wins over the
 * persisted value. Currently: allowUnlicensedImages.
 */
export function applyPersistedSettings(settings: Settings, home: string, env: Env = process.env): Settings {
  const persisted = loadSettingsFile(home);
  if (typeof persisted.allowUnlicensedImages === "boolean" && env.DAEDALUS_ALLOW_UNLICENSED_IMAGES === undefined) {
    settings.allowUnlicensedImages = persisted.allowUnlicensedImages;
  }
  return settings;
}

/** Persist one user-setting key into settings.json, merging with what is already there. */
export function persistSettingsValue(home: string, key: string, value: unknown): void {
  const current = loadSettingsFile(home);
  current[key] = value;
  saveSettingsFile(home, current);
}

export function loadSettings(env: Env = process.env): Settings {
  const port = Number(env.DAEDALUS_PORT ?? "3080");
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid DAEDALUS_PORT: ${String(env.DAEDALUS_PORT)}`);
  }
  const model = env.LLM_MODEL ?? "";
  const models = normalizeModelList(env.LLM_MODELS ?? model);
  return {
    llm: {
      baseUrl: env.LLM_BASE_URL ?? "https://llm.ayid.cc.cd/v1",
      apiKey: env.LLM_API_KEY ?? "",
      model,
      models,
      modelStrategy: parseModelStrategy(env.LLM_MODEL_STRATEGY),
      timeoutMs: positiveInt(env.LLM_TIMEOUT_MS),
      helperModel: (env.DAEDALUS_HELPER_MODEL ?? "").trim(),
      toolProtocol: parseToolProtocol(env.LLM_TOOL_PROTOCOL),
      modelTiers: parseModelTiers(env.LLM_MODEL_TIERS),
      promptFamily: parsePromptFamilySetting(env.LLM_PROMPT_FAMILY),
      editFormat: parseEditFormat(env.LLM_EDIT_FORMAT),
      promptCache: parsePromptCacheMechanism(env.LLM_PROMPT_CACHE),
      temperature: parseTemperature(env.LLM_TEMPERATURE, "LLM_TEMPERATURE", 0.7),
      promptCaching: parseBoolean(env.DAEDALUS_PROMPT_CACHING, false, "DAEDALUS_PROMPT_CACHING"),
      fallbackChain: parseFallbackChain(env.DAEDALUS_FALLBACK_CHAIN),
      routingRules: parseRoutingRules(env.DAEDALUS_ROUTING_RULES),
      modelPrices: parseModelPrices(env.DAEDALUS_MODEL_PRICES),
    },
    domains: loadDomainSettings(env),
    tailor: {
      modelRouting: parseBoolean(env.DAEDALUS_MODEL_ROUTING, true, "DAEDALUS_MODEL_ROUTING"),
      qualityEscalation: parseBoolean(env.DAEDALUS_QUALITY_ESCALATION, true, "DAEDALUS_QUALITY_ESCALATION"),
      reviewGate: parseBoolean(env.DAEDALUS_REVIEW_GATE, false, "DAEDALUS_REVIEW_GATE"),
      earlyEscalation: parseBoolean(env.DAEDALUS_TAILOR_EARLY_ESCALATION, true, "DAEDALUS_TAILOR_EARLY_ESCALATION"),
    },
    server: {
      host: env.DAEDALUS_HOST ?? "127.0.0.1",
      port,
    },
    session: {
      /** @deprecated Use thinkingLevel. Kept as an alias: thinking=false ≡ level 'off'. */
      thinking: parseBoolean(env.DAEDALUS_THINKING, true, "DAEDALUS_THINKING"),
      thinkingLevel: parseThinkingLevel(env.DAEDALUS_THINKING_LEVEL),
    },
    editGuard: parseBoolean(env.DAEDALUS_EDIT_GUARD, true, "DAEDALUS_EDIT_GUARD"),
    hooks: parseBoolean(env.DAEDALUS_HOOKS, true, "DAEDALUS_HOOKS"),
    mcpPinMode: parseMcpPinMode(env.DAEDALUS_MCP_PIN_MODE),
    mcpRepin: parseBoolean(env.DAEDALUS_MCP_REPIN, false, "DAEDALUS_MCP_REPIN"),
    context: {
      limitTokens: positiveTokenLimit(env.DAEDALUS_CONTEXT_LIMIT),
      condense: parseBoolean(env.DAEDALUS_CONDENSE, true, "DAEDALUS_CONDENSE"),
      condenseThreshold: parseFraction(env.DAEDALUS_CONDENSE_THRESHOLD, 0.7, "DAEDALUS_CONDENSE_THRESHOLD"),
      taskNotes: parseBoolean(env.DAEDALUS_TASK_NOTES, true, "DAEDALUS_TASK_NOTES"),
      repoMap: parseBoolean(env.DAEDALUS_REPO_MAP, true, "DAEDALUS_REPO_MAP"),
      repoMapTokenBudget: positiveIntOrDefault(env.DAEDALUS_REPO_MAP_TOKENS, 1200, "DAEDALUS_REPO_MAP_TOKENS"),
      schemaMemory: parseBoolean(env.DAEDALUS_SCHEMA_MEMORY, true, "DAEDALUS_SCHEMA_MEMORY"),
      schemaMemoryTokenBudget: positiveIntOrDefault(env.DAEDALUS_SCHEMA_MEMORY_TOKENS, 800, "DAEDALUS_SCHEMA_MEMORY_TOKENS"),
      inputTokenBudget: nonNegativeIntOrDefault(env.DAEDALUS_INPUT_TOKEN_BUDGET, 100_000, "DAEDALUS_INPUT_TOKEN_BUDGET"),
      repetitionThreshold: parseRepetitionThreshold(env.DAEDALUS_REPETITION_THRESHOLD),
      taskTokenCap: nonNegativeIntOrDefault(env.DAEDALUS_TASK_TOKEN_CAP, 200_000, "DAEDALUS_TASK_TOKEN_CAP"),
    },
    toolOutput: {
      maxChars: positiveIntOrDefault(env.DAEDALUS_TOOL_OUTPUT_MAX_CHARS, TOOL_OUTPUT_MAX_CHARS, "DAEDALUS_TOOL_OUTPUT_MAX_CHARS"),
      maxLines: positiveIntOrDefault(env.DAEDALUS_TOOL_OUTPUT_MAX_LINES, TOOL_OUTPUT_MAX_LINES, "DAEDALUS_TOOL_OUTPUT_MAX_LINES"),
      spill: parseBoolean(env.DAEDALUS_TOOL_SPILL, true, "DAEDALUS_TOOL_SPILL"),
    },
    outputCompression: parseBoolean(env.DAEDALUS_OUTPUT_COMPRESSION, true, "DAEDALUS_OUTPUT_COMPRESSION"),
    questionGate: parseBoolean(env.DAEDALUS_QUESTION_GATE, false, "DAEDALUS_QUESTION_GATE"),
    allowUnlicensedImages: parseBoolean(env.DAEDALUS_ALLOW_UNLICENSED_IMAGES, true, "DAEDALUS_ALLOW_UNLICENSED_IMAGES"),
    maxIterations: parseOptionalPositiveInt(env.DAEDALUS_MAX_ITERATIONS, "DAEDALUS_MAX_ITERATIONS"),
    maxConcurrentTasks: parseOptionalNonNegativeInt(env.DAEDALUS_MAX_CONCURRENT_TASKS, "DAEDALUS_MAX_CONCURRENT_TASKS"),
    taskStallMs: parseOptionalNonNegativeInt(env.DAEDALUS_TASK_STALL_MS, "DAEDALUS_TASK_STALL_MS"),
    daedalusHome: env.DAEDALUS_HOME?.trim() || ".daedalus",
  };
}

/**
 * Resolve the local Daedalus home used for tasks, provider settings, and the
 * daemon state. An explicit absolute DAEDALUS_HOME always wins. A relative
 * home (including the default `.daedalus`) is anchored to the selected
 * workspace so `daedalus run --cwd X`, `daedalus chat --cwd X`, and the Web
 * gateway/server started for X read and write the same on-disk store instead
 * of whichever process working directory happened to launch them.
 */
export function resolveDaedalusHome(home: string, workspaceRoot?: string): string {
  if (!workspaceRoot) return resolve(home);
  return resolve(workspaceRoot, home);
}

/** `LLM_EDIT_FORMAT`: `native` (default) or `search_replace`; anything else fails fast. */
export function parseEditFormat(value: string | undefined, source = "LLM_EDIT_FORMAT"): EditFormat {
  if (value === undefined || value.trim() === "") return "native";
  const normalized = value.trim().toLowerCase();
  if (normalized === "native" || normalized === "search_replace") return normalized;
  throw new Error(`Invalid ${source}: ${value} (expected native or search_replace)`);
}

const THINKING_LEVELS: readonly ThinkingLevel[] = ["off", "low", "medium", "high"];

/** `DAEDALUS_THINKING_LEVEL`: off|low|medium|high (default medium); anything else fails fast like the other enums. */
export function parseThinkingLevel(value: string | undefined, source = "DAEDALUS_THINKING_LEVEL"): ThinkingLevel {
  if (value === undefined || value.trim() === "") return "medium";
  const normalized = value.trim().toLowerCase();
  if ((THINKING_LEVELS as readonly string[]).includes(normalized)) return normalized as ThinkingLevel;
  throw new Error(`Invalid ${source}: ${value} (expected off, low, medium, or high)`);
}

/**
 * Resolve the effective thinking level: an explicit level always wins;
 * otherwise the deprecated `thinking` boolean maps false → 'off';
 * otherwise the fallback (usually settings.session.thinkingLevel).
 */
export function resolveThinkingLevel(
  input: { thinkingLevel?: ThinkingLevel; thinking?: boolean },
  fallback: ThinkingLevel,
): ThinkingLevel {
  if (input.thinkingLevel !== undefined) return input.thinkingLevel;
  if (input.thinking === false) return "off";
  return fallback;
}

const DOMAIN_ENV_PREFIX: Record<TaskDomain, string> = {
  coding: "DAEDALUS_DOMAIN_CODING",
  slide: "DAEDALUS_DOMAIN_SLIDE",
  spreadsheet: "DAEDALUS_DOMAIN_SPREADSHEET",
  dokumen: "DAEDALUS_DOMAIN_DOKUMEN",
  research: "DAEDALUS_DOMAIN_RESEARCH",
};

/**
 * Per-domain overrides from `DAEDALUS_DOMAIN_<DOMAIN>_MODEL`,
 * `..._TEMPERATURE`, `..._MAX_ITERATIONS`. Empty = unset = follow the
 * global setting. Numbers validate like the other numeric settings.
 */
function loadDomainSettings(env: Env): Record<TaskDomain, DomainModelSettings> {
  const domains = {} as Record<TaskDomain, DomainModelSettings>;
  for (const domain of Object.keys(DOMAIN_ENV_PREFIX) as TaskDomain[]) {
    const prefix = DOMAIN_ENV_PREFIX[domain];
    const model = (env[`${prefix}_MODEL`] ?? "").trim();
    const temperature = parseOptionalTemperature(env[`${prefix}_TEMPERATURE`], `${prefix}_TEMPERATURE`);
    const maxIterations = parseOptionalPositiveInt(env[`${prefix}_MAX_ITERATIONS`], `${prefix}_MAX_ITERATIONS`);
    const settings: DomainModelSettings = {};
    if (model) settings.model = model;
    if (temperature !== undefined) settings.temperature = temperature;
    if (maxIterations !== undefined) settings.maxIterations = maxIterations;
    domains[domain] = settings;
  }
  return domains;
}

/** `LLM_TEMPERATURE`: 0..2, default 0.7; anything else fails fast. */
function parseTemperature(value: string | undefined, name: string, fallback: number): number {
  if (value === undefined || value.trim() === "") return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 2) {
    throw new Error(`Invalid ${name}: ${value} (expected a number between 0 and 2)`);
  }
  return parsed;
}

/** Optional variant for domain overrides: empty = unset. */
function parseOptionalTemperature(value: string | undefined, name: string): number | undefined {
  if (value === undefined || value.trim() === "") return undefined;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 2) {
    throw new Error(`Invalid ${name}: ${value} (expected a number between 0 and 2)`);
  }
  return parsed;
}

/** Optional positive-integer variant for domain overrides: empty = unset. */
function parseOptionalNonNegativeInt(value: string | undefined, name: string): number | undefined {
  if (value === undefined || value.trim() === "") return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new Error(`Invalid ${name}: ${value} (expected a non-negative integer; 0 = unlimited)`);
  }
  return parsed;
}

function parseOptionalPositiveInt(value: string | undefined, name: string): number | undefined {
  if (value === undefined || value.trim() === "") return undefined;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`Invalid ${name}: ${value} (expected a positive integer)`);
  }
  return parsed;
}

/** Lenient variant for stored provider configs: garbage means "unset". */
export function normalizeEditFormat(value: unknown): EditFormat | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.trim().toLowerCase();
  return normalized === "native" || normalized === "search_replace" ? normalized : undefined;
}

export { normalizeModelTiers };

function parseBoolean(value: string | undefined, fallback: boolean, name: string): boolean {
  if (value === undefined || value.trim() === "") return fallback;
  const normalized = value.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(normalized)) return true;
  if (["0", "false", "no", "off"].includes(normalized)) return false;
  throw new Error(`Invalid ${name}: ${value} (expected on/off, true/false, yes/no, or 1/0)`);
}

/** `null` means "unset" — the provider then applies its own default timeout. */
function positiveInt(value: string | undefined): number | null {
  if (value === undefined || value === "") return null;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`Invalid LLM_TIMEOUT_MS: ${value} (expected a positive integer number of milliseconds)`);
  }
  return parsed;
}

/** Context-window token budget for the meter/condense features; defaults to 128k. */
function positiveTokenLimit(value: string | undefined): number {
  if (value === undefined || value.trim() === "") return 128_000;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`Invalid DAEDALUS_CONTEXT_LIMIT: ${value} (expected a positive integer number of tokens)`);
  }
  return parsed;
}

/** Fraction setting in (0, 1] with a default; invalid values fail fast like the other numeric settings. */
function parseFraction(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined || value.trim() === "") return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 1) {
    throw new Error(`Invalid ${name}: ${value} (expected a fraction in (0, 1], e.g. 0.7)`);
  }
  return parsed;
}

/** Positive-integer setting with a default; invalid values fail fast like the other numeric settings. */
function positiveIntOrDefault(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined || value.trim() === "") return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`Invalid ${name}: ${value} (expected a positive integer)`);
  }
  return parsed;
}

/** Non-negative-integer setting with a default; 0 is meaningful (disabled) for the token budgets/cap. */
function nonNegativeIntOrDefault(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined || value.trim() === "") return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new Error(`Invalid ${name}: ${value} (expected a non-negative integer; 0 disables)`);
  }
  return parsed;
}

/**
 * `DAEDALUS_REPETITION_THRESHOLD`: consecutive identical/near-identical
 * text-only responses that trip the repetition circuit breaker.
 * Default 3; 0 disables; 1 is rejected (it would stop every task on
 * its first answer).
 */
function parseRepetitionThreshold(value: string | undefined): number {
  if (value === undefined || value.trim() === "") return 3;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed === 1 || parsed < 0) {
    throw new Error(`Invalid DAEDALUS_REPETITION_THRESHOLD: ${value} (expected 0 to disable, or an integer >= 2; default 3)`);
  }
  return parsed;
}

/** Redacted view of settings safe to log or expose over the API. */
export function redactSettings(settings: Settings): Record<string, unknown> {
  return {
    ...settings,
    llm: {
      ...settings.llm,
      apiKey: settings.llm.apiKey ? "«redacted»" : "",
    },
  };
}
