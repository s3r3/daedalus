import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import { extractZipEntries } from '../src/uploads.ts'
import { resolveInside } from '../src/workspace.ts'

const fixtures: string[] = []

function makeFixture(): { workspace: string; outside: string } {
  const base = mkdtempSync(join(tmpdir(), 'daedalus-server-confinement-'))
  fixtures.push(base)
  const workspace = join(base, 'workspace')
  const outside = join(base, 'outside')
  mkdirSync(join(workspace, 'real'), { recursive: true })
  mkdirSync(outside, { recursive: true })
  writeFileSync(join(workspace, 'real', 'inside.txt'), 'inside\n', 'utf8')
  writeFileSync(join(outside, 'secret.txt'), 'secret\n', 'utf8')
  symlinkSync(join(outside, 'secret.txt'), join(workspace, 'chain-2'))
  symlinkSync('chain-2', join(workspace, 'chain-1'))
  symlinkSync(join(outside, 'not-created.txt'), join(workspace, 'broken-escape'))
  symlinkSync(join('real', 'inside.txt'), join(workspace, 'inside-link.txt'))
  return { workspace, outside }
}

afterEach(() => {
  for (const fixture of fixtures.splice(0)) rmSync(fixture, { recursive: true, force: true })
})

function crc32(data: Buffer): number {
  let crc = 0xffffffff
  for (const byte of data) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1))
  }
  return (crc ^ 0xffffffff) >>> 0
}

function zipStored(entries: Array<{ path: string; content: string; externalAttributes?: number }>): Buffer {
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0
  for (const entry of entries) {
    const name = Buffer.from(entry.path)
    const data = Buffer.from(entry.content)
    const crc = crc32(data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(data.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(name.length, 26)
    locals.push(local, name, data)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(0x02014b50, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(data.length, 20)
    central.writeUInt32LE(data.length, 24)
    central.writeUInt16LE(name.length, 28)
    central.writeUInt32LE((entry.externalAttributes ?? 0) >>> 0, 38)
    central.writeUInt32LE(offset, 42)
    centrals.push(central, name)
    offset += local.length + name.length + data.length
  }
  const centralStart = offset
  const central = Buffer.concat(centrals)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(central.length, 12)
  eocd.writeUInt32LE(centralStart, 16)
  return Buffer.concat([...locals, central, eocd])
}

describe('server workspace confinement (Fase 1.3)', () => {
  test('resolveInside rejects nested chains and broken escaping symlinks', () => {
    const { workspace } = makeFixture()
    expect(() => resolveInside(workspace, 'chain-1')).toThrow(/escapes workspace root/)
    expect(() => resolveInside(workspace, 'broken-escape')).toThrow(/escapes workspace root/)
    expect(() => resolveInside(workspace, '../outside/secret.txt')).toThrow(/escapes workspace root/)
  })

  test('resolveInside canonicalizes an in-workspace symlink to its real target', () => {
    const { workspace } = makeFixture()
    expect(resolveInside(workspace, 'inside-link.txt'))
      .toBe(join(realpathSync(workspace), 'real', 'inside.txt'))
  })
})

describe('ZIP extraction confinement (Fase 1.3)', () => {
  test('extracts an ordinary stored entry', () => {
    const entries = extractZipEntries(zipStored([{ path: 'pkg/index.txt', content: 'inside zip' }]))
    expect(entries).toHaveLength(1)
    expect(entries[0]?.path).toBe('pkg/index.txt')
    expect(entries[0]?.data.toString('utf8')).toBe('inside zip')
  })

  test('rejects a ../ entry', () => {
    expect(() => extractZipEntries(zipStored([{ path: '../evil.txt', content: 'evil' }])))
      .toThrow(/escapes workspace root/)
  })

  test('rejects a Unix symlink entry', () => {
    const symlinkMode = (0o120777 << 16) >>> 0
    expect(() => extractZipEntries(zipStored([
      { path: 'escape-link', content: '/tmp/outside', externalAttributes: symlinkMode },
    ]))).toThrow(/ZIP symlink entries are not allowed/)
  })
})
