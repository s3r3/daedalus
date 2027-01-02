/**
 * Display name for a workspace root: the folder name only. Absolute local
 * paths are never rendered in the UI (approved layout) — the full path
 * stays in state/API calls and is available via the explicit copy action.
 */
export function workspaceDisplayName(root: string): string {
  const trimmed = root.replace(/[\\/]+$/, '')
  const name = trimmed.split(/[\\/]/).filter(Boolean).at(-1)
  return name ?? 'workspace'
}
