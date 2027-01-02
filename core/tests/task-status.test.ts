import { describe, expect, test } from 'vitest';
import { cancelledByFromEvents, deriveTaskStatusLabel, TASK_STATUS_TEXT } from '../src/task-status.ts';

describe('canonical task status labels (Fase 4.2)', () => {
  test('active task blocked on user is waiting-*, not running', () => {
    expect(deriveTaskStatusLabel({ status: 'active', pendingApprovals: 1 })).toBe('waiting-approval');
    expect(deriveTaskStatusLabel({ status: 'running', pendingQuestions: 2 })).toBe('waiting-answer');
    expect(deriveTaskStatusLabel({ status: 'active', paused: true })).toBe('paused');
    expect(deriveTaskStatusLabel({ status: 'active', stalled: true, pendingApprovals: 1 })).toBe('stalled');
    expect(deriveTaskStatusLabel({ status: 'active' })).toBe('running');
  });

  test('user stop is stopped, never failed', () => {
    expect(deriveTaskStatusLabel({ status: 'cancelled' })).toBe('stopped');
    expect(deriveTaskStatusLabel({ status: 'failed', outcome: 'failed', lastError: 'aborted' })).toBe('stopped');
    expect(deriveTaskStatusLabel({ status: 'failed', outcome: 'failed', lastError: 'boom' })).toBe('failed');
    // 'aborted' conflates user Stop with a model `stop:` reply; the
    // recorded cancelled_by decides (live closing verify).
    expect(deriveTaskStatusLabel({ status: 'failed', outcome: 'failed', lastError: 'aborted', cancelledBy: 'user' })).toBe('stopped');
    expect(deriveTaskStatusLabel({ status: 'failed', outcome: 'failed', lastError: 'aborted', cancelledBy: 'model' })).toBe('failed');
    expect(deriveTaskStatusLabel({ status: 'failed', outcome: 'failed', lastError: 'aborted', cancelledBy: 'watchdog' })).toBe('stalled');
    expect(cancelledByFromEvents([{ type: 'TASK_COMPLETED', payload: { cancelled_by: 'model' } }])).toBe('model');
    expect(cancelledByFromEvents([{ type: 'TASK_STARTED', payload: {} }])).toBeUndefined();
  });

  test('terminal outcomes win over stale live counters', () => {
    expect(deriveTaskStatusLabel({ status: 'done', outcome: 'success', pendingApprovals: 3 })).toBe('done');
    expect(deriveTaskStatusLabel({ outcome: 'partial', running: true })).toBe('partial');
    // Runners persist status 'done' with a partial outcome; the more
    // specific outcome must not be masked by the coarse status.
    expect(deriveTaskStatusLabel({ status: 'done', outcome: 'partial' })).toBe('partial');
    expect(deriveTaskStatusLabel({ status: 'done', outcome: 'interrupted' })).toBe('interrupted');
    expect(deriveTaskStatusLabel({ status: 'done', outcome: 'failed' })).toBe('failed');
    expect(deriveTaskStatusLabel({ outcome: 'interrupted' })).toBe('interrupted');
    expect(deriveTaskStatusLabel({})).toBe('idle');
  });

  test('every label has human text', () => {
    for (const text of Object.values(TASK_STATUS_TEXT)) expect(text.length).toBeGreaterThan(0);
    expect(Object.keys(TASK_STATUS_TEXT)).toHaveLength(11);
  });
});
