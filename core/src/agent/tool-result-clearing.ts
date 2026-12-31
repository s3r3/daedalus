import type { Message } from '../providers/llm/types.ts';
import { estimateTokens } from '../providers/index.ts';

/**
 * Tool-result clearing (Fase 2.3 context engineering).
 *
 * When the model-visible history grows past a threshold of the context
 * budget, the bulky contents of OLD tool results are replaced in place by
 * a compact placeholder naming the tool, a summary of its arguments, how
 * many chars were removed, and how to get the content back. Message
 * roles and `tool_call_id` links are preserved, so the request stays
 * structurally valid for the provider.
 *
 * Clearing is a view change only: the full output stays in the task
 * event log (`events.jsonl`, TOOL_CALL_FINISHED carries the executor's
 * untouched result) and, when shaping spilled it, in the spill file the
 * placeholder names. Nothing is deleted from disk.
 *
 * Never cleared:
 * - the most recent `keepRecentToolMessages` tool results (the model is
 *   actively working from those);
 * - error/denied/timeout results (recovery context — the model must see
 *   exactly what failed);
 * - `ask_user` results (the user's answers are decisions, not bulk);
 * - small results (<= `minClearChars`): the placeholder would save
 *   nothing worth the lost detail.
 *
 * Clearing stops as soon as the estimate is back under the threshold —
 * it removes the oldest bulk first and no more than needed, unlike the
 * original condense pass which blanked every older result at once.
 */

export const CLEAR_THRESHOLD = 0.7;
export const CLEAR_KEEP_RECENT_TOOL_MESSAGES = 6;
export const CLEAR_MIN_CHARS = 1_000;

/** Legacy placeholder of the original condense pass; still recognised. */
export const CONDENSED_TOOL_OUTPUT = '(earlier tool output condensed to save context)';

export const CLEARED_TOOL_OUTPUT_PREFIX = '[tool result cleared to save context:';

export function isClearedToolOutput(content: unknown): boolean {
  return typeof content === 'string'
    && (content === CONDENSED_TOOL_OUTPUT || content.startsWith(CLEARED_TOOL_OUTPUT_PREFIX));
}

/** What the harness knows about one recorded tool call, keyed by call id. */
export type ToolCallInfo = {
  /** Tool name; may be omitted when the assistant message in the list carries it. */
  tool?: string;
  /** Raw args (summarised for the placeholder; bulky fields never shown). */
  args?: unknown;
  /** ToolResult status; anything but 'ok' protects the result. */
  status?: string;
  /** Spill file holding the full output, when shaping/compression made one. */
  spillPath?: string;
  /** Full output length before model-facing truncation, when known. */
  originalChars?: number;
};

export type ClearedToolResult = {
  callId: string;
  tool: string;
  /** Chars removed from the model-visible history. */
  removedChars: number;
  placeholderChars: number;
};

export type ClearToolResultsOptions = {
  /** Context budget the threshold is a fraction of (tokens, chars/4). */
  limitTokens: number;
  /** Fraction of the limit that triggers clearing. Default 0.7. */
  threshold?: number;
  /** Most recent tool results always kept verbatim. Default 6. */
  keepRecentToolMessages?: number;
  /** Results at or below this size are never cleared. Default 1000. */
  minClearChars?: number;
  /** Extra call ids that must survive (approval context etc.). */
  protectedCallIds?: ReadonlySet<string>;
  /**
   * Per-call metadata from the harness ledger. Merged over what can be
   * derived from assistant `tool_calls` in the message list itself
   * (tool name + arguments); status/spill only exist here.
   */
  callInfo?: ReadonlyMap<string, ToolCallInfo>;
};

export type ClearToolResultsResult = {
  messages: Message[];
  cleared: ClearedToolResult[];
  tokensBefore: number;
  tokensAfter: number;
  charsBefore: number;
  charsAfter: number;
};

/** Token estimate for a message list (chars/4 heuristic, same as the context budget). */
export function estimateMessageTokens(messages: Message[]): number {
  let total = 0;
  for (const message of messages) {
    const text = typeof message.content === 'string' ? message.content : JSON.stringify(message.content);
    total += estimateTokens(text);
    if (message.tool_calls?.length) total += estimateTokens(JSON.stringify(message.tool_calls));
  }
  return total;
}

function messageChars(messages: Message[]): number {
  let total = 0;
  for (const message of messages) {
    total += typeof message.content === 'string' ? message.content.length : JSON.stringify(message.content).length;
    if (message.tool_calls?.length) total += JSON.stringify(message.tool_calls).length;
  }
  return total;
}

