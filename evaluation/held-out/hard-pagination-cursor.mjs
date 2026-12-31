import assert from 'node:assert/strict';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const ws = process.argv[2];
const imp = (p) => import(pathToFileURL(join(ws, p)).href);
const { createStore } = await imp('src/store.js');
const { page } = await imp('src/api.js');
const records = [1, 2, 3, 4, 5].map((id) => ({ id }));
const store = createStore(records);
const seen = [];
let cursor = null;
for (let guard = 0; guard < 10; guard++) {
  const result = page(store, cursor, 2);
  seen.push(...result.data.map((r) => r.id));
  cursor = result.next;
  if (cursor === null) break;
}
assert.equal(cursor, null);
assert.deepEqual(seen, [1, 2, 3, 4, 5]);
assert.deepEqual(createStore([]).list(null, 3), { items: [], nextCursor: null });
assert.deepEqual(createStore(records).list(5, 2), { items: [], nextCursor: null });
const exact = createStore(records.slice(0, 4));
assert.equal(exact.list(2, 2).nextCursor, null);
console.log('held-out ok');
