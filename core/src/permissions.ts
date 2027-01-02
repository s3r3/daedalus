import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import type { AgentMode, ToolRules } from './contracts.ts';
import { classifyToolName, isPlanDocumentPath, isToolVisible, toolRulesDecision } from './interaction/modes.ts';

/**
 * Fase 1.4 — permission engine (allow / ask / deny), enforced by the
 * harness, never by the model.
 *
 * Evaluation order (deny → ask → allow, deny in ANY scope wins):
 *   1. Mode visibility (Ask/Plan read-only, Plan carve-out) — hard deny.
 *   2. Protected paths (credential stores, Daedalus/MCP config, .git
 *      internals) — deny for writes, ask for reads; .github/workflows
 *      writes ask. Applies even in Auto with auto-approve on.
 *   3. Deny rules from any scope (per-run tool rules, user policy file).
 *   4. Ask escalations: protected-path asks, shell usage in run_command,
 *      ask rules from any scope. An escalation beats allow rules,
 *      auto-approve, remembered grants, and scaffold-chain grants.
 *   5. Allow rules (per-run / user policy) downgrade the mode baseline
 *      ask to auto — the pre-1.4 behaviour — only when no deny or
 *      escalation above fired.
 *   6. Mode baseline matrix (MODE_PERMISSION_MATRIX): reads free, Manual
 *      asks for mutations/commands, Auto edits free and commands gated
 *      by the auto-approve toggle.
 *
 * The user policy file lives in the USER's home (~/.daedalus/
 * permissions.json), never in the workspace: a repository must not be
 * able to grant itself permissions. A policy file that resolves inside
 * the workspace is ignored.
 */

export type PermissionDecision = 'allow' | 'ask' | 'deny';

/**
 * One structured permission rule. All present fields must match:
 * - `tool`: tool name or `*` (absent = any tool)
 * - `command`: argv prefix for run_command, e.g. ["npm", "test"]
 *   matches `npm test` and `npm test -- --watch`, not `npm install`
 * - `path`: glob over the workspace-relative target path
 *   (`*` = within a segment, `**` = across segments)
 * - `domain`: host glob for network tools, e.g. "*.example.com"
 */
export type StructuredPermissionRule = {
  tool?: string;
  command?: string[];
  path?: string;
  domain?: string;
};

export type PermissionRuleSet = {
  allow: Array<string | StructuredPermissionRule>;
  ask: Array<string | StructuredPermissionRule>;
  deny: Array<string | StructuredPermissionRule>;
};

export type PermissionDetails = {
  /** Exact argv for run_command, [command, ...args]. */
  argv?: string[];
  cwd?: string;
  /** Workspace-relative paths this call touches (deterministically known). */
  touchedPaths: string[];
  /** Destination host for network tools/commands, when determinable. */
  domain?: string;
  /** Why the decision came out as it did, shown on the approval card. */
  reason: string;
  /** True when an ask came from an escalation (protected/shell/rule),
   *  not the mode baseline — remembered/chain grants must not bypass it. */
  escalated: boolean;
};

export type PermissionEvaluation = {
  decision: 'auto' | 'ask' | 'deny';
  details: PermissionDetails;
};

export type PermissionInput = {
  mode: AgentMode;
  autoApprove?: boolean;
  tool: string;
  args?: Record<string, unknown>;
  /** Harness action class; derived from the tool when absent. */
  action?: 'read' | 'write' | 'execute';
  workspaceRoot?: string;
  /** Per-run tool rules (settings layer 2). */
  toolRules?: ToolRules;
  /** User policy rules loaded from the user directory. */
  userRules?: PermissionRuleSet;
  /** Host approval policy seam (CLI --ci deny / --yolo auto). */
  approvalPolicy?: 'auto' | 'ask' | 'deny';
  /** Pluggable host decision (legacy harness seam). */
  hostDecision?: 'auto' | 'ask' | 'deny';
};

/** Files that look like env files but carry no secrets by convention. */
const ENV_TEMPLATE_RE = /^\.env\.(example|sample|template|dist)$/i;

/**
 * Classify a workspace-relative (or absolute) path against the protected
 * set. Returns the decision for a WRITE to it; reads of credential
 * stores downgrade deny → ask (the human sees the exact path).
 * Undefined = not protected.
 */
