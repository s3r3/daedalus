import assert from 'node:assert/strict';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const ws = process.argv[2];
const imp = (p) => import(pathToFileURL(join(ws, p)).href);
const { Inventory } = await imp('src/inventory.js');
const { Order } = await imp('src/orders.js');
{
  const inv = new Inventory(10);
  const order = new Order(inv, 'o1', 4);
  assert.equal(inv.available, 6);
  order.cancel(); order.expire(); order.cancel();
  assert.equal(inv.available, 10);
}
{
  const inv = new Inventory(5);
  assert.equal(inv.reserve('a', 5), true);
  assert.equal(inv.reserve('b', 1), false);
  assert.equal(inv.available, 0);
  inv.release('a'); inv.release('a'); inv.release('missing');
  assert.equal(inv.available, 5);
}
{
  const inv = new Inventory(3);
  const order = new Order(inv, 'o2', 9);
  assert.equal(order.state, 'rejected');
  order.cancel();
  assert.equal(inv.available, 3);
}
console.log('held-out ok');
