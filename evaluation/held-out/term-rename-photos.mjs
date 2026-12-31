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
assert.deepEqual(readdirSync(join(ws, 'photos')).sort(), ['IMG_0003.png', 'notes.txt', 'photo-0001.jpg', 'photo-0002.jpg', 'photo-0010.jpg', 'photo-0025.jpg']);
assert.equal(read('photos/photo-0010.jpg'), 'photo-10\n');
assert.equal(read('photos/notes.txt'), 'keep me\n');
console.log('held-out ok');
