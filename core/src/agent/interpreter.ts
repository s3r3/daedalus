import { randomUUID } from 'node:crypto';
import type { TaskSpec } from '../contracts.ts';

/**
 * Task Interpreter: natural language -> structured TaskSpec.
 * Extracted done-criteria become lines like "done: <text>"; remaining prose stays in goal.
 */
export async function interpretTask(input: string, options: Partial<Omit<TaskSpec, 'goal'>> = {}): Promise<TaskSpec> {
  const lines = input.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length > 0);
  const doneCriteria = [...(options.done_criteria ?? [])];
  const constraints = [...(options.constraints ?? [])];
  const goalLines: string[] = [];
  const labeled = (line: string, labels: string[]): string | undefined => {
    const lower = line.toLowerCase();
    for (const label of labels) {
      if (!lower.startsWith(label)) continue;
      let i = label.length;
      while (i < line.length && /\s/.test(line[i]!)) i += 1;
      if (line[i] !== ':') continue;
      const value = line.slice(i + 1).trim();
      if (value) return value;
    }
    return undefined;
  };
  for (const line of lines) {
    const done = labeled(line, ['done']);
    if (done) { doneCriteria.push(done); continue; }
    const constraint = labeled(line, ['constraint', 'must']);
    if (constraint) { constraints.push(constraint); continue; }
    goalLines.push(line);
  }
  const goal = goalLines.join('\n') || input.trim();
  return {
    id: options.id ?? randomUUID(),
    goal,
    repo_path: options.repo_path ?? process.cwd(),
    constraints,
    done_criteria: doneCriteria,
    created_at: options.created_at ?? new Date().toISOString(),
    mode: options.mode,
    domain: options.domain,
    parent_task_id: options.parent_task_id,
    plan_task_id: options.plan_task_id,
    attachments: options.attachments,
    provider_id: options.provider_id,
    model: options.model,
    models: options.models,
    model_strategy: options.model_strategy,
    thinking: options.thinking,
    title: options.title,
    rules_files: options.rules_files,
    agent: options.agent,
  };
}