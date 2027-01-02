import { afterEach, describe, expect, test } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { request as httpRequest } from 'node:http'
import { EventBus, TaskStore } from '@daedalus/core'
import { createApp, createContext } from '../src/app.ts'

let server: ReturnType<typeof createApp> | undefined
let tmp: string | undefined

afterEach(async () => {
  if (server) await new Promise<void>((resolve) => server?.close(() => resolve()))
  server = undefined
  if (tmp) rmSync(tmp, { recursive: true, force: true })
  tmp = undefined
})

describe('git checkpoint Web API (UAT E22)', () => {
  test('create/list/restore file+workspace scopes; confirm and kill switch guard restore', async () => {
    tmp = mkdtempSync(join(tmpdir(), 'daedalus-gitcp-'))
    const ws = join(tmp, 'ws')
    execFileSync('mkdir', ['-p', ws])
    writeFileSync(join(ws, 'a.txt'), 'ORIGINAL\n')
    execFileSync('git', ['init', '-q'], { cwd: ws })
    execFileSync('git', ['add', '-A'], { cwd: ws })
    execFileSync('git', ['-c', 'user.email=t@local', '-c', 'user.name=T', 'commit', '-qm', 'seed'], { cwd: ws })

    const ctx = createContext({ store: new TaskStore(join(tmp, 'state')), bus: new EventBus(), cwd: ws })
    server = createApp(ctx)
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const base = `http://127.0.0.1:${port}`
    const auth = { authorization: `Bearer ${ctx.daemonToken}`, 'content-type': 'application/json' }
    const req = async (method: string, path: string, body?: unknown) => {
      const res = await fetch(new URL(path, base), { method, headers: auth, ...(body ? { body: JSON.stringify(body) } : {}) })
      return { status: res.status, body: (await res.json()) as Record<string, unknown> }
    }

    // No token: refused by the global auth middleware.
    // Raw http: the test setup fetch wrapper bootstraps a token.
    const unauthStatus = await new Promise<number>((resolvePromise, rejectPromise) => {
      const r = httpRequest(new URL(`/git-checkpoints?root=${encodeURIComponent(ws)}`, base), { headers: { accept: 'application/json' } }, (res) => {
        res.resume()
        res.on('end', () => resolvePromise(res.statusCode ?? 0))
      })
      r.on('error', rejectPromise)
      r.end()
    })
    expect(unauthStatus).toBe(401)

    const created = await req('POST', '/git-checkpoints', { root: ws, task_id: 'manual', label: 'test' })
    expect(created.status).toBe(201)
    const checkpoint = created.body.checkpoint as { id: string; taskId: string; ref: string }
    expect(checkpoint.ref).toContain('refs/daedalus/checkpoints/manual/')

    const listed = await req('GET', `/git-checkpoints?root=${encodeURIComponent(ws)}`)
    expect(listed.status).toBe(200)
    expect(listed.body.count).toBe(1)

    // Mutate + add a file, then restore without confirm: refused.
    writeFileSync(join(ws, 'a.txt'), 'CHANGED\n')
    writeFileSync(join(ws, 'new.txt'), 'new\n')
    const noConfirm = await req('POST', '/git-checkpoints/restore', { root: ws, task_id: 'manual', checkpoint_id: checkpoint.id, scope: 'workspace' })
    expect(noConfirm.status).toBe(400)
    expect(noConfirm.body.error).toBe('confirm_required')
    expect(readFileSync(join(ws, 'a.txt'), 'utf8')).toBe('CHANGED\n')

    // File scope restores only a.txt; new.txt stays.
    const fileRestore = await req('POST', '/git-checkpoints/restore', { root: ws, task_id: 'manual', checkpoint_id: checkpoint.id, scope: 'file', path: 'a.txt', confirm: true })
    expect(fileRestore.status).toBe(200)
    expect(readFileSync(join(ws, 'a.txt'), 'utf8')).toBe('ORIGINAL\n')
    expect(existsSync(join(ws, 'new.txt'))).toBe(true)

    // Kill switch engaged: restore refused.
    await req('POST', '/kill-switch', { engaged: true, reason: 'test' })
    const refused = await req('POST', '/git-checkpoints/restore', { root: ws, task_id: 'manual', checkpoint_id: checkpoint.id, scope: 'workspace', confirm: true })
    expect(refused.status).toBe(409)
    expect(refused.body.error).toBe('kill_switch_engaged')
    await req('POST', '/kill-switch', { engaged: false })

    // Workspace scope rewinds everything (new.txt deleted).
    writeFileSync(join(ws, 'a.txt'), 'CHANGED AGAIN\n')
    const wsRestore = await req('POST', '/git-checkpoints/restore', { root: ws, task_id: 'manual', checkpoint_id: checkpoint.id, scope: 'workspace', confirm: true })
    expect(wsRestore.status).toBe(200)
    expect(readFileSync(join(ws, 'a.txt'), 'utf8')).toBe('ORIGINAL\n')
    expect(existsSync(join(ws, 'new.txt'))).toBe(false)

    // Task scope with unknown task: named 404.
    const taskRestore = await req('POST', '/git-checkpoints/restore', { root: ws, task_id: 'nope', checkpoint_id: checkpoint.id, scope: 'task', confirm: true })
    expect(taskRestore.status).toBe(404)
  })
})