export function protectedPathClass(rawPath: string): 'credential' | 'config' | 'workflow' | undefined {
  const normalized = rawPath.replace(/\\/g, '/').replace(/^\.\//, '');
  const segments = normalized.split('/').filter((s) => s.length > 0 && s !== '.');
  const base = segments[segments.length - 1] ?? '';
  if (/^\.env(\..+)?$/i.test(base) && !ENV_TEMPLATE_RE.test(base)) return 'credential';
  if (segments.includes('.ssh') || segments.includes('.aws')) return 'credential';
  if (base === 'providers.json' || base === 'daemon.json') return 'credential';
  if (base === '.mcp.json' || base === 'mcp.json') return 'config';
  const daedalusIdx = segments.indexOf('.daedalus');
  if (daedalusIdx >= 0 && segments.length === daedalusIdx + 2 && base.endsWith('.json')) return 'config';
  const gitIdx = segments.indexOf('.git');
  if (gitIdx >= 0 && (segments[gitIdx + 1] === 'config' || segments[gitIdx + 1] === 'hooks')) return 'config';
  const ghIdx = segments.indexOf('.github');
  if (ghIdx >= 0 && segments[ghIdx + 1] === 'workflows') return 'workflow';
  return undefined;
}

function protectedDecision(cls: 'credential' | 'config' | 'workflow', action: 'read' | 'write' | 'execute'): PermissionDecision {
  if (cls === 'workflow') return action === 'read' ? 'allow' : 'ask';
  // Credential stores and Daedalus/MCP/git config: writes are denied
  // outright (no approval can make an agent write to ~/.ssh or
  // providers.json safe); reads ask so the human sees the exact path.
  return action === 'read' ? 'ask' : 'deny';
}

const SHELL_BINARIES = new Set(['sh', 'bash', 'zsh', 'fish', 'dash', 'ksh', 'cmd', 'powershell', 'pwsh']);
const SHELL_OPERATOR_TOKENS = new Set(['|', '||', '&&', ';', '&', '>', '>>', '<', '<<', '2>', '2>>', '1>', '&>']);

/**
 * Detect shell usage in a run_command argv. Commands already spawn as
 * argv without a shell and shell binaries are not allowlisted; this
 * catches the shapes that mean "the model is composing shell" —
 * operators as standalone tokens, command substitution, redirects —
 * and escalates them to ask. A `|` or `;` inside a single argument
 * (grep pattern, commit message) is NOT shell usage and does not
 * escalate. Inline interpreter code (`node -e`, `python3 -c`) is an
 * ordinary argv command under the mode matrix (ask in Auto without
 * auto-approve); a structured deny/ask rule can target it explicitly,
 * e.g. { "tool": "run_command", "command": ["node", "-e"] }.
 */
export function shellUsageReason(command: string, args: string[]): string | undefined {
  const program = command.split(/[\\/]/).pop()?.toLowerCase() ?? command.toLowerCase();
  if (SHELL_BINARIES.has(program)) return `shell binary "${command}"`;
  for (const arg of args) {
    if (SHELL_OPERATOR_TOKENS.has(arg)) return `shell operator "${arg}"`;
    if (arg.includes('$(') || arg.includes('`')) return 'command substitution';
    if (/^\d*>>?/.test(arg) && arg.length > 1) return `shell redirect "${arg}"`;
    if (arg.includes('\n')) return 'multi-line command argument';
  }
  return undefined;
}

/** Minimal glob: `*` within a segment, `**` across segments, `?` one char. */
export function globMatch(pattern: string, value: string): boolean {
  const re = pattern
    .split('**')
    .map((part) => part.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]'))
    .join('.*');
  return new RegExp(`^${re}$`).test(value);
}

function ruleMatches(rule: string | StructuredPermissionRule, ctx: { tool: string; argv?: string[]; path?: string; domain?: string }): boolean {
  if (typeof rule === 'string') return rule === '*' || rule === ctx.tool;
  if (rule.tool !== undefined && rule.tool !== '*' && rule.tool !== ctx.tool) return false;
  if (rule.command !== undefined) {
    if (!ctx.argv || rule.command.length === 0 || rule.command.length > ctx.argv.length) return false;
    if (!rule.command.every((token, i) => ctx.argv![i] === token)) return false;
  }
  if (rule.path !== undefined) {
    if (!ctx.path || !globMatch(rule.path, ctx.path)) return false;
  }
  if (rule.domain !== undefined) {
    if (!ctx.domain || !globMatch(rule.domain, ctx.domain)) return false;
  }
  return true;
}

function ruleSetDecision(rules: PermissionRuleSet | undefined, ctx: { tool: string; argv?: string[]; path?: string; domain?: string }): PermissionDecision | undefined {
  if (!rules) return undefined;
  if (rules.deny.some((r) => ruleMatches(r, ctx))) return 'deny';
  if (rules.ask.some((r) => ruleMatches(r, ctx))) return 'ask';
  if (rules.allow.some((r) => ruleMatches(r, ctx))) return 'allow';
  return undefined;
}

function stringArg(args: Record<string, unknown>, key: string): string | undefined {
  return typeof args[key] === 'string' ? (args[key] as string) : undefined;
}

function domainOf(args: Record<string, unknown>): string | undefined {
  const url = stringArg(args, 'url') ?? stringArg(args, 'href');
  if (!url) return undefined;
  try {
    return new URL(url).hostname;
  } catch {
    return undefined;
  }
}

/** Paths a call deterministically touches, for protected checks + the card. */
export function touchedPathsOf(tool: string, args: Record<string, unknown>): string[] {
  const paths: string[] = [];
  const path = stringArg(args, 'path');
  if (path) paths.push(path);
  const pathsArg = args.paths;
  if (Array.isArray(pathsArg)) for (const p of pathsArg) if (typeof p === 'string') paths.push(p);
  if (tool === 'run_command') {
    const cmdArgs = Array.isArray(args.args) ? args.args.filter((a): a is string => typeof a === 'string') : [];
    for (const arg of cmdArgs) {
      // An argv token that names a protected path (cat .env, cp x ~/.ssh/)
      // is a touched path for permission purposes.
      const candidate = arg.replace(/^--?[a-zA-Z-]+=/, '');
      if (protectedPathClass(candidate)) paths.push(candidate);
    }
    if (stringArg(args, 'command') === 'git' && cmdArgs[0] === 'config') paths.push('.git/config');
  }
  return [...new Set(paths)];
}

/** Approval-card details for one call, derived deterministically from its args. */
export function permissionDetailsFor(tool: string, args: Record<string, unknown>, reason: string, escalated = false): PermissionDetails {
  const argv = tool === 'run_command' && typeof args.command === 'string'
    ? [args.command, ...(Array.isArray(args.args) ? args.args.filter((a): a is string => typeof a === 'string') : [])]
    : undefined;
  const cwd = stringArg(args, 'cwd');
  const domain = domainOf(args);
  return {
    ...(argv ? { argv } : {}),
    ...(cwd ? { cwd } : {}),
    touchedPaths: touchedPathsOf(tool, args),
    ...(domain ? { domain } : {}),
    reason,
    escalated,
  };
}

export function evaluatePermission(input: PermissionInput): PermissionEvaluation {
  const args = input.args ?? {};
  const kind = classifyToolName(input.tool);
  const action = input.action ?? (kind === 'read' ? 'read' : kind === 'executing' ? 'execute' : 'write');
  const targetPath = stringArg(args, 'path');
  const argv = input.tool === 'run_command' && typeof args.command === 'string'
    ? [args.command, ...(Array.isArray(args.args) ? args.args.filter((a): a is string => typeof a === 'string') : [])]
    : undefined;
  const domain = domainOf(args);
  const touchedPaths = touchedPathsOf(input.tool, args);
  const details = (reason: string, escalated = false): PermissionDetails => permissionDetailsFor(input.tool, args, reason, escalated);
  const deny = (reason: string): PermissionEvaluation => ({ decision: 'deny', details: details(reason, true) });
  const ask = (reason: string, escalated = true): PermissionEvaluation => ({ decision: 'ask', details: details(reason, escalated) });
  const auto = (reason: string): PermissionEvaluation => ({ decision: 'auto', details: details(reason) });

  // 1. Mode visibility is a hard boundary; rules grant approval, never visibility.
  if (!isToolVisible(input.mode, input.tool)) return deny(`${input.tool} is not available in ${input.mode} mode`);
  const planWrite = input.mode === 'plan' && ['write_file', 'edit_file', 'edit_search_replace', 'create_dir'].includes(input.tool);
  if (planWrite && !isPlanDocumentPath(targetPath)) return deny('plan mode may only write under .daedalus/plans/**');

  // 2. Protected paths, even in Auto with auto-approve.
  for (const touched of touchedPaths) {
    const cls = protectedPathClass(touched);
    if (!cls) continue;
    // A command merely referencing a protected path asks (the human sees
    // the exact argv); file tools writing one are denied outright.
    const effectiveAction = input.tool === 'run_command' ? 'read' : action;
    const decision = protectedDecision(cls, effectiveAction);
    if (decision === 'deny') return deny(`protected path (${cls}): ${touched} must not be written by the agent`);
    if (decision === 'ask') return ask(`protected path (${cls}): ${touched}`);
  }

  // 3. Deny rules from any scope win over everything below.
  const ctx = { tool: input.tool, argv, path: targetPath, domain };
  const userDecision = ruleSetDecision(input.userRules, ctx);
  const runDecision = input.toolRules ? toolRulesDecision(input.toolRules, input.tool) : undefined;
  if (userDecision === 'deny') return deny('denied by user permission policy');
  if (runDecision === 'deny') return deny('denied by per-run tool rules');
  if (input.hostDecision === 'deny') return deny('denied by host approval policy');
  if (input.approvalPolicy === 'deny' && action !== 'read') return deny('approval policy is deny (CI/headless)');

  // 4. Ask escalations beat allow rules and auto-approve.
  if (input.tool === 'run_command' && argv) {
    const shell = shellUsageReason(argv[0] ?? '', argv.slice(1));
    if (shell) return ask(`shell usage: ${shell}`);
    if ((args as Record<string, unknown>).shell === true) return ask('explicit shell flag');
  }
  if (userDecision === 'ask') return ask('user permission policy requires approval');
  if (runDecision === 'ask') return ask('per-run tool rules require approval');
  if (input.hostDecision === 'ask') return ask('host approval policy requires approval');

  // 5. Allow rules downgrade the mode baseline (pre-1.4 behaviour) —
  // except the host seam: it carries host DEFAULTS (the server's per-type
  // approval prefs, all-auto out of the box), and a default must never
  // silently downgrade the user's explicit per-task Manual mode, whose
  // whole contract is "every edit and command needs approval". Found
  // live (closing Step 4): Manual + write_file ran with no approval and
  // no waiting-approval label because hostDecision 'auto' won here.
  // Explicit user/run allow rules still downgrade, as documented.
  if (userDecision === 'allow') return auto('allowed by user permission policy');
  if (runDecision === 'allow') return auto('allowed by per-run tool rules');
  if (input.hostDecision === 'auto' && input.mode !== 'manual') return auto('allowed by host approval policy');

  // 6. Mode baseline matrix.
  if (planWrite) return auto('plan document under .daedalus/plans/**');
  if (kind === 'read' || action === 'read') return auto('read-only tool');
  if (input.mode === 'manual') return ask('manual mode: every mutation/command needs approval', false);
  if (kind === 'mutating') return auto('auto mode: edits run freely');
  if (input.autoApprove || input.approvalPolicy === 'auto') return auto('auto-approve is on');
  return ask('command execution needs approval (auto-approve off)', false);
}

/** Where the user policy file lives: the user's home, never the workspace. */
export function userPermissionPolicyPath(env: NodeJS.ProcessEnv = process.env, homeDir: string = homedir()): string {
  const override = env.DAEDALUS_PERMISSIONS_FILE?.trim();
  if (override) return resolve(override);
  return join(homeDir, '.daedalus', 'permissions.json');
}

function parseRuleList(value: unknown): Array<string | StructuredPermissionRule> | undefined {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return undefined;
  const out: Array<string | StructuredPermissionRule> = [];
  for (const entry of value) {
    if (typeof entry === 'string') {
      if (entry.trim()) out.push(entry.trim());
      continue;
    }
    if (typeof entry !== 'object' || entry === null) return undefined;
    const r = entry as Record<string, unknown>;
    const rule: StructuredPermissionRule = {};
    if (r.tool !== undefined) {
      if (typeof r.tool !== 'string') return undefined;
      rule.tool = r.tool;
    }
    if (r.command !== undefined) {
      if (!Array.isArray(r.command) || !r.command.every((t) => typeof t === 'string')) return undefined;
      rule.command = r.command as string[];
    }
    if (r.path !== undefined) {
      if (typeof r.path !== 'string') return undefined;
      rule.path = r.path;
    }
    if (r.domain !== undefined) {
      if (typeof r.domain !== 'string') return undefined;
      rule.domain = r.domain;
    }
    out.push(rule);
  }
  return out;
}

export function parsePermissionRuleSet(input: unknown): PermissionRuleSet | undefined {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return undefined;
  const record = input as Record<string, unknown>;
  const allow = parseRuleList(record.allow);
  const ask = parseRuleList(record.ask);
  const deny = parseRuleList(record.deny);
  if (allow === undefined || ask === undefined || deny === undefined) return undefined;
  if (allow.length === 0 && ask.length === 0 && deny.length === 0) return undefined;
  return { allow, ask, deny };
}

export type UserPermissionPolicyOptions = {
  workspaceRoot?: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  filePath?: string;
  /** Called once per distinct corrupt/unreadable file state. */
  onError?: (message: string) => void;
};

/**
 * Hot-reloading user permission policy. `rules()` stats the policy
 * file on every call (one statSync per permission evaluation) and
 * re-reads it only when inode/mtime/size changed, so edits take
 * effect on the NEXT evaluation without a daemon restart.
 *
 * Failure semantics (never crash, never silently allow-all):
 * - file created after start → picked up on the next evaluation;
 * - file deleted → user rules cleared (mode baseline still applies),
 *   matching the long-standing missing-file semantics;
 * - corrupt JSON / invalid rule shape → the LAST GOOD rules stay in
 *   force and onError fires once for that file state; fixing the
 *   file resumes normal reload;
 * - valid JSON with empty lists → rules cleared (deliberate emptying
 *   is not corruption);
 * - a policy path resolving inside the workspace is IGNORED forever
 *   (a repository must not grant itself permissions).
 */
export class UserPermissionPolicy {
  readonly filePath: string;
  readonly #ignored: boolean;
  readonly #onError?: (message: string) => void;
  #fingerprint: string | null = null;
  #rules: PermissionRuleSet | undefined;
  #errorFingerprint: string | null = null;

  constructor(options: UserPermissionPolicyOptions = {}) {
    this.filePath = options.filePath ? resolve(options.filePath) : userPermissionPolicyPath(options.env, options.homeDir);
    this.#onError = options.onError;
    const root = options.workspaceRoot ? resolve(options.workspaceRoot) : undefined;
    this.#ignored = root !== undefined && (this.filePath === root || this.filePath.startsWith(root + sep));
  }

  rules(): PermissionRuleSet | undefined {
    if (this.#ignored) return undefined;
    let fingerprint: string;
    try {
      const st = statSync(this.filePath);
      fingerprint = `${st.ino}:${st.mtimeMs}:${st.size}`;
    } catch {
      // Missing (or unreadable metadata): no user rules. Reset so a
      // file created later is always read fresh.
      this.#fingerprint = null;
      this.#errorFingerprint = null;
      this.#rules = undefined;
      return undefined;
    }
    if (fingerprint === this.#fingerprint) return this.#rules;
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(this.filePath, 'utf8'));
    } catch (error) {
      this.#reportCorrupt(fingerprint, error);
      return this.#rules;
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      this.#reportCorrupt(fingerprint, new Error('policy root is not an object'));
      return this.#rules;
    }
    const record = parsed as Record<string, unknown>;
    const allow = parseRuleList(record.allow);
    const ask = parseRuleList(record.ask);
    const deny = parseRuleList(record.deny);
    if (allow === undefined || ask === undefined || deny === undefined) {
      this.#reportCorrupt(fingerprint, new Error('policy rule lists have an invalid shape'));
      return this.#rules;
    }
    this.#fingerprint = fingerprint;
    this.#errorFingerprint = null;
    this.#rules = allow.length === 0 && ask.length === 0 && deny.length === 0 ? undefined : { allow, ask, deny };
    return this.#rules;
  }

  #reportCorrupt(fingerprint: string, error: unknown): void {
    if (this.#errorFingerprint === fingerprint) return;
    this.#errorFingerprint = fingerprint;
    const detail = error instanceof Error ? error.message : String(error);
    this.#onError?.(
      `permissions policy ${this.filePath} is unreadable (${detail}); keeping the last good rules. Fix the file to resume hot-reload.`,
    );
  }
}

/**
 * Load the user policy rules once. A policy file resolving inside the
 * workspace is IGNORED — a repository must not grant itself
 * permissions. Missing/invalid file = no user rules (mode baseline
 * still applies); invalid JSON never widens permissions. Long-lived
 * callers should use UserPermissionPolicy so edits hot-reload.
 */
export function loadUserPermissionRules(options: UserPermissionPolicyOptions = {}): PermissionRuleSet | undefined {
  return new UserPermissionPolicy(options).rules();
}
