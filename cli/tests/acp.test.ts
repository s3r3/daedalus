import { afterEach, describe, expect, test } from 'vitest'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { acpStopReason, acpToolKind, acpUpdatesForEvent } from '../src/acp.ts'

const dirs: string[] = []
const servers: Server[] = []
const children: ChildProcessWithoutNullStreams[] = []

afterEach(async () => {
  for (const child of children.splice(0)) child.kill('SIGKILL')
  for (const server of servers.splice(0)) await new Promise<void>((resolve) => server.close(() => resolve()))
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

async function stubProvider(): Promise<string> {
  let calls = 0
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => { body += chunk })
    req.on('end', () => {
      calls++
      res.writeHead(200, { 'content-type': 'application/json' })
      const message = calls === 1
        ? {
            role: 'assistant',
            content: '',
            tool_calls: [{
              id: 'call_1',
              type: 'function',
              function: { name: 'write_file', arguments: JSON.stringify({ path: 'result.txt', content: 'halo acp' }) },
            }],
          }
        : { role: 'assistant', content: 'done: file written via acp' }
      res.end(JSON.stringify({
        id: 'chatcmpl-stub',
        object: 'chat.completion',
        model: 'stub-model',
        choices: [{ index: 0, message, finish_reason: calls === 1 ? 'tool_calls' : 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }))
    })
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('stub server has no port')
  return `http://127.0.0.1:${address.port}/v1`
}

describe('Fase 3.6 ACP CLI', () => {
  test('event mapping: delta suffix, tool call, plan', () => {
    const state = { streamedText: '', messageSeq: 0 }
    const delta = (text: string, final = false) => ({ seq: 1, task_id: 't', type: 'MODEL_TEXT_DELTA' as const, payload: { text, final }, ts: '' })
    expect(acpUpdatesForEvent(delta('hal'), state)).toMatchObject([{ sessionUpdate: 'agent_message_chunk', content: { text: 'hal' } }])
    expect(acpUpdatesForEvent(delta('halo', true), state)).toMatchObject([{ content: { text: 'o' } }])
    expect(acpToolKind('write_file')).toBe('edit')
    expect(acpToolKind('run_command')).toBe('execute')
    expect(acpToolKind('mystery')).toBe('other')
  })

  test('circuit-breaker LOOP_WARNING detail is surfaced to the editor', () => {
    const state = { streamedText: '', messageSeq: 0 }
    const warning = { seq: 1, task_id: 't', type: 'LOOP_WARNING' as const, payload: { tool: '', repeats: 3, suppressed: true, kind: 'repetition_breaker', detail: 'Macet: jawaban yang sama diulang 3 kali berturut-turut' }, ts: '' }
    expect(acpUpdatesForEvent(warning, state)).toMatchObject([{ sessionUpdate: 'agent_message_chunk', content: { text: expect.stringContaining('Macet:') } }])
    const bare = { ...warning, payload: { tool: 'read_file', repeats: 3, suppressed: false } }
    expect(acpUpdatesForEvent(bare, state)).toEqual([])
  })

  test('stop reason mapping: cancelled is client-cancel only, failures are errors', () => {
    expect(acpStopReason('success', false)).toBe('end_turn')
    expect(acpStopReason('partial', false)).toBe('end_turn')
    expect(acpStopReason('stopped', true, 'aborted')).toBe('cancelled')
    expect(acpStopReason('stopped', false, 'max_iterations')).toBe('max_turn_requests')
    // Provider error budget exhausted (live cbai 429) must not read as a
    // client cancellation in the editor.
    expect(acpStopReason('stopped', false, 'max_errors')).toBe('error')
    expect(acpStopReason('stopped', false, 'aborted')).toBe('error')
    expect(acpStopReason('failed', false)).toBe('error')
  })

  test('streamedAll accumulates forwarded chunk text for final dedupe', () => {
    const state = { streamedText: '', messageSeq: 0, streamedAll: '' }
    const delta = (text: string, final = false) => ({ seq: 1, task_id: 't', type: 'MODEL_TEXT_DELTA' as const, payload: { text, final }, ts: '' })
    acpUpdatesForEvent(delta('SE'), state)
    acpUpdatesForEvent(delta('SEED_CONTENT_42', true), state)
    expect(state.streamedAll).toBe('SEED_CONTENT_42')
  })

  test('real `daedalus acp` process: handshake + prompt + permission round-trip', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'daedalus-acp-'))
    dirs.push(workspace)
    writeFileSync(join(workspace, 'halo.txt'), 'halo')
    const baseUrl = await stubProvider()
    const cliEntry = join(process.cwd(), 'src', 'index.ts')
    const child = spawn(process.execPath, ['--experimental-strip-types', cliEntry, 'acp'], {
      cwd: workspace,
      env: {
        ...process.env,
        LLM_BASE_URL: baseUrl,
        LLM_MODEL: 'stub-model',
        LLM_API_KEY: 'stub',
        DAEDALUS_HOME: join(workspace, '.daedalus-home'),
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    }) as ChildProcessWithoutNullStreams
    children.push(child)
    let stderr = ''
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => { stderr += chunk })

    const messages: Array<Record<string, unknown>> = []
    let buffer = ''
    child.stdout.setEncoding('utf8')
    const waiters: Array<() => void> = []
    child.stdout.on('data', (chunk: string) => {
      buffer += chunk
      let newline = buffer.indexOf('\n')
      while (newline >= 0) {
        const line = buffer.slice(0, newline).trim()
        buffer = buffer.slice(newline + 1)
        if (line) {
          const message = JSON.parse(line) as Record<string, unknown>
          messages.push(message)
          if (message.method === 'session/request_permission') {
            child.stdin.write(`${JSON.stringify({
              jsonrpc: '2.0',
              id: message.id,
              result: { outcome: { outcome: 'selected', optionId: 'allow-once' } },
            })}\n`)
          }
        }
        newline = buffer.indexOf('\n')
      }
      for (const wake of waiters.splice(0)) wake()
    })
    const waitFor = async (predicate: () => boolean, label: string) => {
      const deadline = Date.now() + 45_000
      while (!predicate()) {
        if (Date.now() > deadline) throw new Error(`timeout waiting for ${label}; stderr=${stderr.slice(-500)} messages=${JSON.stringify(messages).slice(-1000)}`)
        await new Promise<void>((resolve) => { waiters.push(resolve); setTimeout(resolve, 250) })
      }
    }
    const send = (message: unknown) => child.stdin.write(`${JSON.stringify(message)}\n`)
    const byId = (id: number) => messages.find((m) => m.id === id)

    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'fixture-editor', version: '1' } } })
    await waitFor(() => byId(1) !== undefined, 'initialize')
    expect(byId(1)?.result).toMatchObject({ protocolVersion: 1, agentInfo: { name: 'daedalus' } })

    send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: workspace, mcpServers: [] } })
    await waitFor(() => byId(2) !== undefined, 'session/new')
    const sessionId = (byId(2)?.result as { sessionId: string }).sessionId
    expect(sessionId).toMatch(/^sess_/)

    send({
      jsonrpc: '2.0', id: 3, method: 'session/prompt',
      params: { sessionId, prompt: [{ type: 'text', text: 'buat result.txt berisi halo acp\ndone: file written via acp' }] },
    })
    await waitFor(() => byId(3) !== undefined, 'session/prompt')
    expect(byId(3)?.result, JSON.stringify(messages).slice(-2000)).toMatchObject({ stopReason: 'end_turn' })
    expect(messages.some((m) => m.method === 'session/request_permission')).toBe(true)
    // The permission request must reference the same tool call the editor
    // already saw via session/update, not a synthetic approval id.
    const permission = messages.find((m) => m.method === 'session/request_permission')
    const permissionToolCallId = (permission?.params as { toolCall: { toolCallId: string } }).toolCall.toolCallId
    const toolCallIds = messages.filter((m) => m.method === 'session/update')
      .map((m) => (m.params as { update: { sessionUpdate: string; toolCallId?: string } }).update)
      .filter((u) => u.sessionUpdate === 'tool_call')
      .map((u) => u.toolCallId)
    expect(toolCallIds).toContain(permissionToolCallId)
    const updates = messages.filter((m) => m.method === 'session/update')
      .map((m) => (m.params as { update: { sessionUpdate: string } }).update.sessionUpdate)
    expect(updates).toContain('tool_call')
    expect(updates).toContain('tool_call_update')
    expect(existsSync(join(workspace, 'result.txt'))).toBe(true)
    expect(readFileSync(join(workspace, 'result.txt'), 'utf8')).toContain('halo acp')
    child.stdin.end()
  }, 60_000)

  test('provider failure: JSON-RPC error response, session survives next prompt', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'daedalus-acp-err-'))
    dirs.push(workspace)
    const server = createServer((req, res) => {
      req.resume()
      req.on('end', () => {
        res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '0' })
        res.end(JSON.stringify({ error: { message: 'rate limited', type: 'rate_limit_error' } }))
      })
    })
    servers.push(server)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('stub server has no port')
    const cliEntry = join(process.cwd(), 'src', 'index.ts')
    const child = spawn(process.execPath, ['--experimental-strip-types', cliEntry, 'acp'], {
      cwd: workspace,
      env: {
        ...process.env,
        LLM_BASE_URL: `http://127.0.0.1:${address.port}/v1`,
        LLM_MODEL: 'stub-model',
        LLM_API_KEY: 'stub',
        DAEDALUS_HOME: join(workspace, '.daedalus-home'),
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    }) as ChildProcessWithoutNullStreams
    children.push(child)
    let stderr = ''
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => { stderr += chunk })
    const messages: Array<Record<string, unknown>> = []
    let buffer = ''
    child.stdout.setEncoding('utf8')
    const waiters: Array<() => void> = []
    child.stdout.on('data', (chunk: string) => {
      buffer += chunk
      let newline = buffer.indexOf('\n')
      while (newline >= 0) {
        const line = buffer.slice(0, newline).trim()
        buffer = buffer.slice(newline + 1)
        if (line) messages.push(JSON.parse(line) as Record<string, unknown>)
        newline = buffer.indexOf('\n')
      }
      for (const wake of waiters.splice(0)) wake()
    })
    const waitFor = async (predicate: () => boolean, label: string) => {
      const deadline = Date.now() + 90_000
      while (!predicate()) {
        if (Date.now() > deadline) throw new Error(`timeout waiting for ${label}; stderr=${stderr.slice(-500)} messages=${JSON.stringify(messages).slice(-1000)}`)
        await new Promise<void>((resolve) => { waiters.push(resolve); setTimeout(resolve, 250) })
      }
    }
    const send = (message: unknown) => child.stdin.write(`${JSON.stringify(message)}\n`)
    const byId = (id: number) => messages.find((m) => m.id === id)

    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'fixture-editor', version: '1' } } })
    await waitFor(() => byId(1) !== undefined, 'initialize')
    send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: workspace, mcpServers: [] } })
    await waitFor(() => byId(2) !== undefined, 'session/new')
    const sessionId = (byId(2)?.result as { sessionId: string }).sessionId

    send({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId, prompt: [{ type: 'text', text: 'reply OK' }] } })
    await waitFor(() => byId(3) !== undefined, 'first prompt')
    expect(byId(3)?.result).toBeUndefined()
    expect(byId(3)?.error).toMatchObject({ code: -32603 })

    // Same session, next prompt: processed again (not unknown-session,
    // not a dead connection).
    send({ jsonrpc: '2.0', id: 4, method: 'session/prompt', params: { sessionId, prompt: [{ type: 'text', text: 'reply again' }] } })
    await waitFor(() => byId(4) !== undefined, 'second prompt')
    expect(byId(4)?.error).toMatchObject({ code: -32603 })
    child.stdin.end()
  }, 120_000)
})
