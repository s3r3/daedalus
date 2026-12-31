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
assert.deepEqual(JSON.parse(read('config.json')), {
  server: { host: 'localhost', port: 8080, tls: { enabled: true, cert: 'a.pem' } },
  tags: ['prod', 'eu'],
  debug: null,
});
console.log('held-out ok');
