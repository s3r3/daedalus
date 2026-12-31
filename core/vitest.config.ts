import { defineConfig } from 'vitest/config'

/**
 * Core tests run STABLE only when test files do not fan out across every
 * CPU at once: the coding/slide/dokumen/spreadsheet suites each bootstrap a
 * TaskRunner that scans the per-machine global skill folders (~/.claude
 * and friends — thousands of SKILL.md on a writer's box) and spawn MCP/LSP
 * fixture subprocesses. 103 files in parallel saturate the host, and the
 * resulting 5s-default timeouts are spurious — the failing set moves run to
 * run while every failure passes in isolation, the signature of contention,
 * not a logic bug. Sequential execution removes the contention.
 */
export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
})