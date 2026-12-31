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
assert.equal(read('result.txt'), 'count=5 sum=84 max=42\n');
// script itself must be correct: rerun it after removing the output
const { unlinkSync } = await import('node:fs');
unlinkSync(join(ws, 'result.txt'));
const r = spawnSync('python3', ['process.py'], { cwd: ws, encoding: 'utf8' });
assert.equal(r.status, 0, r.stderr);
assert.equal(read('result.txt'), 'count=5 sum=84 max=42\n');
console.log('held-out ok');
