import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { App } from './App'
import { Composer } from './components/composer/composer'
import { ExtensionsPanel } from './components/settings/extensions-panel'
import { WorkspacePanel } from './components/workspace/workspace-panel'
import { useDaedalusStore } from './state/taskStore'
import { workspaceDisplayName } from './lib/display-path'

vi.mock('./api/useEventStream', () => ({ useEventStream: () => undefined }))
vi.mock('./components/editor/monaco-editor', () => ({
  MonacoEditor: () => <div data-testid="monaco-stub" />,
}))
vi.mock('./api/client', () => ({
  api: {
    settings: async () => ({
      session: { mode: 'auto', autoApprove: true, thinkingLevel: 'medium' as const, workspaceRoot: '/home/user/project' },
      providers: [],
    }),
    providers: async () => ({ providers: [], presets: [] }),
    models: async () => ({ models: [] }),
    roots: async () => ({ roots: [{ path: '/home/user/project', name: 'project' }], cwd: '/home/user/project' }),
    tree: async () => ({ path: '.', name: '.', isDirectory: true, children: [] }),
    list: async () => ({ items: [] }),
    pins: async () => ({ pins: [] }),
    extensionsStatus: async () => ({
      root: '/home/user/project',
      mcp: [{ name: 'demo', connected: true, toolCount: 2 }],
      skills: [{ name: 'greeter', description: 'Greets', origin: 'workspace', disabled: false }],
      agents: [],
      lsp: [],
      problems: [],
    }),
    listConversations: async () => ({ conversations: [] }),
    getConversation: async () => ({ conversation: null }),
    listTasks: async () => ({ tasks: [] }),
    task: async () => ({ events: [], report: null, running: false }),
    terminals: async () => ({ terminals: [] }),
    files: async () => ({}),
    taskEvents: async () => ({}),
    taskAttachments: async () => ({ attachments: [] }),
    killSwitch: async () => ({ engaged: false }),
    updateSession: async () => ({ session: { mode: 'auto', autoApprove: true, thinkingLevel: 'medium' as const, workspaceRoot: '/home/user/project' } }),
    setMode: async () => ({ session: { mode: 'plan' } }),
  },
}))

describe('approved UI layout (Step 2)', () => {
  beforeEach(() => {
    useDaedalusStore.getState().reset()
    useDaedalusStore.getState().setWorkspace({ root: '/home/user/project' })
  })
  afterEach(() => cleanup())

  test('workspace display name is the folder name, never an absolute path', () => {
    expect(workspaceDisplayName('/home/user/project')).toBe('project')
    expect(workspaceDisplayName('/home/user/project/')).toBe('project')
    expect(workspaceDisplayName('C:\\Users\\farid\\project')).toBe('project')
    expect(workspaceDisplayName('/')).toBe('workspace')
  })

  test('composer mode is a compact Ask/Manual/Auto/Plan segmented control', async () => {
    render(<Composer />)
    const group = screen.getByRole('radiogroup', { name: 'agent mode' })
    for (const mode of ['ask', 'manual', 'auto', 'plan']) {
      expect(screen.getByTestId(`mode-option-${mode}`)).toBeTruthy()
    }
    expect(group.getAttribute('data-mode')).toBe('auto')
    fireEvent.click(screen.getByTestId('mode-option-plan'))
    await waitFor(() => expect(useDaedalusStore.getState().composer.mode).toBe('plan'))
    // Tool rules fold away, in English.
    const rules = screen.getByTestId('composer-tool-rules')
    expect(rules.tagName).toBe('DETAILS')
    expect(rules.textContent).toContain('tool rules')
    expect(screen.getByLabelText('always allow')).toBeTruthy()
    expect(screen.getByLabelText('always ask')).toBeTruthy()
    expect(screen.getByLabelText('never allow')).toBeTruthy()
  })

  test('extensions fold into a Skills/MCP summary until expanded', async () => {
    render(<ExtensionsPanel />)
    const summary = await screen.findByTestId('extensions-summary')
    expect(summary.textContent).toContain('Skills 1 (1 enabled)')
    expect(summary.textContent).toContain('MCP 1/1 connected')
    expect(screen.queryByTestId('extension-skill-entry')).toBeNull()
    fireEvent.click(screen.getByTestId('extensions-toggle'))
    expect(await screen.findByTestId('extension-skill-entry')).toBeTruthy()
  })

  test('workspace panel shows the folder name, not the absolute path', async () => {
    render(<WorkspacePanel />)
    expect((await screen.findByTestId('workspace-name')).textContent).toBe('project')
    expect(screen.getByTestId('workspace-panel').textContent).not.toContain('/home/user/project')
  })

  test('app shell: files left, editor center, chat + task input right', () => {
    const { container } = render(<App />)
    const left = container.querySelector('[data-testid="left-column"]')
    const center = container.querySelector('[data-testid="center-column"]')
    const right = container.querySelector('[data-testid="right-column"]')
    expect(left?.querySelector('[data-testid="workspace-panel"]')).toBeTruthy()
    expect(center?.textContent).toContain('No file open')
    expect(right?.querySelector('[data-testid="chat-panel"]')).toBeTruthy()
    expect(right?.querySelector('[data-testid="composer"]')).toBeTruthy()
    expect(right?.querySelector('[data-testid="composer-input"]')).toBeTruthy()
    // The composer no longer spans the top of the shell.
    expect(container.querySelector('[data-testid="app-shell"] > [data-testid="composer"]')).toBeNull()
  })
})
