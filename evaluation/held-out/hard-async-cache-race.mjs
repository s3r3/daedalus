import assert from 'node:assert/strict';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const ws = process.argv[2];
const imp = (p) => import(pathToFileURL(join(ws, p)).href);
const { AsyncCache } = await imp('src/cache.js');
const deferred = () => { let resolve, reject; const promise = new Promise((res, rej) => { resolve = res; reject = rej; }); return { promise, resolve, reject }; };
// rejected load must not be cached
{
  const cache = new AsyncCache(); let calls = 0;
  await assert.rejects(cache.get('k', async () => { calls++; throw new Error('boom'); }));
  assert.equal(await cache.get('k', async () => { calls++; return 'ok'; }), 'ok');
  assert.equal(calls, 2);
}
// invalidation during load must not refill with stale value
{
  const cache = new AsyncCache(); const d = deferred(); let calls = 0;
  const first = cache.get('k', () => { calls++; return d.promise; });
  cache.invalidate('k');
  d.resolve('stale');
  assert.equal(await first, 'stale');
  assert.equal(await cache.get('k', async () => { calls++; return 'fresh'; }), 'fresh');
  assert.equal(calls, 2);
}
// concurrent readers share one load; cached value reused
{
  const cache = new AsyncCache(); let calls = 0;
  const loader = async () => { calls++; return 42; };
  assert.deepEqual(await Promise.all([cache.get('k', loader), cache.get('k', loader)]), [42, 42]);
  assert.equal(await cache.get('k', loader), 42);
  assert.equal(calls, 1);
}
console.log('held-out ok');
