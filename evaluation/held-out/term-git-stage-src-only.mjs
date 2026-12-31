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
const staged = git('diff', '--cached', '--name-only').trim().split('\n').filter(Boolean).sort();
assert.deepEqual(staged, ['src/app.js', 'src/new.js']);
const status = git('status', '--porcelain');
assert.match(status, /^ M README\.md$/m);
assert.match(status, /^\?\? notes\.txt$/m);
assert.equal(git('log', '--oneline').trim().split('\n').length, 1);
console.log('held-out ok');
