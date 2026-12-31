import { runSandboxedCapture } from '../sandboxed-exec.ts';
import type { Message } from '../providers/llm/types.ts';
import type { LLMProvider } from '../providers/index.ts';

/**
 * Code review (the `/review` slash command): a one-shot, read-only pass
 * over a diff. No tool registry is built and no loop runs — the configured
 * provider answers a single review prompt built from the diff and the
 * project rules, and its Markdown findings are printed as-is. All review
 * prompts flow through here so every surface (CLI, Web) gets the same
 * behaviour and the same diff caps.
 */

export const MAX_REVIEW_DIFF_CHARS = 40_000;

export type ReviewFinding = {
  severity: 'high' | 'medium' | 'low';
  file: string;
  line?: number;
  message: string;
};

export type ReviewResult = {
  findings: ReviewFinding[];
  /** The model's raw Markdown, for surfaces that render it directly. */
  raw: string;
  source: 'task-diff' | 'unstaged' | 'provided';
  truncated: boolean;
};

/** Tools the reviewer may conceptually use — all read-only; exported for tests. */
export const REVIEW_READ_ONLY_TOOLS = ['read_file', 'read_skill', 'lsp_diagnostics'] as const;

/** `git diff` of the unstaged changes in a workspace ('' when clean or not a repo). */
export async function unstagedDiff(workspaceRoot: string): Promise<string> {
  try {
    const result = await runSandboxedCapture('git', ['diff', '--no-color'], {
      workspaceRoot, cwd: workspaceRoot, timeoutMs: 30_000,
    });
    return result.code === 0 ? result.stdout : '';
  } catch {
    return '';
  }
}

export function buildReviewMessages(options: {
  diff: string;
  rulesText?: string;
  truncated: boolean;
}): Message[] {
  const rules = options.rulesText?.trim()
    ? `\nProject rules (the review must flag violations of these):\n${options.rulesText.trim()}\n`
    : '';
  const prompt = [
    'You are a senior code reviewer. Review the following unified diff.',
    rules,
    'Report only real problems: correctness bugs, security issues, data-loss risks, and clear violations of the project rules above. Do not comment on formatting, naming taste, or speculative improvements.',
    '',
    'Reply with a Markdown list. Each finding is one list item in exactly this shape:',
    '- **[severity] path/to/file:line** — message',
    "where severity is one of high, medium, low; the line number is the diff hunk's new-side line when you can tell.",
    'If the diff has no real problems, reply with exactly: No findings.',
    options.truncated ? `\nNote: the diff was truncated at ${MAX_REVIEW_DIFF_CHARS} characters; review what is shown.` : '',
    '',
    '```diff',
    options.diff.slice(0, MAX_REVIEW_DIFF_CHARS),
    '```',
  ].join('\n');
  return [
    { role: 'system', content: 'You review code diffs read-only. You never edit files and never run commands.' },
    { role: 'user', content: prompt },
  ];
}

/** Parse the structured finding lines out of the model's Markdown reply. */
export function parseReviewFindings(raw: string): ReviewFinding[] {
  const findings: ReviewFinding[] = [];
  for (const rawLine of raw.split('\n')) {
    const line = rawLine.trim();
    // Manual scan of `- **[severity] file:line** — message`: the previous
    // single regex had adjacent unbounded quantifiers CodeQL proved
    // polynomial on model-controlled text.
    if (!(line.startsWith('- ') || line.startsWith('* '))) continue;
    const open = line.indexOf('**[', 2);
    if (open < 0 || line.slice(2, open).trim() !== '') continue;
    const sevEnd = line.indexOf(']', open + 3);
    if (sevEnd < 0) continue;
    const severity = line.slice(open + 3, sevEnd).toLowerCase();
    if (severity !== 'high' && severity !== 'medium' && severity !== 'low') continue;
    const close = line.indexOf('**', sevEnd + 1);
    if (close < 0) continue;
    let filePart = line.slice(sevEnd + 1, close).trim();
    if (!filePart || filePart.includes('*')) continue;
    let lineNo: number | undefined;
    const colon = filePart.lastIndexOf(':');
    if (colon > 0 && /^\d{1,9}$/.test(filePart.slice(colon + 1))) {
      lineNo = Number(filePart.slice(colon + 1));
      filePart = filePart.slice(0, colon).trim();
    }
    if (!filePart || filePart.includes(':')) continue;
    const rest = line.slice(close + 2).trimStart();
    if (!rest.startsWith('—') && !rest.startsWith('–') && !rest.startsWith('-')) continue;
    const message = rest.slice(1).trim();
    if (!message) continue;
    findings.push({
      severity: severity as ReviewFinding['severity'],
      file: filePart,
      ...(lineNo !== undefined ? { line: lineNo } : {}),
      message,
    });
  }
  return findings;
}

function messageText(content: Message['content']): string {
  if (typeof content === 'string') return content;
  return content.map((block) => (block.type === 'text' ? block.text : '')).join('');
}

/**
 * Run one read-only review pass: cap the diff, ask the provider once, and
 * parse the structured findings. Never mutates anything. The provider is
 * pre-bound to its model by the caller (settings or provider registry).
 */
export async function reviewDiff(options: {
  provider: LLMProvider;
  diff: string;
  rulesText?: string;
  source: ReviewResult['source'];
}): Promise<ReviewResult> {
  const truncated = options.diff.length > MAX_REVIEW_DIFF_CHARS;
  const messages = buildReviewMessages({ diff: options.diff, rulesText: options.rulesText, truncated });
  const response = await options.provider.chat(messages);
  const raw = messageText(response.message.content).trim();
  return { findings: parseReviewFindings(raw), raw, source: options.source, truncated };
}
