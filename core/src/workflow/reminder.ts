import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { writeFileAtomicSync } from "../fs-atomic.ts";
import { join } from "node:path";
import { appendEvent } from "./timeline.ts";
import type { TimelineEvent } from "./timeline.ts";
import type { RunContext } from "./types.ts";

/**
 * Dae Captain reminders & in-process scheduler (v2, Fase 4B).
 *
 * Design source: "Dae Captain - Master Design.md", Arsitektur Global
 * #8.2 (Pengingat & task terjadwal): "ingatkan saya ..." schedules a
 * reminder that fires later — the pill pulses and a chat message appears.
 * One-shot or repeating ("tiap Senin pagi"); scheduled tasks ("cek X tiap
 * jam 8 pagi") reuse the same mechanism with `repeat`.
 *
 * Persistence: one JSON file per reminder —
 * `<root>/workflow/reminders/<id>.json`. Synchronous fs, same pattern as
 * the run store. Corrupt files are skipped on scan, never thrown.
 *
 * SCHEDULER IS IN-PROCESS: `startScheduler()` runs a `setInterval` loop in
 * this process. Restarting the server restarts the scheduler; every tick
 * re-reads persisted data, so reminders survive restarts — but this is NOT
 * a system cron. While the server is down, due reminders fire on the first
 * tick after restart, and repeating reminders skip missed occurrences
 * (their next fire time is advanced past "now").
 *
 * Delivery to the pill/chat UI is a later phase (Fase 6/7). This module
 * exposes the `onDue` callback plus `emitReminderCreated`/`emitReminderDue`
 * helpers that record reminder lifecycle on the run timeline as `agent`
 * events with a `kind` marker — the 8-type timeline schema stays fixed.
 */

export type RepeatKind = "daily" | "weekly" | "hourly";

export function isRepeatKind(value: unknown): value is RepeatKind {
  return value === "daily" || value === "weekly" || value === "hourly";
}

/** Fixed step per repeat kind. Wall-clock drift (DST) is accepted. */
export const REPEAT_INTERVAL_MS: Record<RepeatKind, number> = {
  hourly: 3_600_000,
  daily: 86_400_000,
  weekly: 604_800_000,
};

export interface Reminder {
  id: string;
  userId: string;
  runId?: string;
  message: string;
  /** Epoch milliseconds when the reminder becomes due. */
  deliverAt: number;
  repeat?: RepeatKind;
  done: boolean;
  createdAt: number;
}

export interface ReminderInput {
  userId: string;
  message: string;
  deliverAt: number;
  repeat?: RepeatKind;
  /** Run that created this reminder (for timeline correlation). */
  runId?: string;
}

function isReminder(value: unknown): value is Reminder {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.id === "string" &&
    typeof v.userId === "string" &&
    typeof v.message === "string" &&
    typeof v.deliverAt === "number" &&
    Number.isFinite(v.deliverAt) &&
    typeof v.done === "boolean" &&
    typeof v.createdAt === "number" &&
    (v.repeat === undefined || isRepeatKind(v.repeat)) &&
    (v.runId === undefined || typeof v.runId === "string")
  );
}

/** UUIDs are hex+hyphens; strip anything else so ids can't escape the dir. */
function safeId(id: string): string {
  return id.replace(/[^a-zA-Z0-9-]/g, "");
}

export class ReminderStore {
  readonly root: string;

  constructor(root: string) {
    if (!root) throw new Error("reminder: root must be a non-empty string");
    this.root = root;
  }

  private dir(): string {
    return join(this.root, "workflow", "reminders");
  }

  private file(id: string): string {
    return join(this.dir(), `${safeId(id)}.json`);
  }

  /** Create and persist a reminder. Past `deliverAt` is allowed — it fires on the next tick. */
  scheduleReminder(input: ReminderInput): Reminder {
    const message = input.message?.trim();
    if (!message) {
      throw new Error("reminder: message must be a non-empty string");
    }
    if (!input.userId || input.userId.trim().length === 0) {
      throw new Error("reminder: userId must be a non-empty string");
    }
    if (!Number.isFinite(input.deliverAt)) {
      throw new Error("reminder: deliverAt must be a finite epoch-ms timestamp");
    }
    if (input.repeat !== undefined && !isRepeatKind(input.repeat)) {
      throw new Error(
        `reminder: repeat must be one of "daily"|"weekly"|"hourly", got ${JSON.stringify(input.repeat)}`,
      );
    }
    const reminder: Reminder = {
      id: randomUUID(),
      userId: input.userId,
      ...(input.runId ? { runId: input.runId } : {}),
      message,
      deliverAt: input.deliverAt,
      ...(input.repeat ? { repeat: input.repeat } : {}),
      done: false,
      createdAt: Date.now(),
    };
    this.saveReminder(reminder);
    return reminder;
  }

