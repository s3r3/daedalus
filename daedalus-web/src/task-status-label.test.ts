import { describe, expect, test } from 'vitest'
import type { Event } from '@daedalus/core'
import { taskStatus } from './state/selectors'

let seq = 0
function ev(type: string, payload: unknown): Event {
  seq += 1
  return { seq, task_id: 'task-1', ts: new Date().toISOString(), type, payload } as Event
}

describe('taskStatus labels (closing Step 4)', () => {
  test('repetition-stalled completion reads stalled, not failed/partial', () => {
    const events = [
      ev('TASK_STARTED', {}),
      ev('TASK_STALLED', { reason: 'repetition_stalled' }),
      ev('TASK_COMPLETED', { outcome: 'failed', reason: 'repetition_stalled' }),
    ]
    expect(taskStatus(events, 0, 0)).toBe('stalled')
  })

  test('watchdog TASK_STALLED while running reads stalled', () => {
    expect(taskStatus([ev('TASK_STARTED', {}), ev('TASK_STALLED', {})], 0, 0)).toBe('stalled')
  })

  test('waiting labels still win over running', () => {
    expect(taskStatus([ev('TASK_STARTED', {})], 1, 0)).toBe('waiting-approval')
    expect(taskStatus([ev('TASK_STARTED', {})], 0, 1)).toBe('waiting-answer')
    expect(taskStatus([ev('TASK_STARTED', {})], 0, 0)).toBe('running')
  })
})
