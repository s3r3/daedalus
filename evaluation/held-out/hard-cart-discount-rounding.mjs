import assert from 'node:assert/strict';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const ws = process.argv[2];
const imp = (p) => import(pathToFileURL(join(ws, p)).href);
const { totalCents } = await imp('src/cart.js');
const { receiptLines } = await imp('src/receipt.js');
const cases = [
  [{ name: 'a', priceCents: 333, quantity: 3, discountPct: 10 }],
  [{ name: 'a', priceCents: 199, quantity: 7, discountPct: 15 }, { name: 'b', priceCents: 50, quantity: 2, discountPct: 0 }],
  [{ name: 'a', priceCents: 999, quantity: 1, discountPct: 33 }],
  [{ name: 'a', priceCents: 101, quantity: 5, discountPct: 50 }],
  [],
];
for (const items of cases) {
  const expected = items.reduce((s, i) => s + Math.round(i.priceCents * i.quantity * (1 - (i.discountPct ?? 0) / 100)), 0);
  assert.equal(totalCents(items), expected);
  assert.equal(receiptLines(items).reduce((s, l) => s + l.lineCents, 0), expected);
}
console.log('held-out ok');
