import { describe, expect, test } from 'vitest'
import { pickRestoreTask } from './restore-task'
import type { TaskSummary } from '../api/types'

function task(patch: Partial<TaskSummary>): TaskSummary {
  return {
    id: 't1',
    status: 'running',
    event_count: 1,
    last_seq: 1,
    last_event: null,
    updated_at: '2027-01-02T13:00:00Z',
    running: false,
    ...patch,
  }
}

describe('pickRestoreTask (refresh mid-task, UAT F25)', () => {
  test('reattaches to the running task of the active conversation', () => {
    const tasks = [
      task({ id: 'old', conversation_id: 'c1', running: false, updated_at: '2027-01-02T12:00:00Z' }),
      task({ id: 'live', conversation_id: 'c1', running: true }),
      task({ id: 'other', conversation_id: 'c2', running: true, updated_at: '2027-01-02T14:00:00Z' }),
    ]
    expect(pickRestoreTask(tasks, 'c1', '/ws')?.id).toBe('live')
  })

  test('a task that completed during reload still restores (newest of conversation)', () => {
    const tasks = [
      task({ id: 'older', conversation_id: 'c1', updated_at: '2027-01-02T12:00:00Z' }),
      task({ id: 'just-done', conversation_id: 'c1', status: 'done', updated_at: '2027-01-02T13:30:00Z' }),
    ]
    expect(pickRestoreTask(tasks, 'c1', '/ws')?.id).toBe('just-done')
  })

  test('without a conversation match only a running workspace task is adopted', () => {
    const tasks = [
      task({ id: 'finished-elsewhere', repo_path: '/other', status: 'done' }),
      task({ id: 'running-here', repo_path: '/ws', running: true }),
    ]
    expect(pickRestoreTask(tasks, null, '/ws')?.id).toBe('running-here')
    expect(pickRestoreTask(tasks, 'nope', '/ws')?.id).toBe('running-here')
  })

  test('nothing running and no conversation task: restore nothing (honest idle)', () => {
    expect(pickRestoreTask([task({ id: 'x', repo_path: '/ws', status: 'done' })], null, '/ws')).toBeUndefined()
    expect(pickRestoreTask([], 'c1', '/ws')).toBeUndefined()
  })
})
