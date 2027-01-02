import { afterEach, describe, expect, test } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { EventBus, TaskStore } from '@daedalus/core'
import { createApp, createContext } from '../src/app.ts'
import { request as httpRequest } from 'node:http'

// Raw http: the setup-auth fetch wrapper bootstraps a token and would mask an auth hole.
function raw(base: string, method: string, path: string, headers: Record<string, string> = {}, body?: string): Promise<{ status: number; json: () => unknown }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const req = httpRequest(new URL(path, base), { method, headers }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => chunks.push(chunk))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        resolvePromise({ status: res.statusCode ?? 0, json: () => JSON.parse(text) })
      })
    })
    req.on('error', rejectPromise)
    req.end(body)
  })
}

let server: ReturnType<typeof createApp> | undefined
let tmp: string | undefined

afterEach(async () => {
  if (server) await new Promise<void>((resolve) => server?.close(() => resolve()))
  server = undefined
  if (tmp) rmSync(tmp, { recursive: true, force: true })
  tmp = undefined
})

describe('kill switch + audit API (Fase 4.3)', () => {
  test('auth required; engage cancels active runners, persists, audit chain verifies', async () => {
    tmp = mkdtempSync(join(tmpdir(), 'daedalus-kill-'))
    const cancelled: string[] = []
    const fakeRunner = { cancel: (taskId: string) => { cancelled.push(taskId) } }
    const ctx = createContext({
      store: new TaskStore(join(tmp, 'state')),
      bus: new EventBus(),
      cwd: tmp,
      activeRunners: new Map([['task-1', fakeRunner as never]]),
    })
    server = createApp(ctx)
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve))
    const { port } = server.address() as AddressInfo
    const base = `http://127.0.0.1:${port}`
    const auth = { authorization: `Bearer ${ctx.daemonToken}`, 'content-type': 'application/json' }

    // No token: refused.
    expect((await raw(base, 'GET', '/kill-switch')).status).toBe(401)
    expect((await raw(base, 'POST', '/kill-switch', { 'content-type': 'application/json' }, JSON.stringify({ engaged: true }))).status).toBe(401)

    const before = (await raw(base, 'GET', '/kill-switch', auth)).json() as { engaged: boolean }
    expect(before.engaged).toBe(false)

const engaged = (await raw(base, 'POST', '/kill-switch', auth, JSON.stringify({ engaged: true, reason: 'test' }))).json() as { engaged: boolean; cancelled_tasks: number }
    expect(engaged).toMatchObject({ engaged: true, cancelled_tasks: 1 })
    expect(cancelled).toEqual(['task-1'])

    // Persisted + audited.
    const after = (await raw(base, 'GET', '/kill-switch', auth)).json() as { engaged: boolean; by?: string }
    expect(after).toMatchObject({ engaged: true, by: 'api' })
    const verify = (await raw(base, 'GET', '/audit/verify', auth)).json() as { ok: boolean; entries: number }
    expect(verify).toMatchObject({ ok: true, entries: 1 })

    // While engaged, creating a task is refused up front with a named
    // 409 the composer can show — not created-then-failed generically
    // (UI/UX UAT E19).
    const refused = await raw(base, 'POST', '/tasks', auth, JSON.stringify({ goal: 'tuliskan file', repo_path: tmp }))
    expect(refused.status).toBe(409)
    expect(refused.json()).toMatchObject({ error: 'kill_switch_engaged' })
    expect(String((refused.json() as { message: string }).message)).toContain('Kill switch is engaged')
    const tasks = (await raw(base, 'GET', '/tasks', auth)).json() as { tasks: unknown[] }
    expect(tasks.tasks).toHaveLength(0)

    // Explicit resume.
const resumed = (await raw(base, 'POST', '/kill-switch', auth, JSON.stringify({ engaged: false }))).json() as { engaged: boolean }
    expect(resumed.engaged).toBe(false)
    const verify2 = (await raw(base, 'GET', '/audit/verify', auth)).json() as { ok: boolean; entries: number }
    expect(verify2).toMatchObject({ ok: true, entries: 2 })
  })
})
