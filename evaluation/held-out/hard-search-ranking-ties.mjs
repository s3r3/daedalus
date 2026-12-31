import assert from 'node:assert/strict';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const ws = process.argv[2];
const imp = (p) => import(pathToFileURL(join(ws, p)).href);
const { tokenize } = await imp('src/index.js');
const { search } = await imp('src/search.js');
assert.deepEqual(tokenize('Café, Déjà-vu!'), ['cafe', 'deja', 'vu']);
const docs = [
  { id: 'a', text: 'the quick brown fox' },
  { id: 'b', text: 'quick quick hare' },
  { id: 'c', text: 'a café in the city' },
  { id: 'd', text: 'quick fox' },
];
assert.deepEqual(search(docs, 'café'), ['c']);
assert.deepEqual(search(docs, 'CAFE!'), ['c']);
assert.deepEqual(search(docs, 'quick quick'), ['b', 'a', 'd']);
assert.deepEqual(search(docs, 'fox'), ['a', 'd']);
assert.deepEqual(search(docs, 'missing'), []);
console.log('held-out ok');
