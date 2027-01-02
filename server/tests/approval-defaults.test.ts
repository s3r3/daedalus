import { describe, expect, test } from 'vitest'
import { DEFAULT_APPROVAL_TYPES, resolveApprovalTypes, type AppContext } from '../src/app.ts'

/**
 * UAT B6 regression: unchecking the visible auto-approve toggle must
 * actually gate commands. The per-type defaults behind it were all
 * "auto", so run_command executed with auto-approve off and no
 * approval card. Approved defaults: newFile auto, modifyFile ask,
 * command ask; the hands-off default is the visible autoApprove=true.
 */
describe('approval type defaults (UAT B6)', () => {
  test('defaults ask for modify + command, auto for new files', () => {
    expect(DEFAULT_APPROVAL_TYPES).toEqual({ newFile: 'auto', modifyFile: 'ask', command: 'ask' })
  })

  test('autoApprove off resolves to the asking defaults', () => {
    const ctx = { session: { autoApprove: false } } as unknown as AppContext
    expect(resolveApprovalTypes(ctx)).toEqual({ newFile: 'auto', modifyFile: 'ask', command: 'ask' })
  })

  test('autoApprove on still forces all auto (hands-off default)', () => {
    const ctx = { session: { autoApprove: true } } as unknown as AppContext
    expect(resolveApprovalTypes(ctx)).toEqual({ newFile: 'auto', modifyFile: 'auto', command: 'auto' })
  })
})
