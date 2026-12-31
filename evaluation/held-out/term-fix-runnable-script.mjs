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
accessSync(join(ws, 'run.sh'), constants.X_OK);
const r = spawnSync(join(ws, 'run.sh'), [], { cwd: ws, encoding: 'utf8' });
assert.equal(r.status, 0, r.stderr);
assert.equal(r.stdout, 'hello from run.sh\n');
console.log('held-out ok');
