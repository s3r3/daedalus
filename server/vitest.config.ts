import { defineConfig } from 'vitest/config'

/**
 * Server integration tests run STABLE only sequentially: every file boots a
 * real gateway + TaskRunner whose bootstrap scans the per-machine global
 * skill folders (~/.claude/skills and friends) and spawns MCP/LSP fixtures.
 * Running them in parallel saturates the CPU and trips the default 5s test
 * timeout spuriously — the failing set moves between runs and each failure
 * passes in isolation, the signature of contention rather than a logic bug.
 * Sequential execution (and a wider timeout) removes it.
 */
export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    setupFiles: ['tests/setup-auth.ts'],
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
})