/**
 * Argument summary for a placeholder: only identifying fields (path,
 * pattern, command, …), never payload fields like `content`/`old_text`
 * — those are the bulk clearing exists to remove, and echoing them into
 * the placeholder would defeat it. Unknown shapes degrade to the key
 * list, so the placeholder still says what kind of call it was.
 */
const SUMMARY_KEYS = ['path', 'pattern', 'query', 'url', 'name', 'command', 'offset', 'limit', 'cwd'] as const;

export function summarizeToolArgs(tool: string, args: unknown): string {
  if (!args || typeof args !== 'object') return '';
  const record = args as Record<string, unknown>;
  const parts: string[] = [];
  for (const key of SUMMARY_KEYS) {
    const value = record[key];
    if (typeof value === 'string' && value.length > 0) {
      parts.push(`${key}=${JSON.stringify(value.length > 100 ? `${value.slice(0, 97)}…` : value)}`);
    } else if (typeof value === 'number') {
      parts.push(`${key}=${value}`);
    }
  }
  if (tool === 'run_command' && Array.isArray(record.args)) {
    const argv = record.args.filter((arg): arg is string => typeof arg === 'string');
    if (argv.length > 0) parts.push(`args=${JSON.stringify(argv.join(' ').slice(0, 100))}`);
  }
  if (parts.length > 0) return parts.join(', ');
  const keys = Object.keys(record);
  return keys.length > 0 ? `args: ${keys.slice(0, 6).join(', ')}` : '';
}

/** How the model gets the cleared content back, per tool family. */
function rereadInstruction(info: ToolCallInfo & { tool: string }): string {
  if (info.spillPath) {
    return `the full output is saved at ${info.spillPath} — read it with read_file (offset/limit) if you need it again`;
  }
  const args = (info.args ?? {}) as Record<string, unknown>;
  const path = typeof args.path === 'string' ? args.path : undefined;
  switch (info.tool) {
    case 'read_file':
      return path
        ? `re-read it with read_file(path=${JSON.stringify(path)}) — a narrow offset/limit range if you only need part of it`
        : 're-read the file with read_file if you need its exact content again';
    case 'list_dir':
      return path
        ? `list it again with list_dir(path=${JSON.stringify(path)}) if you need the entries`
        : 'list the directory again with list_dir if you need the entries';
    case 'run_command':
      return 're-run the command only if you need its output again (it may have side effects — prefer working from your notes)';
    case 'write_file':
    case 'edit_file':
    case 'edit_search_replace':
      return path
        ? `the change was already applied to ${path} — read_file it if you need to verify the current content`
        : 'the change was already applied — read_file the target if you need to verify it';
    default:
      if (/search|grep|find/.test(info.tool)) return `re-run ${info.tool} with the same arguments if you need the matches again`;
      return `call ${info.tool} again with the same arguments if you need the result again`;
  }
}

export function clearedPlaceholder(info: ToolCallInfo & { tool: string }, removedChars: number): string {
  const summary = summarizeToolArgs(info.tool, info.args);
  const call = summary ? `${info.tool}(${summary})` : info.tool;
  const full = info.originalChars !== undefined && info.originalChars > removedChars
    ? ` (full output ${info.originalChars.toLocaleString('en-US')} chars)`
    : '';
  return `${CLEARED_TOOL_OUTPUT_PREFIX} ${call} — ${removedChars.toLocaleString('en-US')} chars removed from the model-visible history${full}; the full output is preserved in the task event log. To get it back: ${rereadInstruction(info)}.]`;
}

/** Tool name + args per call id, derived from assistant messages in the list. */
function deriveCallInfo(messages: Message[]): Map<string, ToolCallInfo> {
  const info = new Map<string, ToolCallInfo>();
  for (const message of messages) {
    if (message.role !== 'assistant' || !message.tool_calls?.length) continue;
    for (const call of message.tool_calls) {
      let args: unknown;
      try {
        args = JSON.parse(call.function.arguments);
      } catch {
        args = undefined;
      }
      info.set(call.id, { tool: call.function.name, args });
    }
  }
  return info;
}

/**
 * Replace old, large tool-result contents with placeholders until the
 * estimate fits `threshold × limitTokens` (or no clearable candidate
 * remains — the context manager's compact pass is the next valve).
 * Returns the input list untouched (same reference) when under the
 * threshold or when nothing is clearable.
 */
