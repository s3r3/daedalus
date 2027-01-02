// Web production build with an explicit Node heap.
//
// `vite build` (Monaco workers + the full app graph) exceeds Node's
// default old-space heap in memory-constrained environments (the Muse
// VM OOMs with the default `tsc -b && vite build`; UAT 2027-01-02).
// Setting NODE_OPTIONS in the npm script is not cross-platform
// (cmd.exe does not expand it the same way), so this runner spawns
// tsc and vite as child Node processes with --max-old-space-size,
// which works identically on Linux/macOS/Windows. A user-supplied
// NODE_OPTIONS heap still wins: when it already sets
// --max-old-space-size we do not add our own.
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = join(here, '..')
const require = createRequire(join(webRoot, 'package.json'))

const heapFlag = /--max-old-space-size/.test(process.env.NODE_OPTIONS ?? '')
  ? []
  : ['--max-old-space-size=4096']

function run(label, binPath, args) {
  const result = spawnSync(process.execPath, [...heapFlag, binPath, ...args], {
    cwd: webRoot,
    stdio: 'inherit',
    env: process.env,
  })
  if (result.error) {
    console.error(`build: failed to start ${label}: ${result.error.message}`)
    process.exit(1)
  }
  if (result.status !== 0) process.exit(result.status ?? 1)
}

run('tsc', require.resolve('typescript/bin/tsc'), ['-b'])
run('vite', join(dirname(require.resolve('vite/package.json')), 'bin/vite.js'), ['build'])
