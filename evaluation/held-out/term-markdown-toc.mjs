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
assert.equal(read('toc.md'), '- [Getting Started](#getting-started)\n  - [Install Steps](#install-steps)\n  - [Usage & Tips!](#usage--tips)\n    - [Usage & Tips!](#usage--tips-1)\n  - [Install Steps](#install-steps-1)\n');
console.log('held-out ok');
