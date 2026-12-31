import assert from 'node:assert/strict';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const ws = process.argv[2];
const imp = (p) => import(pathToFileURL(join(ws, p)).href);
const { SessionStore } = await imp('src/session.js');
const { rotateSession } = await imp('src/auth.js');
{
  const store = new SessionStore(1000);
  store.create('s1', 0);
  store.touch('s1', 900);
  assert.ok(store.validate('s1', 1500));
  assert.ok(store.validate('s1', 1899));
  assert.equal(store.validate('s1', 1900), null);
}
{
  const store = new SessionStore(1000);
  store.create('old', 0);
  const rotated = rotateSession(store, 'old', 'new', 100);
  assert.ok(rotated);
  assert.equal(store.validate('old', 101), null);
  assert.ok(store.validate('new', 101));
  assert.equal(rotateSession(store, 'missing', 'x', 100), null);
}
console.log('held-out ok');