export function clearToolResults(messages: Message[], options: ClearToolResultsOptions): ClearToolResultsResult {
  const tokensBefore = estimateMessageTokens(messages);
  const charsBefore = messageChars(messages);
  const unchanged: ClearToolResultsResult = {
    messages,
    cleared: [],
    tokensBefore,
    tokensAfter: tokensBefore,
    charsBefore,
    charsAfter: charsBefore,
  };
  const limit = options.limitTokens;
  if (!Number.isFinite(limit) || limit <= 0) return unchanged;
  const threshold = options.threshold ?? CLEAR_THRESHOLD;
  const target = limit * threshold;
  if (tokensBefore <= target) return unchanged;

  const keepRecent = options.keepRecentToolMessages ?? CLEAR_KEEP_RECENT_TOOL_MESSAGES;
  const minChars = options.minClearChars ?? CLEAR_MIN_CHARS;
  const derived = deriveCallInfo(messages);
  const infoFor = (callId: string | undefined): ToolCallInfo & { tool: string } => {
    const fromList = callId ? derived.get(callId) : undefined;
    const fromLedger = callId ? options.callInfo?.get(callId) : undefined;
    return {
      tool: fromLedger?.tool ?? fromList?.tool ?? 'tool',
      args: fromLedger?.args ?? fromList?.args,
      status: fromLedger?.status,
      spillPath: fromLedger?.spillPath,
      originalChars: fromLedger?.originalChars,
    };
  };

  const toolIndexes = messages
    .map((message, index) => (message.role === 'tool' ? index : -1))
    .filter((index) => index >= 0);

  const next = [...messages];
  const cleared: ClearedToolResult[] = [];
  let tokens = tokensBefore;
  // Two passes. Pass 1 honours keepRecent and stops at the threshold.
  // Pass 2 only runs when the estimate is still over the HARD limit
  // (keepRecent alone can exceed a small budget): the recent window
  // shrinks to the last 2 results, because a placeholder for an older
  // recent read beats compact dropping whole units — including error
  // units clearing exists to protect. Error/ask_user/small results
  // stay protected in both passes.
  const passes: Array<{ keep: number; targetTokens: number }> = [
    { keep: keepRecent, targetTokens: target },
    ...(keepRecent > 2 ? [{ keep: 2, targetTokens: limit }] : []),
  ];
  for (const pass of passes) {
    if (tokens <= pass.targetTokens) break;
    const recent = new Set(pass.keep > 0 ? toolIndexes.slice(-pass.keep) : []);
    for (const index of toolIndexes) {
    if (tokens <= pass.targetTokens) break;
    if (recent.has(index)) continue;
    const message = next[index]!;
    if (typeof message.content !== 'string') continue;
    if (message.content.length <= minChars) continue;
    if (isClearedToolOutput(message.content)) continue;
    const callId = message.tool_call_id ?? '';
    if (callId && options.protectedCallIds?.has(callId)) continue;
    const info = infoFor(callId || undefined);
    if (info.tool === 'ask_user') continue;
    if (info.status !== undefined && info.status !== 'ok') continue;
    const placeholder = clearedPlaceholder(info, message.content.length);
    if (placeholder.length >= message.content.length) continue;
    tokens -= estimateTokens(message.content) - estimateTokens(placeholder);
    cleared.push({
      callId,
      tool: info.tool,
      removedChars: message.content.length,
      placeholderChars: placeholder.length,
    });
    next[index] = { ...message, content: placeholder };
    }
  }
  if (cleared.length === 0) return unchanged;
  return {
    messages: next,
    cleared,
    tokensBefore,
    tokensAfter: estimateMessageTokens(next),
    charsBefore,
    charsAfter: messageChars(next),
  };
}

/**
 * Clearing already present in a built request: placeholder count plus
 * the removed-char total the placeholders themselves state. This is how
 * the loop meters clearing the context manager applied upstream, where
 * the pre-clearing list is no longer visible.
 */
export function clearedStatsInMessages(messages: Message[]): { count: number; removedChars: number } {
  let count = 0;
  let removedChars = 0;
  for (const message of messages) {
    if (message.role !== 'tool' || !isClearedToolOutput(message.content)) continue;
    count++;
    const match = typeof message.content === 'string'
      ? message.content.match(/— ([\d,]+) chars removed/)
      : null;
    if (match) removedChars += Number(match[1]!.replace(/,/g, ''));
  }
  return { count, removedChars };
}
