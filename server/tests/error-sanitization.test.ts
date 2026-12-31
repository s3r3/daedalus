import { describe, expect, test } from 'vitest'
import { errorMessage, sanitizePublicErrorText } from '../src/app.ts'

/**
 * CodeQL js/stack-trace-exposure (#62): client-facing error text must
 * never carry stack frames, whatever shape was thrown.
 */
describe('errorMessage / sanitizePublicErrorText', () => {
  const stack = [
    'boom happened',
    '    at handler (/home/user/app/server/src/app.ts:635:11)',
    '    at async runRoute (file:///home/user/app/server/src/app.ts:665:5)',
    '    at /home/user/app/core/src/index.ts:10:5',
    '    at node:internal/modules/run_main:123:5',
  ].join('\n')

  test('Error: only the message crosses, frames embedded in it are stripped', () => {
    expect(errorMessage(new Error('plain failure'))).toBe('plain failure')
    expect(errorMessage(new Error(stack))).toBe('boom happened')
  })

  test('thrown string carrying a stack is stripped the same way', () => {
    expect(errorMessage(stack)).toBe('boom happened')
  })

  test('non-Error, non-string throwables become a generic message', () => {
    expect(errorMessage({ stack })).toBe('unknown error')
    expect(errorMessage(42)).toBe('unknown error')
    expect(errorMessage(null)).toBe('unknown error')
    expect(errorMessage(undefined)).toBe('unknown error')
  })

  test('legitimate multi-line messages survive', () => {
    const msg = 'baris satu\nat 10:30 rapat dimulai\nbaris tiga'
    expect(sanitizePublicErrorText(msg)).toBe(msg)
  })
})
