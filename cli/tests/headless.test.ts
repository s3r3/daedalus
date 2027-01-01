import { afterEach, describe, expect, test, vi } from 'vitest'
import { createServer, type Server } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildProgram, parseOutputFormat, rewritePrintArgs } from '../src/index.ts'

const dirs: string[] = []
const servers: Server[] = []
const savedEnv = { ...process.env }

afterEach(async () => {
  process.env = { ...savedEnv }
  process.exitCode = undefined
  for (const server of servers.splice(0)) await new Promise<void>((resolve) => server.close(() => resolve()))
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** Deterministic OpenAI-compatible stub: always answers with fixed text + usage. */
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
              function: { name: 'write_file', arguments: JSON.stringify({ path: 'result.txt', content: 'halo dari stub' }) },
            }],
          }
        : { role: 'assistant', content: 'done: file written — halo dari stub' }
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

async function runCli(argv: string[]): Promise<{ stdout: string; stderr: string }> {
  const out: string[] = []
  const err: string[] = []
  const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => { out.push(String(chunk)); return true })
  const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => { err.push(String(chunk)); return true })
  try {
    await buildProgram().parseAsync(['node', 'daedalus', ...argv])
  } finally {
    outSpy.mockRestore()
    errSpy.mockRestore()
  }
  return { stdout: out.join(''), stderr: err.join('') }
}

describe('Fase 3.5 headless print mode', () => {
  test('rewritePrintArgs maps -p/--print to run --print', () => {
    expect(rewritePrintArgs(['node', 'daedalus', '-p', 'goal', '--yolo']))
      .toEqual(['node', 'daedalus', 'run', 'goal', '--print', '--yolo'])
    expect(rewritePrintArgs(['node', 'daedalus', '--print=goal']))
      .toEqual(['node', 'daedalus', 'run', 'goal', '--print'])
    expect(rewritePrintArgs(['node', 'daedalus', 'run', 'goal']))
      .toEqual(['node', 'daedalus', 'run', 'goal'])
    expect(parseOutputFormat('json')).toBe('json')
    expect(() => parseOutputFormat('yaml')).toThrow(/output-format/)
  })

  test('CI-like shell run: --print --output-format json emits ONE stable object, exit 0', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'daedalus-headless-'))
    dirs.push(workspace)
    writeFileSync(join(workspace, 'halo.txt'), 'halo')
    process.env.LLM_BASE_URL = await stubProvider()
    process.env.LLM_MODEL = 'stub-model'
    process.env.LLM_API_KEY = 'stub-key'
    process.env.DAEDALUS_HOME = join(workspace, '.daedalus-home')

    const { stdout } = await runCli(['run', 'buat result.txt berisi halo\ndone: file written', '--print', '--output-format', 'json', '--mode', 'auto', '--yolo', '--cwd', workspace])
    const lines = stdout.trim().split('\n')
    expect(lines).toHaveLength(1)
    const parsed = JSON.parse(lines[0]!) as Record<string, unknown>
    expect(parsed, JSON.stringify(parsed).slice(0, 3000)).toMatchObject({
      schema_version: 1,
      type: 'result',
      exit_code: 0,
    })
    expect(String(parsed.result)).toContain('created result.txt')
    expect(parsed.report).toMatchObject({ cost: { status: 'unknown' } })
    expect(process.exitCode ?? 0).toBe(0)
  }, 60_000)

  test('--print text emits only the final answer', async () => {
    const workspace = mkdtempSync(join(tmpdir(), 'daedalus-headless-'))
    dirs.push(workspace)
    writeFileSync(join(workspace, 'halo.txt'), 'halo')
    process.env.LLM_BASE_URL = await stubProvider()
    process.env.LLM_MODEL = 'stub-model'
    process.env.LLM_API_KEY = 'stub-key'
    process.env.DAEDALUS_HOME = join(workspace, '.daedalus-home')

    const { stdout } = await runCli(['run', 'buat result.txt berisi halo\ndone: file written', '--print', '--mode', 'auto', '--yolo', '--cwd', workspace])
    expect(stdout).toContain('created result.txt')
    expect(stdout).not.toContain('MODEL_REQUEST')
    expect(stdout.trim().split('\n').length).toBeLessThanOrEqual(2)
  }, 60_000)

  test('invalid --mode in JSON mode is a usage error (exit 2, one JSON object)', async () => {
    // Regression (Fase 3.5 external-CI smoke): flag parsers other than
    // --output-format used to throw uncaught — exit 1, bare stderr, no JSON.
    const { stdout } = await runCli(['run', 'goal', '--print', '--output-format', 'json', '--mode', 'bogus'])
    const parsed = JSON.parse(stdout.trim()) as Record<string, unknown>
    expect(parsed).toMatchObject({ schema_version: 1, type: 'result', outcome: 'failed', exit_code: 2 })
    expect(String(parsed.error)).toContain('--mode')
    expect(process.exitCode).toBe(2)
  })

  test('invalid --output-format is a usage error (exit 2, nothing on stdout)', async () => {
    const { stdout, stderr } = await runCli(['run', 'goal', '--print', '--output-format', 'yaml'])
    expect(stdout).toBe('')
    expect(stderr).toContain('--output-format')
    expect(process.exitCode).toBe(2)
  })
})
