import type { TaskSummary } from '../api/types'

/**
 * Pick the task a page (re)load should reattach to, so refreshing
 * mid-task does not strand the UI on a false "idle" while the task
 * keeps running (or finishes) on the server (UI/UX UAT F25).
 *
 * The active conversation's tasks win: a running one first (that is
 * the refresh-mid-task case), otherwise its newest task, so a task
 * that completed during the reload still shows its real outcome.
 * Without a conversation match, only a running task in the current
 * workspace is adopted — never an old finished task from elsewhere.
 * Returns undefined when there is nothing honest to restore.
 */
export function pickRestoreTask(
  tasks: TaskSummary[],
  conversationId: string | null | undefined,
  workspaceRoot: string,
): TaskSummary | undefined {
  const byNewest = [...tasks].sort((a, b) =>
    String(b.updated_at ?? b.created_at ?? '').localeCompare(String(a.updated_at ?? a.created_at ?? '')),
  )
  if (conversationId) {
    const own = byNewest.filter((task) => task.conversation_id === conversationId)
    if (own.length > 0) return own.find((task) => task.running) ?? own[0]
  }
  if (workspaceRoot) {
    return byNewest.find((task) => task.running && task.repo_path === workspaceRoot)
  }
  return undefined
}
