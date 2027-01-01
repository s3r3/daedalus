import type { Event, FinalReport } from "@s3r3/core";

/**
 * Fase 3.5 — headless / CI print mode.
 *
 * `daedalus -p "<goal>"` (Claude Code style) and `daedalus run --print`
 * run one task non-interactively: no spinner, no prompts (mutating
 * approvals are denied unless `--yolo`), and stdout carries only the
 * result. `--output-format` selects:
 *   text        final answer text only (default with --print)
 *   json        ONE JSON object (schema_version 1, docs/headless.md)
 *   stream-json NDJSON: every event, then the final result object
 * The legacy `--json` flag is exactly `stream-json`; `--ci` implies
 * stream-json with the historical final line, unchanged.
 *
 * Exit codes (stable): 0 success, 1 failed/error, 2 partial (also usage
 * errors such as an invalid --output-format), 3 stopped, 130 SIGINT.
 */

export type OutputFormat = "text" | "json" | "stream-json";

export const HEADLESS_SCHEMA_VERSION = 1;

export function parseOutputFormat(value: string | undefined): OutputFormat | undefined {
  if (value === undefined) return undefined;
  const normalized = value.trim().toLowerCase();
  if (normalized === "text" || normalized === "json" || normalized === "stream-json") return normalized;
  throw new Error(`--output-format expects text, json, or stream-json, received "${value}"`);
}

/**
 * Rewrite top-level print invocation to the run command:
 *   daedalus -p "<goal>" [run flags]  →  daedalus run "<goal>" --print [run flags]
 *   daedalus --print="<goal>" ...     →  same
 * Anything else is returned untouched.
 */
export function rewritePrintArgs(argv: string[]): string[] {
  const [node, script, first, ...rest] = argv;
  if (first === "-p" || first === "--print") {
    const [goal, ...flags] = rest;
    if (goal === undefined) return argv; // let commander report the missing goal
    return [node!, script!, "run", goal, "--print", ...flags];
  }
  if (first?.startsWith("--print=")) {
    return [node!, script!, "run", first.slice("--print=".length), "--print", ...rest];
  }
  return argv;
}

/** Final answer text: last assistant message, else report evidence head. */
export function finalResultText(events: readonly Event[], report: FinalReport): string {
  let lastAssistantText = "";
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index]!;
    if (event.type !== "MODEL_REQUEST_FINISHED") continue;
    const message = (event.payload as { message?: { content?: unknown } }).message;
    if (typeof message?.content !== "string" || !message.content.trim()) continue;
    const text = message.content.trim();
    // The agent's own completion claim is the answer; later model calls
    // (title/review helpers) must not replace it.
    if (/^done:/i.test(text)) return text.replace(/^done:\s*/i, "");
    if (!lastAssistantText) lastAssistantText = text;
  }
  if (lastAssistantText) return lastAssistantText;
  const doneEvidence = report.evidence.find((line) => /^done:/i.test(line.trim()));
  if (doneEvidence) return doneEvidence.trim().replace(/^done:\s*/i, "");
  const changeEvidence = report.evidence.filter((line) => /^(created|changed|modified|deleted|wrote)\s/i.test(line.trim()));
  if (changeEvidence.length > 0) return changeEvidence.join("\n");
  const evidence = report.evidence.find((line) => line.trim().length > 0);
  return evidence ?? "";
}

export type HeadlessResult = {
  schema_version: typeof HEADLESS_SCHEMA_VERSION;
  type: "result";
  outcome: string;
  exit_code: number;
  result: string;
  task_id: string;
  report: FinalReport;
};

/** The stable `--output-format json` object (docs/headless-result.schema.json). */
export function headlessResultObject(input: {
  outcome: string;
  exitCode: number;
  events: readonly Event[];
  report: FinalReport;
}): HeadlessResult {
  return {
    schema_version: HEADLESS_SCHEMA_VERSION,
    type: "result",
    outcome: input.outcome,
    exit_code: input.exitCode,
    result: finalResultText(input.events, input.report),
    task_id: input.report.task_id,
    report: input.report,
  };
}
