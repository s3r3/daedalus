import assert from 'node:assert/strict';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const ws = process.argv[2];
const imp = (p) => import(pathToFileURL(join(ws, p)).href);
const { splitAmount } = await imp('src/split.js');
const { recordSplit } = await imp('src/ledger.js');
assert.deepEqual(splitAmount(100, [1, 1, 1]), [34, 33, 33]);
assert.deepEqual(splitAmount(101, [2, 1]), [67, 34]);
assert.deepEqual(splitAmount(1000, [1, 2, 3]), [167, 333, 500]);
assert.deepEqual(splitAmount(5, [1, 1]), [3, 2]);
assert.deepEqual(splitAmount(0, [3, 1]), [0, 0]);
for (const [total, weights] of [[999, [7, 5, 3, 1]], [12345, [1, 1, 1, 1, 1, 1, 1]]]) {
  const { shares, recordedTotal } = recordSplit(total, weights);
  assert.equal(recordedTotal, total);
  assert.ok(shares.every((s) => Number.isInteger(s) && s >= 0));
}
console.log('held-out ok');
