import { afterEach, describe, expect, test } from 'vitest'
import { request as httpRequest, type IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventBus, TaskStore } from '@daedalus/core'
import { WebSocket } from 'ws'
import { createContext, createApp, attachWebSocket, ensureDaemonToken, type EventChannel } from '../src/app.ts'

/**
 * Daemon auth regression tests (Fase 1.1, 2026-12-31 — Farid reversed the
 * 2026-11-13 token-enforcement removal). All requests here are raw node:http
 * so the setup-auth fetch wrapper cannot bootstrap a token and mask a hole.
 */

let server: ReturnType<typeof createApp> | undefined
let channel: EventChannel | undefined
let tmp: string | undefined
let workspace: string | undefined

afterEach(async () => {
  channel?.close()
  channel = undefined
  if (server) await new Promise<void>((resolve) => server?.close(() => resolve()))
  server = undefined
  if (tmp) rmSync(tmp, { recursive: true, force: true })
  tmp = undefined
  if (workspace) rmSync(workspace, { recursive: true, force: true })
  workspace = undefined
})

async function listen(): Promise<{ base: string; port: number; token: string; ctx: ReturnType<typeof createContext> }> {
  tmp = mkdtempSync(join(tmpdir(), 'daedalus-auth-'))
  workspace = mkdtempSync(join(tmpdir(), 'daedalus-auth-ws-'))
  mkdirSync(join(workspace, 'src'), { recursive: true })
  writeFileSync(join(workspace, 'src', 'index.ts'), 'export const a = 1\n')
  const dist = join(tmp, 'dist')
  mkdirSync(dist, { recursive: true })
  writeFileSync(join(dist, 'index.html'), '<!doctype html><html><head><title>Daedalus</title></head><body>shell</body></html>')
  const ctx = createContext({ store: new TaskStore(join(tmp, 'state')), bus: new EventBus(), cwd: workspace, webDist: dist })
  server = createApp(ctx)
  channel = attachWebSocket(ctx, server)
  await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo
  return { base: `http://127.0.0.1:${port}`, port, token: ctx.daemonToken ?? '', ctx }
}

type RawResponse = { status: number; headers: IncomingMessage['headers']; body: string }

function raw(base: string, method: string, path: string, headers: Record<string, string> = {}, body?: string): Promise<RawResponse> {
  return new Promise((resolvePromise, rejectPromise) => {
    const req = httpRequest(new URL(path, base), { method, headers }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => chunks.push(chunk))
      res.on('end', () =>
        resolvePromise({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }),
      )
    })
    req.on('error', rejectPromise)
    req.end(body)
  })
}

