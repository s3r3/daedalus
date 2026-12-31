import assert from 'node:assert/strict';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const ws = process.argv[2];
const imp = (p) => import(pathToFileURL(join(ws, p)).href);
const { Emitter } = await imp('src/emitter.js');
{
  const e = new Emitter(); let calls = 0;
  const handler = () => calls++;
  e.once('x', handler); e.off('x', handler); e.emit('x');
  assert.equal(calls, 0);
}
{
  const e = new Emitter(); const seen = [];
  e.on('x', () => { seen.push('a'); e.on('x', () => seen.push('late')); });
  e.emit('x');
  assert.deepEqual(seen, ['a']);
  e.emit('x');
  assert.deepEqual(seen, ['a', 'a', 'late']);
}
{
  const e = new Emitter(); let calls = 0;
  e.once('x', () => { calls++; e.emit('x'); });
  e.emit('x'); e.emit('x');
  assert.equal(calls, 1);
}
{
  const e = new Emitter(); let calls = 0;
  const handler = () => calls++;
  e.on('x', handler); e.emit('x'); e.off('x', handler); e.emit('x');
  assert.equal(calls, 1);
}
console.log('held-out ok');
