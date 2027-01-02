import { afterEach, describe, expect, test, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { Event } from '@daedalus/core'
import { useDaedalusStore } from './state/taskStore'
import { ApprovalCard } from './components/approval/approval-card'
import { SettingsDialog } from './components/settings/settings-dialog'
import { DomainSwitch } from './components/layout/domain-switch'
import { buttonVariants } from './components/ui/button'

vi.mock('./api/client', () => ({
  api: {
    approve: vi.fn(async () => ({ success: true })),
    decideApproval: vi.fn(async () => ({ success: true })),
  },
}))

// The dialog wrapper owns the keyboard contract; the panel itself is covered
// by phase85, so stub it with two focusable controls.
vi.mock('./components/settings/settings-panel', () => ({
  SettingsPanel: () => (
    <div>
      <button type="button">first setting</button>
      <button type="button">last setting</button>
    </div>
  ),
}))

afterEach(() => cleanup())

describe('UI/UX UAT G28-G32 regressions', () => {
  test('primary button text uses on-primary (dark text on primary was 3.28:1)', () => {
    expect(buttonVariants({ variant: 'default' })).toContain('bg-primary')
    expect(buttonVariants({ variant: 'default' })).toContain('text-on-primary')
    expect(buttonVariants({ variant: 'default' })).not.toContain('text-surface-base')
  })

  test('inactive domain tabs use foreground-subtle, not muted (3.71:1 on surface)', () => {
    useDaedalusStore.setState({ domain: 'coding' })
    render(<DomainSwitch />)
    expect(screen.getByTestId('domain-slide').className).toContain('text-foreground-subtle')
    expect(screen.getByTestId('domain-coding').className).toContain('text-on-primary')
  })

  test('approval card takes focus when it appears so Enter/Esc work immediately', () => {
    const event = {
      seq: 1,
      task_id: 'task-1',
      ts: new Date().toISOString(),
      type: 'APPROVAL_REQUESTED',
      payload: {
        key: { taskId: 'task-1', tool: 'write_file', action: 'write' },
        policy: 'ask',
        approval: {
          id: 'approval-1',
          key: { taskId: 'task-1', tool: 'write_file', action: 'write' },
          policy: 'ask',
          tool: 'write_file',
          preview: { kind: 'write', path: 'a.txt', content: 'hi' },
          requestedBy: { taskId: 'task-1' },
          createdAt: new Date().toISOString(),
        },
      },
    } as Event
    useDaedalusStore.setState({ taskId: 'task-1', events: [event] })
    render(<ApprovalCard />)
    expect(document.activeElement).toBe(screen.getByTestId('approval-card'))
  })

  test('settings dialog focuses inside, traps Tab, and restores focus on close', () => {
    const opener = document.createElement('button')
    opener.textContent = 'open settings'
    document.body.appendChild(opener)
    opener.focus()
    useDaedalusStore.getState().setSettingsOpen(true)
    const { unmount } = render(<SettingsDialog />)
    const first = screen.getByText('first setting')
    const last = screen.getByText('last setting')
    expect(document.activeElement).toBe(first)
    // Tab from the last control wraps to the first instead of escaping.
    last.focus()
    fireEvent.keyDown(window, { key: 'Tab' })
    expect(document.activeElement).toBe(first)
    // Shift+Tab from the first wraps to the last.
    fireEvent.keyDown(window, { key: 'Tab', shiftKey: true })
    expect(document.activeElement).toBe(last)
    unmount()
    expect(document.activeElement).toBe(opener)
    opener.remove()
  })
})