describe('daemon token auth (Fase 1.1)', () => {
  test('requests without a token are rejected 401, wrong token 401, correct token passes', async () => {
    const { base, token } = await listen()
    expect(token.length).toBe(64) // 256-bit hex

    expect((await raw(base, 'GET', '/health')).status).toBe(401)
    expect((await raw(base, 'GET', '/health', { authorization: 'Bearer wrong-token' })).status).toBe(401)
    expect((await raw(base, 'POST', '/tasks', { 'content-type': 'application/json' }, JSON.stringify({ goal: 'x' }))).status).toBe(401)

    const ok = await raw(base, 'GET', '/health', { authorization: `Bearer ${token}` })
    expect(ok.status).toBe(200)
    expect(JSON.parse(ok.body).status).toBe('ok')
  })

  test('cookie and GET query token are accepted; query token does not authorize POST', async () => {
    const { base, token } = await listen()
    expect((await raw(base, 'GET', '/health', { cookie: `daedalus_daemon_token=${token}` })).status).toBe(200)
    expect((await raw(base, 'GET', `/health?token=${token}`)).status).toBe(200)
    expect(
      (await raw(base, 'POST', `/tasks?token=${token}`, { 'content-type': 'application/json' }, JSON.stringify({ goal: 'x' }))).status,
    ).toBe(401)
  })

  test('foreign Host and foreign Origin are rejected 403 even with a valid token', async () => {
    const { base, token } = await listen()
    const auth = { authorization: `Bearer ${token}` }
    expect((await raw(base, 'GET', '/health', { ...auth, host: 'evil.example.com' })).status).toBe(403)
    expect((await raw(base, 'GET', '/health', { ...auth, origin: 'https://evil.example.com' })).status).toBe(403)
    expect((await raw(base, 'GET', '/auth/bootstrap', { origin: 'https://evil.example.com' })).status).toBe(403)
  })

  test('Sec-Fetch-Site cross-site is rejected on state-changing methods', async () => {
    const { base, token } = await listen()
    const auth = { authorization: `Bearer ${token}`, 'content-type': 'application/json' }
    expect((await raw(base, 'POST', '/tasks', { ...auth, 'sec-fetch-site': 'cross-site' }, JSON.stringify({}))).status).toBe(403)
    // same-origin passes the gate (400 = route-level missing goal, not auth)
    expect((await raw(base, 'POST', '/tasks', { ...auth, 'sec-fetch-site': 'same-origin' }, JSON.stringify({}))).status).toBe(400)
    // absent header (curl/CLI) is allowed; token still required (covered above)
    expect((await raw(base, 'POST', '/tasks', auth, JSON.stringify({}))).status).toBe(400)
  })

  test('bootstrap returns the token to loopback callers and sets the HttpOnly cookie', async () => {
    const { base, token } = await listen()
    const res = await raw(base, 'GET', '/auth/bootstrap', { origin: 'http://localhost:5173' })
    expect(res.status).toBe(200)
    expect(JSON.parse(res.body).token).toBe(token)
    const cookie = String(res.headers['set-cookie'] ?? '')
    expect(cookie).toContain(`daedalus_daemon_token=${token}`)
    expect(cookie).toContain('HttpOnly')
    expect(cookie).toContain('SameSite=Strict')
  })

  test('CORS reflects only allowed origins, never *', async () => {
    const { base, token } = await listen()
    const allowed = await raw(base, 'GET', '/health', {
      authorization: `Bearer ${token}`,
      origin: 'http://localhost:5173',
    })
    expect(allowed.headers['access-control-allow-origin']).toBe('http://localhost:5173')
    expect(allowed.headers['access-control-allow-credentials']).toBe('true')

    const preflight = await raw(base, 'OPTIONS', '/tasks', {
      origin: 'http://127.0.0.1:3080',
      'access-control-request-method': 'POST',
    })
    expect(preflight.status).toBe(204)
    expect(preflight.headers['access-control-allow-origin']).toBe('http://127.0.0.1:3080')

    const foreign = await raw(base, 'GET', '/health', {
      authorization: `Bearer ${token}`,
      origin: 'https://evil.example.com',
    })
    expect(foreign.status).toBe(403)
    expect(foreign.headers['access-control-allow-origin']).toBeUndefined()
  })

  test('static Web shell is served without a token and carries the injected token + cookie', async () => {
    const { base, token } = await listen()
    const res = await raw(base, 'GET', '/', { accept: 'text/html' })
    expect(res.status).toBe(200)
    expect(res.body).toContain(`window.__DAEDALUS_TOKEN__=${JSON.stringify(token)}`)
    expect(String(res.headers['set-cookie'] ?? '')).toContain('HttpOnly')
  })

  test('WebSocket upgrade requires the token', async () => {
    const { port, token } = await listen()

    const rejected = await new Promise<string>((resolvePromise) => {
      const socket = new WebSocket(`ws://127.0.0.1:${port}/tasks/events`)
      const timer = setTimeout(() => resolvePromise('timeout'), 5_000)
      socket.once('open', () => {
        clearTimeout(timer)
        socket.close()
        resolvePromise('open')
      })
      socket.once('error', () => {
        clearTimeout(timer)
        resolvePromise('error')
      })
    })
    expect(rejected).toBe('error')

    const hello = await new Promise<Record<string, unknown>>((resolvePromise, rejectPromise) => {
      const socket = new WebSocket(`ws://127.0.0.1:${port}/tasks/events?token=${token}`)
      const timer = setTimeout(() => rejectPromise(new Error('no hello')), 5_000)
      socket.once('message', (data: Buffer) => {
        clearTimeout(timer)
        socket.close()
        resolvePromise(JSON.parse(String(data)) as Record<string, unknown>)
      })
      socket.once('error', rejectPromise)
    })
    expect(hello.kind).toBe('hello')
  })

  test('ensureDaemonToken rotates every call, writes 0600, preserves sidecar fields', () => {
    const home = mkdtempSync(join(tmpdir(), 'daedalus-token-'))
    try {
      writeFileSync(join(home, 'daemon.json'), JSON.stringify({ pid: 123, port: 3080, token: 'old-token' }))
      const first = ensureDaemonToken(home)
      const second = ensureDaemonToken(home)
      expect(first).toHaveLength(64)
      expect(second).toHaveLength(64)
      expect(second).not.toBe(first)
      const doc = JSON.parse(readFileSync(join(home, 'daemon.json'), 'utf8')) as Record<string, unknown>
      expect(doc.token).toBe(second)
      expect(doc.pid).toBe(123)
      expect(doc.port).toBe(3080)
      expect(statSync(join(home, 'daemon.json')).mode & 0o777).toBe(0o600)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
})
