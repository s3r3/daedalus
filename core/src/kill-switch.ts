import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AuditLog } from './audit-log.ts';

/**
 * Kill switch (Fase 4.3): one persisted flag that stops ALL agent
 * execution.
 *
 * State lives at `<daedalusHome>/kill-switch.json` so it survives
 * restarts and works cross-process: engaging it from the CLI stops a
 * running daemon's tasks at their next checkpoint (every engine polls
 * TaskStore.isStopRequested, which includes this flag), and
 * TaskRunner.run refuses to start anything while it is engaged.
 * Resuming is always explicit — nothing auto-clears the flag.
 * Every engage/disengage is written to the hash-chained audit log.
 */

export type KillSwitchState = {
  engaged: boolean;
  at?: string;
  by?: string;
  reason?: string;
};

export function killSwitchFile(daedalusHome: string): string {
  return join(daedalusHome, 'kill-switch.json');
}

export function readKillSwitch(daedalusHome: string): KillSwitchState {
  try {
    const parsed = JSON.parse(readFileSync(killSwitchFile(daedalusHome), 'utf8')) as Partial<KillSwitchState>;
    return { engaged: parsed.engaged === true, at: parsed.at, by: parsed.by, reason: parsed.reason };
  } catch {
    return { engaged: false };
  }
}

export function isKillSwitchEngaged(daedalusHome: string): boolean {
  return readKillSwitch(daedalusHome).engaged;
}

export function setKillSwitch(
  daedalusHome: string,
  engaged: boolean,
  options: { by?: string; reason?: string } = {},
): KillSwitchState {
  const state: KillSwitchState = {
    engaged,
    at: new Date().toISOString(),
    ...(options.by ? { by: options.by } : {}),
    ...(options.reason ? { reason: options.reason } : {}),
  };
  mkdirSync(daedalusHome, { recursive: true });
  writeFileSync(killSwitchFile(daedalusHome), `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  new AuditLog(daedalusHome).append({
    type: engaged ? 'kill_switch.engaged' : 'kill_switch.disengaged',
    actor: options.by,
    detail: options.reason ? { reason: options.reason } : undefined,
  });
  return state;
}

export class KillSwitchEngagedError extends Error {
  constructor(state: KillSwitchState) {
    super(
      `kill switch is engaged${state.by ? ` by ${state.by}` : ''}${state.at ? ` at ${state.at}` : ''}` +
      `${state.reason ? ` (${state.reason})` : ''} — agent execution is stopped. ` +
      'Resume explicitly with `daedalus kill-switch off` or the Web/API control.',
    );
    this.name = 'KillSwitchEngagedError';
  }
}
