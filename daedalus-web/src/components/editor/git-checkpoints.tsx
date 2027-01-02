import { useCallback, useEffect, useState } from 'react'
import { Badge } from '../ui/badge'
import { Button } from '../ui/button'
import { api, type GitCheckpointInfo } from '../../api/client'
import { useDaedalusStore } from '../../state/taskStore'

type Scope = 'file' | 'task' | 'workspace'

/**
 * Git checkpoints (hidden refs refs/daedalus/checkpoints/*, Fase 4.1)
 * in the Web UI — previously CLI-only (UAT E22). Create snapshots the
 * working tree; restore is destructive, so it is two-step armed with
 * an explicit scope (file / task / workspace) and the server also
 * requires confirm:true and refuses while the kill switch is engaged.
 */
export function GitCheckpoints({ taskId }: { taskId: string | null }) {
  const root = useDaedalusStore((state) => state.workspace.root)
  const revision = useDaedalusStore((state) => state.workspaceRevision)
  const bumpWorkspaceRevision = useDaedalusStore((state) => state.bumpWorkspaceRevision)
  const [items, setItems] = useState<GitCheckpointInfo[]>([])
  const [note, setNote] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [armed, setArmed] = useState<string | null>(null)
  const [scope, setScope] = useState<Scope>('workspace')
  const [filePath, setFilePath] = useState('')

  const refresh = useCallback(async () => {
    if (!root) return
    try {
      const value = await api.gitCheckpoints(root)
      setItems(value.checkpoints)
    } catch {
      setItems([])
    }
  }, [root])

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- effect fetches external data (checkpoint list) and stores the result
    void refresh()
  }, [refresh, revision])

  if (!root) return null
  const effectiveTaskId = taskId ?? 'manual'

  const create = async (): Promise<void> => {
    setBusy(true)
    setNote(null)
    try {
      const { checkpoint } = await api.createGitCheckpoint(root, effectiveTaskId, 'web-ui')
      setNote(`checkpoint created: ${checkpoint.id}`)
      await refresh()
    } catch (error) {
      setNote(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
    }
  }

  const restore = async (item: GitCheckpointInfo): Promise<void> => {
    setBusy(true)
    setNote(null)
    try {
      const outcome = await api.restoreGitCheckpoint(root, {
        task_id: item.taskId,
        checkpoint_id: item.id,
        scope,
        ...(scope === 'file' ? { path: filePath.trim() } : {}),
        confirm: true,
      })
      setNote(`restored (${scope}): ${outcome.restored.length} restored, ${outcome.deleted.length} deleted`)
      bumpWorkspaceRevision()
      await refresh()
    } catch (error) {
      setNote(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy(false)
      setArmed(null)
    }
  }

  return (
    <div className="border-t border-line pt-2" data-testid="git-checkpoints">
      <div className="mb-1 flex items-center gap-1.5">
        <p className="text-xs uppercase tracking-wider text-muted">git checkpoints</p>
        <Badge tone="neutral">{items.length}</Badge>
        <span className="ml-auto">
          <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void create()} data-testid="git-checkpoint-create">
            create checkpoint
          </Button>
        </span>
      </div>
      <div className="mb-1 flex flex-wrap items-center gap-1 text-xs">
        <label className="text-muted" htmlFor="git-checkpoint-scope">restore scope</label>
        <select
          id="git-checkpoint-scope"
          data-testid="git-checkpoint-scope"
          className="h-6 rounded border border-line bg-surface px-1 text-xs"
          value={scope}
          onChange={(e) => setScope(e.target.value as Scope)}
        >
          <option value="file">file</option>
          <option value="task">task</option>
          <option value="workspace">workspace</option>
        </select>
        {scope === 'file' ? (
          <input
            data-testid="git-checkpoint-file-path"
            className="h-6 min-w-0 flex-1 rounded border border-line bg-surface px-1 text-xs"
            placeholder="path/to/file"
            value={filePath}
            onChange={(e) => setFilePath(e.target.value)}
          />
        ) : null}
      </div>
      {items.length === 0 ? (
        <p className="text-xs text-muted">No git checkpoints yet. Create one to snapshot the working tree (hidden ref, HEAD untouched).</p>
      ) : (
        <ul className="flex flex-col gap-0.5">
          {[...items].reverse().map((item) => (
            <li key={item.ref} className="flex items-center gap-1.5 text-xs" data-testid="git-checkpoint-item">
              <span className="min-w-0 flex-1 truncate text-foreground" title={item.ref}>
                {item.id} <span className="text-muted">({item.taskId})</span>
              </span>
              {armed === item.ref ? (
                <span className="flex items-center gap-1">
                  <span className="text-warning">restore {scope}?</span>
                  <Button type="button" variant="outline" size="sm" disabled={busy || (scope === 'file' && !filePath.trim())} onClick={() => void restore(item)} data-testid="git-checkpoint-restore-confirm">
                    confirm
                  </Button>
                  <Button type="button" variant="ghost" size="sm" onClick={() => setArmed(null)}>
                    keep
                  </Button>
                </span>
              ) : (
                <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => setArmed(item.ref)} data-testid="git-checkpoint-restore">
                  restore
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      {note ? (
        <p className="mt-1 text-xs text-muted" data-testid="git-checkpoint-note" role="status">
          {note}
        </p>
      ) : null}
    </div>
  )
}