  /** Upsert a reminder by id. Used by the scheduler (done/advance) and by "tunda" edits. */
  saveReminder(reminder: Reminder): void {
    if (!isReminder(reminder)) throw new Error("reminder: invalid reminder object");
    mkdirSync(this.dir(), { recursive: true });
    writeFileAtomicSync(this.file(reminder.id), JSON.stringify(reminder, null, 2));
  }

  /** Unknown or corrupt ids return undefined, never throw. */
  getReminder(id: string): Reminder | undefined {
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(this.file(id), "utf8"));
    } catch {
      return undefined;
    }
    return isReminder(raw) ? raw : undefined;
  }

  /** Delete a reminder. Returns false when the id is unknown. */
  cancelReminder(id: string): boolean {
    if (!this.getReminder(id)) return false;
    try {
      rmSync(this.file(id), { force: true });
    } catch {
      return false;
    }
    return true;
  }

  /** Pending (not done) reminders for a user, soonest first. */
  listReminders(userId: string): Reminder[] {
    return this.all()
      .filter((r) => r.userId === userId && !r.done)
      .sort((a, b) => a.deliverAt - b.deliverAt || a.createdAt - b.createdAt);
  }

  /** Reminders whose time has come and that are not done yet, soonest first. */
  getDueReminders(now: number = Date.now()): Reminder[] {
    return this.all()
      .filter((r) => !r.done && r.deliverAt <= now)
      .sort((a, b) => a.deliverAt - b.deliverAt || a.createdAt - b.createdAt);
  }

  /** All parseable reminders. Unreadable/corrupt files are skipped. */
  private all(): Reminder[] {
    let files: string[];
    try {
      files = readdirSync(this.dir());
    } catch {
      return [];
    }
    const out: Reminder[] = [];
    for (const file of files) {
      if (!file.endsWith(".json")) continue;
      const r = this.getReminder(file.slice(0, -".json".length));
      if (r) out.push(r);
    }
    return out;
  }
}

// ---------------------------------------------------------------------------
// parseReminderRequest: deterministic Indonesian reminder parsing.
// Strict on purpose — returns null when the text is not clearly a reminder
// request instead of guessing (a null means "not a reminder", not "parse
// harder"). `now` is injectable for tests; wall-clock is local time.
// ---------------------------------------------------------------------------

export interface ParsedReminderRequest {
  message: string;
  /** Epoch ms, local wall-clock as written ("besok jam 9" = tomorrow 09:00). */
  deliverAt: number;
  repeat?: RepeatKind;
}

const TRIGGER_RE = /^(?:tolong[ \t]{1,8})?(?:ingetin|ingatkan)(?:[ \t]{1,8}(?:saya|aku|gue))?[ \t]{1,8}/i;

/** Jam default untuk penanda waktu tanpa angka ("besok pagi", "tiap Senin sore"). */
const PART_OF_DAY_HOUR: Record<string, number> = { pagi: 8, siang: 12, sore: 15, malam: 19 };

const WEEKDAY: Record<string, number> = {
  minggu: 0,
  senin: 1,
  selasa: 2,
  rabu: 3,
  kamis: 4,
  jumat: 5,
  sabtu: 6,
};

/**
 * Convert "jam H [qualifier]" to 24h. Bare "jam 9" = 09:00.
 * pagi: 12->0 | siang/sore: H<12 -> H+12 | malam: 12->0, H<12 -> H+12.
 * Returns null for out-of-range hours.
 */
function hour24(h: number, qualifier: string | undefined): number | null {
  if (!Number.isInteger(h) || h < 0 || h > 23) return null;
  switch (qualifier?.toLowerCase()) {
    case "pagi":
      return h === 12 ? 0 : h;
    case "siang":
    case "sore":
      return h < 12 ? h + 12 : h;
    case "malam":
      return h === 12 ? 0 : h < 12 ? h + 12 : h;
    default:
      return h;
  }
}

/** Local-time epoch ms: `addDays` from `base`, at hour:minute. */
function atLocal(base: Date, addDays: number, hour: number, minute = 0): number {
  const d = new Date(base.getTime());
  d.setDate(d.getDate() + addDays);
  d.setHours(hour, minute, 0, 0);
  return d.getTime();
}

