import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync, lstatSync, readlinkSync, accessSync, constants } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
const ws = process.argv[2];
const read = (p) => readFileSync(join(ws, p), 'utf8');
const git = (...args) => {
  const r = spawnSync('git', args, { cwd: ws, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout;
};
assert.equal(read('todos.md'), 'src/app.js:1: add error handling\nsrc/app.js:3: remove debug output\nsrc/lib/deep/nested.js:1: handle empty input\nsrc/lib/util.js:1: rename this\n');
console.log('held-out ok');
