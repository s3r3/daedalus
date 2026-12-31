/**
 * Child-process environment allowlist + deterministic secret redaction
 * (Fase 1.2 of the improvement program).
 *
 * Two complementary controls:
 *
 * 1. `childEnv()` — every process the agent spawns (run_command, background
 *    jobs, hooks, MCP/LSP servers, validation commands via run_command)
 *    receives ONLY PATH/HOME/LANG/TERM/TMPDIR from the daemon environment,
 *    plus variables the USER explicitly approved by name. Approval is by
 *    name, from the daemon's own environment variable
 *    `DAEDALUS_CHILD_ENV_ALLOW` (comma-separated, e.g. "CI,NODE_OPTIONS");
 *    the model may then request those names per command (`env: ["CI"]` on
 *    run_command) but can never widen the list itself. Values always come
 *    from the daemon environment, never from the model.
 *
 * 2. Redaction — registered secret values (provider API keys, daemon
 *    token, secret-shaped daemon env values) and a conservative list of
 *    well-known credential shapes are replaced with «redacted» before text
 *    reaches the model context, the event log, structured logs, or the UI
 *    stream. Applied at choke points only: ToolRegistry.execute (tool
 *    results + streamed output), emitEvent (event log + UI), createLogger.
 */

export const REDACTED = '«redacted»';

/** Environment variables every agent-spawned child receives by default. */
export const CHILD_ENV_ALLOWLIST = ['PATH', 'HOME', 'LANG', 'TERM', 'TMPDIR'] as const;

/** Daemon env var listing extra variable NAMES the user approves for children. */
export const CHILD_ENV_ALLOW_VAR = 'DAEDALUS_CHILD_ENV_ALLOW';

const CHILD_ENV_DEFAULTS: Record<string, string> = {
  PATH: '/usr/bin:/usr/local/bin',
  LANG: 'C.UTF-8',
  TERM: 'dumb',
};

/** Names the user approved for passthrough, from the daemon environment. */
export function approvedChildEnvNames(source: NodeJS.ProcessEnv = process.env): string[] {
  return (source[CHILD_ENV_ALLOW_VAR] ?? '')
    .split(',')
    .map((name) => name.trim())
    .filter((name) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(name));
}

/**
 * Build the environment for an agent-spawned child process.
 *
 * `requestedNames` are names the caller/model asks for; only names the user
 * approved via DAEDALUS_CHILD_ENV_ALLOW are copied (values from `source`).
 * `explicit` entries are set by Daedalus itself (hook metadata, MCP/LSP
 * config env the user wrote) and always win.
 */
export function childEnv(
  options: { requestedNames?: string[]; explicit?: Record<string, string>; source?: NodeJS.ProcessEnv } = {},
): NodeJS.ProcessEnv {
  const source = options.source ?? process.env;
  const env: NodeJS.ProcessEnv = {};
  for (const name of CHILD_ENV_ALLOWLIST) {
    const value = source[name] ?? CHILD_ENV_DEFAULTS[name];
    if (value !== undefined) env[name] = value;
  }
  const approved = new Set(approvedChildEnvNames(source));
  for (const name of options.requestedNames ?? []) {
    if (approved.has(name) && source[name] !== undefined) env[name] = source[name];
  }
  for (const [name, value] of Object.entries(options.explicit ?? {})) env[name] = value;
  return env;
}

// ---------------------------------------------------------------------------
// Secret registry + redaction
// ---------------------------------------------------------------------------

const registeredSecrets = new Set<string>();
const MIN_SECRET_LENGTH = 8;

/** Register an exact secret value for redaction everywhere. Short values are ignored. */
export function registerSecret(value: string | undefined | null): void {
  if (typeof value === 'string' && value.length >= MIN_SECRET_LENGTH) registeredSecrets.add(value);
}

const SECRET_ENV_NAME_RE = /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH)/i;

/**
 * Register values of secret-shaped variables in the daemon environment
 * (LLM_API_KEY, *_TOKEN, ...). Called at runtime/server startup so keys
 * that only exist in the environment are still redacted from outputs.
 */
export function registerSecretsFromEnv(source: NodeJS.ProcessEnv = process.env): void {
  for (const [name, value] of Object.entries(source)) {
    if (SECRET_ENV_NAME_RE.test(name)) registerSecret(value);
  }
}

/** Test hook: forget registered secrets. */
export function clearRegisteredSecrets(): void {
  registeredSecrets.clear();
}

/**
 * Conservative credential shapes. Each pattern requires a distinctive
 * prefix/length so ordinary prose, hashes, and ids are not mangled.
 */
const SECRET_PATTERNS: Array<{ re: RegExp; replace: string }> = [
  // Authorization: Bearer <token>
  { re: /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/g, replace: `Bearer ${REDACTED}` },
  // OpenAI-style keys: sk-..., sk-proj-...
  { re: /\bsk-(?:proj-)?[A-Za-z0-9_-]{16,}\b/g, replace: REDACTED },
  // GitHub tokens
  { re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, replace: REDACTED },
  { re: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, replace: REDACTED },
  // AWS access key id
  { re: /\bAKIA[0-9A-Z]{16}\b/g, replace: REDACTED },
  // Google API key
  { re: /\bAIza[0-9A-Za-z_-]{35}\b/g, replace: REDACTED },
  // Slack tokens
  { re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, replace: REDACTED },
  // Credentials embedded in URLs: scheme://user:password@host
  { re: /(\b[a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:)[^/\s@]+(@)/gi, replace: `$1${REDACTED}$2` },
  // PEM private key blocks
  { re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, replace: REDACTED },
];

/** Redact registered secret values and known credential shapes from text. */
export function redactText(text: string): string {
  let out = text;
  // Longest first so overlapping registered values redact fully.
  for (const secret of [...registeredSecrets].sort((a, b) => b.length - a.length)) {
    if (out.includes(secret)) out = out.split(secret).join(REDACTED);
  }
  for (const { re, replace } of SECRET_PATTERNS) out = out.replace(re, replace);
  return out;
}

/**
 * Deep-redact string values in structured data (event payloads, log
 * fields, tool meta). Numbers/booleans/null pass through; the result stays
 * JSON-parseable. Cycles are replaced with the redaction marker.
 */
export function redactValue<T>(value: T, seen = new WeakSet<object>()): T {
  if (typeof value === 'string') return redactText(value) as T;
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return REDACTED as T;
  // Track only the current path: shared (non-cyclic) references — e.g. an
  // approval payload whose `key` and `approval.key` are the same object —
  // must redact fully at every occurrence, not collapse to the marker.
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.map((item) => redactValue(item, seen)) as T;
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = redactValue(item, seen);
    }
    return out as T;
  } finally {
    seen.delete(value);
  }
}