type TimeSuffix = { hour: number; minute: number; consumed: number };

/**
 * Parse a trailing time phrase from word tokens: "jam H[.MM|:MM] [qualifier]"
 * or a bare qualifier ("pagi"). Token scan, not a lazy-quantifier regex —
 * the old `(.+?)\s+...` shapes were polynomial on user text (CodeQL).
 */
function readTimeSuffix(words: string[]): TimeSuffix | null {
  const lower = words.map((w) => w.toLowerCase());
  const last = lower[lower.length - 1];
  if (last && last in PART_OF_DAY_HOUR) {
    // "... jam 9 pagi" or bare "... pagi".
    if (lower.length >= 3 && lower[lower.length - 3] === "jam") {
      const hm = /^(\d{1,2})(?:[.:]([0-5]\d))?$/.exec(words[words.length - 2]!);
      if (!hm) return null;
      const hour = hour24(Number(hm[1]), last);
      return hour === null ? null : { hour, minute: hm[2] ? Number(hm[2]) : 0, consumed: 3 };
    }
    return { hour: PART_OF_DAY_HOUR[last]!, minute: 0, consumed: 1 };
  }
  if (lower.length >= 2 && lower[lower.length - 2] === "jam") {
    const hm = /^(\d{1,2})(?:[.:]([0-5]\d))?$/.exec(words[words.length - 1]!);
    if (!hm) return null;
    const hour = hour24(Number(hm[1]), undefined);
    return hour === null ? null : { hour, minute: hm[2] ? Number(hm[2]) : 0, consumed: 2 };
  }
  return null;
}

export function parseReminderRequest(
  text: string,
  now: number = Date.now(),
): ParsedReminderRequest | null {
  const normalized = text.trim().replace(/\s+/g, " ");
  const trigger = TRIGGER_RE.exec(normalized);
  if (!trigger) return null;
  const body = normalized.slice(trigger[0].length).trim();
  if (!body) return null;
  const base = new Date(now);
  const words = body.split(" ");
  const lower = words.map((w) => w.toLowerCase());

  // "ingatkan saya X dalam 30 menit" / "... dalam 2 jam"
  if (words.length >= 4 && lower[words.length - 3] === "dalam" && /^\d{1,9}$/.test(words[words.length - 2]!)
    && (lower[words.length - 1] === "menit" || lower[words.length - 1] === "jam")) {
    const message = words.slice(0, -3).join(" ").trim();
    const n = Number(words[words.length - 2]);
    if (!message || !Number.isFinite(n)) return null;
    const step = lower[words.length - 1] === "jam" ? 3_600_000 : 60_000;
    return { message, deliverAt: now + n * step };
  }

  const time = readTimeSuffix(words);
  if (!time) return null;
  const beforeTime = words.slice(0, words.length - time.consumed);
  const beforeLower = lower.slice(0, words.length - time.consumed);

  // "ingatkan saya X besok jam 9 [pagi]"
  if (beforeLower[beforeLower.length - 1] === "besok") {
    const message = beforeTime.slice(0, -1).join(" ").trim();
    if (!message) return null;
    return { message, deliverAt: atLocal(base, 1, time.hour, time.minute) };
  }

  // "ingatkan saya X tiap [hari] senin jam 8" — weekly; "tiap [hari] jam 8 pagi" — daily.
  const repeatAt = beforeLower.findIndex((w, i) => (w === "tiap" || w === "setiap") && i > 0);
  if (repeatAt > 0) {
    const message = beforeTime.slice(0, repeatAt).join(" ").trim();
    let rest = beforeLower.slice(repeatAt + 1);
    if (rest[0] === "hari") rest = rest.slice(1);
    if (!message) return null;
    if (rest.length === 0) {
      const candidate = atLocal(base, 0, time.hour, time.minute);
      return { message, deliverAt: candidate > now ? candidate : atLocal(base, 1, time.hour, time.minute), repeat: "daily" };
    }
    if (rest.length === 1 && rest[0]! in WEEKDAY) {
      const target = WEEKDAY[rest[0]!]!;
      const delta = (target - base.getDay() + 7) % 7;
      const candidate = atLocal(base, delta, time.hour, time.minute);
      return {
        message,
        deliverAt: candidate > now ? candidate : atLocal(base, delta + 7, time.hour, time.minute),
        repeat: "weekly",
      };
    }
  }

  return null;
}

