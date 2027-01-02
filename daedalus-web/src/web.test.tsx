import { describe, expect, test } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { render, screen } from '@testing-library/react'
import { getPalette } from '@daedalus/core/palette'
import type { Event } from '@daedalus/core'
import { Badge } from './components/ui/badge'
import { Button } from './components/ui/button'
import { Spinner } from './components/common/spinner'
import { SPINNER_FRAMES } from './theme/motion-tokens'
import { Panel, EmptyState, ErrorState } from './components/common/panel'
import { STATUS_TONE, RESULT_TONE, KIND_TONE, toneForResult } from './components/agent/status-tone'
import { activity, chatTranscript, commands, fileChanges, filterTaskEvents, planSteps, pendingApprovals, toolCalls } from './state/selectors'
import { useDaedalusStore, __flushWorkspaceRevisionBump } from './state/taskStore'

const SRC = join(process.cwd(), 'src')

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const full = join(dir, entry)
    if (/\.(test|spec)\.(ts|tsx)$/.test(entry) || entry === 'setupTests.ts') return []
    if (statSync(full).isDirectory()) return walk(full)
    return /\.(ts|tsx)$/.test(entry) ? [full] : []
  })
}

/** §3.4: colors come from theme tokens only, never from a literal in a component. */
describe('style check (§3.4)', () => {
  const offenders: string[] = []
  for (const file of walk(SRC)) {
    const source = readFileSync(file, 'utf8')
    source.split('\n').forEach((line, i) => {
      if (/#[0-9a-fA-F]{6}\b|\brgba?\(|\bhsla?\(/.test(line)) offenders.push(`${file.split('/').pop()}:${i + 1}`)
    })
  }

  test('no component hardcodes a color literal', () => {
    expect(offenders).toEqual([])
  })

  test('the working gradient has a consumer, not just a declaration', () => {
    // The reference paints the in-flight indicator with the working gradient.
    // The tokens exist in the palette and in index.css, so a rule that never
    // reads them would leave the working state colorless without any test
    // failing — which is exactly the drift this check exists to catch.
    const css = readFileSync(join(SRC, 'index.css'), 'utf8')
    const styles = readFileSync(join(SRC, 'styles/motion.css'), 'utf8')
    for (const alias of ['--color-working-grad-from', '--color-working-grad-to']) {
      expect(css).toContain(`${alias}:`)
      expect(styles).toContain(`var(${alias})`)
    }
  })

  test('index.css declares both themes and mirrors the core palette', () => {
    const css = readFileSync(join(SRC, 'index.css'), 'utf8')
    expect(css).toContain('[data-theme=')

    // Every `--daedalus-<key>` the web reads must resolve to a hex that matches
    // the shared core palette, in both themes. A hex here is the first-paint
    // fallback before applyPaletteVars() runs, so a mismatch would mean the two
    // interfaces paint different colors from the same theme.
    const lightStart = css.indexOf("[data-theme='daedalus-light']")
    const themeBlocks: Array<[('dark' | 'light'), string]> = [
      ['dark', css.slice(0, lightStart)],
      ['light', css.slice(lightStart, css.indexOf('@theme inline'))],
    ]

    for (const [name, block] of themeBlocks) {
      const palette = getPalette(name) as Record<string, string>
      const inBlock = [...block.matchAll(/--daedalus-([A-Za-z]+),\s*(#[0-9a-f]{6})\)/g)]
      expect(inBlock.length).toBeGreaterThan(0)
      for (const [, key, hex] of inBlock) {
        expect(`${key}:${hex}`).toBe(`${key}:${palette[key]}`)
      }
    }
  })

  test('the core palette covers every token the web mirrors', () => {
    const css = readFileSync(join(SRC, 'index.css'), 'utf8')
    const palette = getPalette('dark') as Record<string, string>
    const keys = new Set([...css.matchAll(/--daedalus-([A-Za-z]+)/g)].map((match) => match[1]))
    for (const key of keys) expect(Object.keys(palette)).toContain(key)
  })
})

describe('token-driven primitives', () => {
  test('Badge renders a token tone', () => {
    render(<Badge tone="success">ok</Badge>)
    expect(screen.getByText('ok').className).toContain('border-success')
  })

  test('Button renders a token variant', () => {
    render(<Button variant="danger">deny</Button>)
    expect(screen.getByText('deny').className).toContain('var(--error)')
  })

  test('Spinner is one shared glyph cycle', () => {
    render(<Spinner label="thinking" />)
    expect(SPINNER_FRAMES).toBe('⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏')
    expect(screen.getByRole('status', { name: 'thinking' }).textContent).toBe(SPINNER_FRAMES[0])
  })
})

describe('panels and states', () => {
  test('Panel renders title, action, and body', () => {
    render(
      <Panel title="timeline" action={<span>act</span>}>
        <EmptyState title="nothing yet" hint="run a task" />
      </Panel>,
    )
    expect(screen.getByText('timeline')).toBeTruthy()
    expect(screen.getByText('act')).toBeTruthy()
    expect(screen.getByText('nothing yet')).toBeTruthy()
  })

  test('ErrorState exposes an alert and a retry affordance', () => {
    let retried = 0
    render(<ErrorState title="stream failed" message="socket closed" onRetry={() => retried++} />)
    expect(screen.getByRole('alert')).toBeTruthy()
    screen.getByText('retry').click()
    expect(retried).toBe(1)
  })
})

describe('status tone mapping', () => {
  test('every task status resolves to a tone', () => {
    for (const status of Object.keys(STATUS_TONE) as Array<keyof typeof STATUS_TONE>) {
      expect(STATUS_TONE[status]).toBeTruthy()
    }
    expect(STATUS_TONE['waiting-approval']).toBe('warning')
    expect(STATUS_TONE.done).toBe('success')
    expect(STATUS_TONE.failed).toBe('error')
  })

  test('tool results and timeline kinds map to tones', () => {
    expect(toneForResult('ok')).toBe('success')
    expect(toneForResult('denied')).toBe('warning')
    expect(toneForResult('timeout')).toBe('warning')
    expect(toneForResult('nonsense')).toBe('neutral')
    expect(RESULT_TONE.pass).toBe('success')
    expect(KIND_TONE.validation).toBe('info')
    expect(KIND_TONE.recovery).toBe('warning')
  })
})

const ev = (seq: number, type: string, payload: unknown): Event =>
  ({ seq, task_id: 'task-1', type, payload, ts: seq }) as unknown as Event

describe('selectors derive state from the event log', () => {
  test('plan steps come from PLAN_CREATED', () => {
    const events = [
      ev(1, 'PLAN_CREATED', {
        plan: { id: 'p1', task_id: 'task-1', version: 1, status: 'active', steps: [{ id: 's1', intent: 'inspect', status: 'done', evidence: [] }] },
      }),
    ]
    const steps = planSteps(events)
    expect(steps).toHaveLength(1)
    expect(steps[0].intent).toBe('inspect')
  })

  test('fileChanges keeps the latest event per path', () => {
    const events = [
      ev(1, 'FILE_CHANGED', { call_id: 'c1', path: 'a.ts', tool: 'write_file', operation: 'modified', added: 2, removed: 1, lines: [{ kind: 'add', text: 'x' }], patch: '' }),
      ev(2, 'FILE_CHANGED', { call_id: 'c2', path: 'a.ts', tool: 'edit_file', operation: 'modified', added: 3, removed: 0, lines: [{ kind: 'add', text: 'y' }], patch: '' }),
      ev(3, 'FILE_CHANGED', { call_id: 'c3', path: 'b.ts', tool: 'write_file', operation: 'created', added: 1, removed: 0, lines: [{ kind: 'add', text: 'z' }], patch: '' }),
    ]
    const changes = fileChanges(events)
    expect(changes).toHaveLength(2)
    expect(changes.find((c) => c.path === 'a.ts')?.call_id).toBe('c2')
    expect(changes.find((c) => c.path === 'b.ts')?.operation).toBe('created')
  })

  test('tool calls pair each start with its result', () => {
    const events = [
      ev(1, 'TOOL_CALL_STARTED', { call: { id: 'c1', task_id: 'task-1', tool: 'read_file', args: { path: 'a.ts' } } }),
      ev(2, 'TOOL_CALL_FINISHED', {
        call: { id: 'c1', task_id: 'task-1', tool: 'read_file', args: {} },
        result: { call_id: 'c1', status: 'ok', output: 'contents', truncated: false, meta: {} },
      }),
    ]
    const calls = toolCalls(events)
    expect(calls).toHaveLength(1)
    expect(calls[0].result?.status).toBe('ok')
  })

  test('an approval request stays pending until a decision arrives', () => {
    const key = { taskId: 'task-1', tool: 'write_file', action: 'write' as const, path: 'a.ts' }
    const requested = [ev(1, 'APPROVAL_REQUESTED', { key, policy: 'ask' })]
    expect(pendingApprovals(requested)).toHaveLength(1)

    const decided = [...requested, ev(2, 'APPROVAL_DECIDED', { key, decision: 'grant', remember: false })]
    expect(pendingApprovals(decided)).toHaveLength(0)
  })

  test('background jobs derive a command view and activity lines', () => {
    const events = [
      ev(1, 'JOB_STARTED', { job_id: 'job-1', call_id: 'c1', command: 'npm install', cwd: '/ws/app', background: true }),
      ev(2, 'COMMAND_OUTPUT', { call_id: 'job-1', job_id: 'job-1', chunk: 'added 3 packages\n' }),
      ev(3, 'JOB_FINISHED', { job_id: 'job-1', command: 'npm install', cwd: '/ws/app', state: 'exited', exit_code: 0, killed: false }),
    ]
    const views = commands(events)
    expect(views).toHaveLength(1)
    expect(views[0].command).toContain('npm install')
    expect(views[0].command).toContain('[background job-1]')
    expect(views[0].output).toContain('added 3 packages')
    expect(views[0].status).toBe('ok')
    expect(views[0].exitCode).toBe(0)
    expect(activity(events).some((entry) => entry.title === 'background job job-1 started')).toBe(true)
    expect(activity(events).some((entry) => entry.title === 'background job job-1 exited')).toBe(true)
  })

  test('an empty log yields empty derivations', () => {
    expect(fileChanges([])).toHaveLength(0)
    expect(toolCalls([])).toHaveLength(0)
    expect(pendingApprovals([])).toHaveLength(0)
  })
})

describe('orchestrator parent views (JOB B mirrors + single-path note)', () => {
  const tagged = (seq: number, taskId: string, type: string, payload: unknown): Event =>
    ({ seq, task_id: taskId, type, payload, ts: seq }) as unknown as Event

  test('mirrored child changes appear exactly once in the parent view, originals once in the child view', () => {
    const change = { call_id: 'c1', path: 'a.ts', tool: 'write_file', operation: 'created', added: 4, removed: 0, lines: [{ kind: 'add', text: 'x' }], patch: '' }
    const events = [
      tagged(1, 'parent-1', 'TASK_STARTED', { spec: { id: 'parent-1' } }),
      // The child's original lives in the child's log (task_id = child-1)…
      tagged(7, 'child-1', 'FILE_CHANGED', change),
      // …and core mirrors a tagged copy into the parent's log.
      tagged(2, 'parent-1', 'FILE_CHANGED', { ...change, parent_task_id: 'parent-1', child_task_id: 'child-1', mirrored: true }),
    ]
    const parentChanges = fileChanges(filterTaskEvents(events, 'parent-1'))
    expect(parentChanges).toHaveLength(1)
    expect(parentChanges[0]?.path).toBe('a.ts')
    expect(parentChanges[0]?.mirrored).toBe(true)
    expect(parentChanges[0]?.child_task_id).toBe('child-1')

    const childChanges = fileChanges(filterTaskEvents(events, 'child-1'))
    expect(childChanges).toHaveLength(1)
    expect(childChanges[0]?.mirrored).toBeUndefined()
  })

  test('ORCHESTRATION_SKIPPED is rendered by activity and chat derivations', () => {
    const events = [
      ev(1, 'ORCHESTRATION_SKIPPED', { reason: 'single_path', mode: 'orchestrator', decomposed_children: 3, note: 'one loop' }),
    ]
    expect(activity(events).some((entry) => entry.title.includes('orchestration skipped'))).toBe(true)
    expect(chatTranscript(events).some((entry) => entry.text.includes('orchestration skipped'))).toBe(true)
  })

  test('FILE_CHANGED appends and task completion bump the workspace revision; duplicates and other events do not', () => {
    const store = useDaedalusStore.getState()
    store.reset()
    const before = useDaedalusStore.getState().workspaceRevision
    const change = tagged(1, 'task-1', 'FILE_CHANGED', { call_id: 'c1', path: 'a.ts', tool: 'write_file', operation: 'created', added: 1, removed: 0, lines: [], patch: '' })
    store.appendEvent(change)
    __flushWorkspaceRevisionBump()
    expect(useDaedalusStore.getState().workspaceRevision).toBe(before + 1)
    store.appendEvent(change) // duplicate (task_id, seq) — dropped, no bump
    __flushWorkspaceRevisionBump()
    expect(useDaedalusStore.getState().workspaceRevision).toBe(before + 1)
    store.appendEvent(tagged(2, 'task-1', 'THOUGHT', { text: 'thinking' }))
    __flushWorkspaceRevisionBump()
    expect(useDaedalusStore.getState().workspaceRevision).toBe(before + 1)
    store.appendEvent(tagged(3, 'parent-1', 'FILE_CHANGED', { call_id: 'c2', path: 'b.ts', tool: 'write_file', operation: 'created', added: 1, removed: 0, lines: [], patch: '', parent_task_id: 'parent-1', child_task_id: 'child-1', mirrored: true }))
    __flushWorkspaceRevisionBump()
    expect(useDaedalusStore.getState().workspaceRevision).toBe(before + 2)
    // Terminal safety net: a completed run refreshes the trees once, so
    // artifacts without a per-file event (an exported .pptx) still show.
    store.appendEvent(tagged(4, 'task-1', 'TASK_COMPLETED', { state: {}, outcome: 'success', reason: 'completed' }))
    __flushWorkspaceRevisionBump()
    expect(useDaedalusStore.getState().workspaceRevision).toBe(before + 3)
    useDaedalusStore.getState().reset()
  })
})