import assert from 'node:assert/strict';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const ws = process.argv[2];
const imp = (p) => import(pathToFileURL(join(ws, p)).href);
const { JobQueue } = await imp('src/queue.js');
const { nextJob } = await imp('src/worker.js');
{
  const q = new JobQueue(1000);
  q.enqueue({ id: 'a', priority: 1 }, 0);
  q.enqueue({ id: 'b', priority: 1 }, 10);
  q.enqueue({ id: 'c', priority: 5 }, 20);
  assert.equal(nextJob(q, 30), 'c');
  assert.equal(nextJob(q, 30), 'a');
  assert.equal(nextJob(q, 30), 'b');
  assert.equal(nextJob(q, 30), null);
}
{
  const q = new JobQueue(1000);
  q.enqueue({ id: 'low', priority: 0 }, 0);
  q.enqueue({ id: 'high', priority: 3 }, 2500);
  // low waited 3000ms -> effective 3, ties with high, earlier arrival wins
  assert.equal(nextJob(q, 3000), 'low');
  assert.equal(nextJob(q, 3000), 'high');
}
{
  const q = new JobQueue(1000);
  q.enqueue({ id: 'low', priority: 0 }, 0);
  q.enqueue({ id: 'high', priority: 3 }, 100);
  assert.equal(nextJob(q, 500), 'high');
}
console.log('held-out ok');