// ---------------------------------------------------------------------------
// In-process scheduler.
// ---------------------------------------------------------------------------

export interface SchedulerOptions {
  root: string;
  /**
   * Called once per due reminder. The reminder's state (done / advanced
   * repeat) is persisted BEFORE this runs, so a throwing callback can
   * never cause a double delivery. Async callbacks are fire-and-forget;
   * rejections go to `onError`.
   */
  onDue: (reminder: Reminder) => void | Promise<void>;
  /** Tick interval; default 60s. */
  intervalMs?: number;
  /** Injectable clock (tests). */
  now?: () => number;
  /** Defaults to console.error. A throwing onError is swallowed. */
  onError?: (error: unknown, reminder: Reminder) => void;
}

export interface ReminderScheduler {
  stop(): void;
  /** Run one due-check immediately. Deterministic — tests use this. */
  tick(): void;
}

export function startScheduler(opts: SchedulerOptions): ReminderScheduler {
  const store = new ReminderStore(opts.root);
  const clock = opts.now ?? Date.now;
  const reportError =
    opts.onError ??
    ((error: unknown, reminder: Reminder) => {
      console.error(`reminder: onDue failed for "${reminder.message}":`, error);
    });

  function tick(): void {
    try {
      tickUnsafe();
    } catch (error) {
      // tick berjalan di callback setInterval: exception yang lolos dari sini = uncaughtException yang mematikan
      // seluruh server (mis. disk penuh saat saveReminder). Laporkan dan coba lagi pada tick berikutnya.
      try {
        reportError(error, { id: "tick", userId: "", message: "scheduler tick", deliverAt: 0, done: false, createdAt: 0 });
      } catch {
        /* jangan pernah menjatuhkan loop */
      }
    }
  }

  function tickUnsafe(): void {
    const now = clock();
    for (const reminder of store.getDueReminders(now)) {
      if (reminder.repeat) {
        // Skip missed occurrences; keep the reminder pending.
        const step = REPEAT_INTERVAL_MS[reminder.repeat];
        let next = reminder.deliverAt;
        let guard = 0;
        while (next <= now && guard++ < 100_000) next += step;
        reminder.deliverAt = next;
      } else {
        reminder.done = true;
      }
      store.saveReminder(reminder);
      try {
        const result = opts.onDue(reminder);
        if (
          result !== undefined &&
          result !== null &&
          typeof (result as Promise<void>).catch === "function"
        ) {
          (result as Promise<void>).catch((error: unknown) => {
            try {
              reportError(error, reminder);
            } catch {
              // Never let error reporting break the tick loop.
            }
          });
        }
      } catch (error) {
        try {
          reportError(error, reminder);
        } catch {
          // Never let error reporting break the tick loop.
        }
      }
    }
  }

  const timer = setInterval(tick, opts.intervalMs ?? 60_000);
  // The scheduler must not keep the process (or a test runner) alive.
  if (typeof timer.unref === "function") timer.unref();
  return {
    stop: () => clearInterval(timer),
    tick,
  };
}

// ---------------------------------------------------------------------------
// Timeline integration: reminder lifecycle as `agent` events with a `kind`
// marker (the 8-type schema stays fixed — no new event type).
// ---------------------------------------------------------------------------

function formatLocal(ts: number): string {
  const d = new Date(ts);
  const p = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

const REPEAT_LABEL: Record<RepeatKind, string> = {
  hourly: "setiap jam",
  daily: "harian",
  weekly: "mingguan",
};

/** Record on the run timeline that a reminder was scheduled. */
export function emitReminderCreated(
  run: RunContext,
  reminder: Reminder,
): TimelineEvent<"agent"> {
  const repeat = reminder.repeat ? ` (${REPEAT_LABEL[reminder.repeat]})` : "";
  return appendEvent(run, "agent", {
    text: `⏰ Pengingat dibuat: "${reminder.message}" — ${formatLocal(reminder.deliverAt)}${repeat}`,
    kind: "reminder_created",
    reminderId: reminder.id,
  });
}

/** Record on the run timeline that a reminder fired. */
export function emitReminderDue(
  run: RunContext,
  reminder: Reminder,
): TimelineEvent<"agent"> {
  return appendEvent(run, "agent", {
    text: `⏰ Waktunya: ${reminder.message}`,
    kind: "reminder_due",
    reminderId: reminder.id,
  });
}
