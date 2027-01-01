import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { AuditLog } from '../src/audit-log.ts';
import { isKillSwitchEngaged, readKillSwitch, setKillSwitch } from '../src/kill-switch.ts';
import { TaskStore } from '../src/persistence.ts';
import { TaskRunner } from '../src/runtime.ts';
import { KillSwitchEngagedError } from '../src/kill-switch.ts';

let home: string;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'dae-audit-')); });
afterEach(() => { rmSync(home, { recursive: true, force: true }); });

describe('hash-chained audit log (Fase 4.3)', () => {
  test('append + verify: chain intact, seq and prev linked', () => {
    const log = new AuditLog(home);
    const a = log.append({ type: 'task.started', task_id: 't1' });
    const b = log.append({ type: 'kill_switch.engaged', actor: 'cli' });
    expect(b.seq).toBe(2);
    expect(b.prev).toBe(a.hash);
    expect(log.verify()).toMatchObject({ ok: true, entries: 2 });
  });

  test('tampering with an entry content is detected', () => {
    const log = new AuditLog(home);
    log.append({ type: 'task.started', task_id: 't1' });
    log.append({ type: 'kill_switch.engaged', actor: 'cli' });
    const lines = readFileSync(log.file, 'utf8').trim().split('\n');
    const first = JSON.parse(lines[0]!) as Record<string, unknown>;
    first.task_id = 'forged';
    writeFileSync(log.file, `${JSON.stringify(first)}\n${lines[1]}\n`);
    const result = log.verify();
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.brokenAtSeq).toBe(1);
  });

  test('deleting a middle entry is detected', () => {
    const log = new AuditLog(home);
    log.append({ type: 'a' });
    log.append({ type: 'b' });
    log.append({ type: 'c' });
    const lines = readFileSync(log.file, 'utf8').trim().split('\n');
    writeFileSync(log.file, `${lines[0]}\n${lines[2]}\n`);
    expect(log.verify().ok).toBe(false);
  });

  test('empty log verifies as ok with genesis head', () => {
    expect(new AuditLog(home).verify()).toMatchObject({ ok: true, entries: 0 });
  });
});

describe('kill switch (Fase 4.3)', () => {
  test('persisted state, explicit resume only, audited both ways', () => {
    expect(isKillSwitchEngaged(home)).toBe(false);
    setKillSwitch(home, true, { by: 'cli', reason: 'test' });
    expect(isKillSwitchEngaged(home)).toBe(true);
    expect(readKillSwitch(home)).toMatchObject({ engaged: true, by: 'cli', reason: 'test' });
    // A fresh reader (new process equivalent) sees the same state.
    expect(new TaskStore(home).isStopRequested('any-task')).toBe(true);
    setKillSwitch(home, false, { by: 'web' });
    expect(isKillSwitchEngaged(home)).toBe(false);
    expect(new TaskStore(home).isStopRequested('any-task')).toBe(false);
    const log = new AuditLog(home);
    expect(log.verify()).toMatchObject({ ok: true, entries: 2 });
    expect(log.entries().map((e) => e.type)).toEqual(['kill_switch.engaged', 'kill_switch.disengaged']);
  });

  test('TaskRunner.run refuses to start while engaged', async () => {
    const store = new TaskStore(home);
    setKillSwitch(home, true, { by: 'test' });
    const runner = new TaskRunner({ workspaceRoot: home, store });
    await expect(runner.run({ goal: 'do anything' })).rejects.toBeInstanceOf(KillSwitchEngagedError);
  });

  test('per-task cancel still works without the kill switch', () => {
    const store = new TaskStore(home);
    expect(store.isStopRequested('t1')).toBe(false);
    store.requestCancel('t1');
    expect(store.isStopRequested('t1')).toBe(true);
    expect(store.isStopRequested('t2')).toBe(false);
  });
});
