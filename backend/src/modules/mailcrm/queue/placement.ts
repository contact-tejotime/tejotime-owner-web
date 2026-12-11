import { addDays, wallSecondsToUtc, weekdayOf } from '../time';

/**
 * Where and when one lead's emails go (docs/mailcrm.md §Queue): a port of Quickly's
 * reserve_slots_for_lead (queue_logic.py), with no database in it. The planner (planner.ts) loads
 * the campaign, its mailboxes and the existing load into a SlotCache, calls this once per lead and
 * writes the slots it returns.
 *
 * All times here are the campaign's WALL clock ("wall ms": the local date and time written as if it
 * were UTC), so day boundaries and the sending window are plain arithmetic; a slot is converted to a
 * real instant only when it is emitted.
 *
 * The rules, as in Quickly:
 *  - A lead keeps one mailbox for its whole sequence: the one it was last sent from, else the one its
 *    first planned slot uses, else the first with room, rotating from a per-lead start so leads spread.
 *  - A new multi-step lead looks up to 30 sending days ahead for a day with room ("rule 6": only the
 *    next unsent step decides the start day; later steps find their own day as they are placed).
 *  - The first email packs days to capacity; a follow-up goes `wait_days` SENDING days after the
 *    previous one and moves one sending day at a time while its mailbox is full that day.
 *  - Within a day sends sit on a grid (window start + (n−1) × the mailbox's wait), chained at least
 *    `wait` after the previous send, plus random jitter that is dropped if it would pass the window.
 *  - Today never plans into the past: 1 minute of buffer, the next free grid minute.
 *  - A step that finds no day within 365 sending days ends the lead's plan (v2), or is skipped and the
 *    next step tried (legacy).
 *  - v2 plans only up to the horizon; later slots are evaluated (so the chain is right) but not kept.
 *
 * Differences from Quickly, on purpose:
 *  - Slots are keyed on the step's POSITION. In ASAP mode Quickly used the index into the lead's
 *    filtered step list, which pointed at the wrong step once a personalized step was skipped.
 *  - A send time chained past midnight counts as past the window (Quickly compared times of day only).
 */

const MAX_PLACEMENT_BUSINESS_DAYS = 365;
const LOOKAHEAD_BUSINESS_DAYS = 30;
const DEFAULT_START = 9 * 60;
const LAST_MINUTE = 23 * 60 + 59;
const DEFAULT_SENDING_DAYS = [0, 1, 2, 3, 4];

export interface PlanCampaign {
  id: string;
  sendingDays: number[];
  hoursStart: string;
  hoursEnd: string;
  timeZone: string;
}

export interface PlanMailbox {
  id: string;
  waitMinutes: number;
  jitterSeconds: number;
  /** The warm-up-aware daily limit on a campaign-local date. */
  limitOn: (date: string) => number;
}

export interface PlanStep {
  id: string;
  position: number;
  waitDays: number;
  sequenceType: string;
  /** Enabled A/B variants; the default copy is one more equal option. */
  variantIds: string[];
}

export interface PlannedSlot {
  campaignLeadId: string;
  campaignId: string;
  stepPosition: number;
  mailboxId: string;
  scheduledDate: string;
  positionInDay: number;
  scheduledAt: Date;
  variantId: string | null;
}

/** "HH:MM" → minutes since midnight; "24:00" is 23:59; anything unreadable is 09:00 (Quickly's _parse_time). */
export function parseTime(raw: string | null | undefined): number {
  const m = /^\s*(\d{1,2}):(\d{1,2})\s*$/.exec(raw ?? '');
  if (!m) return DEFAULT_START;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h === 24 && min === 0) return LAST_MINUTE;
  if (h > 23 || min > 59) return DEFAULT_START;
  return h * 60 + min;
}

/** The grid minute of the n-th send of a day (1-based), held at 23:59. */
export function estimatedSendMinutes(startMinutes: number, waitMinutes: number, positionInDay: number): number {
  const total = startMinutes + (positionInDay - 1) * waitMinutes;
  return total >= 24 * 60 ? LAST_MINUTE : total;
}

const onDays = (date: string, days: number[]) => days.includes(weekdayOf(date));

/** `delta` sending days after `from`; with delta ≤ 0, `from` itself if it is a sending day, else the next one. */
export function nextBusinessDate(from: string, sendingDays: number[], delta: number): string {
  let d = from;
  if (delta <= 0) {
    while (!onDays(d, sendingDays)) d = addDays(d, 1);
    return d;
  }
  let counted = 0;
  while (counted < delta) {
    d = addDays(d, 1);
    if (onDays(d, sendingDays)) counted++;
  }
  return d;
}

export const wallMs = (date: string, seconds: number): number => Date.parse(`${date}T00:00:00Z`) + seconds * 1000;
const wallDate = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const wallSeconds = (ms: number): number => Math.floor((ms - Date.parse(`${wallDate(ms)}T00:00:00Z`)) / 1000);

/**
 * The planned load per mailbox and campaign-local day: how many sends, which grid minutes are taken,
 * and the latest send time (so the next one chains off the real, jittered time). Seeded from the
 * slots already in the database and today's sends, then updated as slots are placed, so leads placed
 * later in the same pass see the ones placed earlier.
 */
export class SlotCache {
  private readonly counts = new Map<string, number>();
  private readonly minutes = new Map<string, Set<number>>();
  private readonly last = new Map<string, number>();

  private static key(mailboxId: string, date: string): string {
    return `${mailboxId}|${date}`;
  }

  count(mailboxId: string, date: string): number {
    return this.counts.get(SlotCache.key(mailboxId, date)) ?? 0;
  }

  takenMinutes(mailboxId: string, date: string): ReadonlySet<number> {
    return this.minutes.get(SlotCache.key(mailboxId, date)) ?? new Set();
  }

  lastSend(mailboxId: string, date: string): number | undefined {
    return this.last.get(SlotCache.key(mailboxId, date));
  }

  /** `n` existing slots in one minute; `latestWallMs` the latest of them. */
  seedSlots(mailboxId: string, date: string, minute: number, n: number, latestWallMs: number): void {
    const k = SlotCache.key(mailboxId, date);
    this.counts.set(k, (this.counts.get(k) ?? 0) + n);
    let set = this.minutes.get(k);
    if (!set) this.minutes.set(k, (set = new Set()));
    set.add(minute);
    const prev = this.last.get(k);
    if (prev === undefined || latestWallMs > prev) this.last.set(k, latestWallMs);
  }

  /** Emails already sent today take capacity, though their slots are gone. */
  seedSent(mailboxId: string, date: string, n: number): void {
    const k = SlotCache.key(mailboxId, date);
    this.counts.set(k, (this.counts.get(k) ?? 0) + n);
  }

  place(mailboxId: string, date: string, gridMinute: number, sendWallMs: number): void {
    const k = SlotCache.key(mailboxId, date);
    this.counts.set(k, (this.counts.get(k) ?? 0) + 1);
    let set = this.minutes.get(k);
    if (!set) this.minutes.set(k, (set = new Set()));
    set.add(gridMinute);
    this.last.set(k, sendWallMs);
  }
}

/** The first free grid minute left today at or after now (+1 minute), or null when the window is spent. */
export function nextFreeGridMinuteToday(
  cache: SlotCache,
  mailboxId: string,
  day: string,
  startMinutes: number,
  endMinutes: number,
  waitMinutes: number,
  now: { date: string; seconds: number },
): number | null {
  // A mailbox may allow back-to-back sends; the grid still needs a non-zero step.
  const wait = Math.max(1, Math.trunc(waitMinutes || 0));
  const nowMin = now.date === day ? Math.floor(now.seconds / 60) + 1 : 0;
  const taken = cache.takenMinutes(mailboxId, day);
  const base = Math.max(nowMin, startMinutes);
  const k = base <= startMinutes ? 0 : Math.ceil((base - startMinutes) / wait);
  for (let c = startMinutes + k * wait; c <= endMinutes; c += wait) {
    if (!taken.has(c) && c >= nowMin) return c;
  }
  return null;
}

/** Stable per-lead number for spreading leads over mailboxes (Quickly used the integer id). */
export function rotationSeed(id: string): number {
  const hex = id.replace(/[^0-9a-f]/gi, '').slice(-8);
  return hex ? parseInt(hex, 16) : 0;
}

export function pickVariant(step: PlanStep, random: () => number): string | null {
  if (step.sequenceType === 'personalized' || step.variantIds.length === 0) return null;
  const options: (string | null)[] = [null, ...step.variantIds];
  return options[Math.floor(random() * options.length)] ?? null;
}

export interface ReserveArgs {
  campaignLeadId: string;
  campaign: PlanCampaign;
  mailboxes: PlanMailbox[];
  /** This lead's steps in position order (ASAP mode leaves out personalized steps not yet written). */
  steps: PlanStep[];
  /** Campaign-local date to start from: the last send's date, else today. */
  startDate: string | null;
  /** Position of the last step sent to this lead in this campaign; −1 for none. */
  lastSentPosition: number;
  /** Keep the lead on this mailbox (its earlier sends or plan). */
  preferredMailboxId: string | null;
  cache: SlotCache;
  /** Last campaign-local date to keep slots for; null = no horizon (legacy). */
  horizonEnd: string | null;
  /** Legacy: skip a step that can't be placed and try the next one; v2 ends the plan there. */
  skipUnplaceable: boolean;
  /** Campaign-local wall clock now. */
  now: { date: string; seconds: number };
  random?: () => number;
}

export function reserveSlotsForLead(a: ReserveArgs): PlannedSlot[] {
  const random = a.random ?? Math.random;
  const days = a.campaign.sendingDays.length ? a.campaign.sendingDays : DEFAULT_SENDING_DAYS;
  if (!a.mailboxes.length || !a.steps.length) return [];

  // Keep each step's index in the lead's list: the first of the list is packed, the rest are follow-ups.
  const toSchedule = a.steps.map((step, index) => ({ step, index })).filter((x) => x.step.position > a.lastSentPosition);
  if (!toSchedule.length) return [];

  let inboxes = a.mailboxes;
  let locked: string | null = null;
  if (a.preferredMailboxId && inboxes.some((m) => m.id === a.preferredMailboxId)) {
    locked = a.preferredMailboxId;
    inboxes = inboxes.filter((m) => m.id === locked);
  }

  const seed = rotationSeed(a.campaignLeadId);
  const today = a.now.date;
  let current = nextBusinessDate(a.startDate ?? today, days, 0);
  if (current < today) current = nextBusinessDate(today, days, 0);
  const scheduledDates: string[] = [];
  let roundRobin = seed % inboxes.length;

  const startMin = parseTime(a.campaign.hoursStart);
  const endMin = parseTime(a.campaign.hoursEnd);
  const hasRoom = (m: PlanMailbox, date: string) => a.cache.count(m.id, date) < m.limitOn(date);

  // Rule 6: a new multi-step lead starts on the first day its next step has room.
  if (a.lastSentPosition === -1 && toSchedule.length > 1) {
    const original = current;
    let found = false;
    for (let attempt = 0; attempt < LOOKAHEAD_BUSINESS_DAYS && !found; attempt++) {
      if (locked !== null) {
        found = inboxes.some((m) => hasRoom(m, current));
      } else {
        const startIdx = seed % inboxes.length;
        const rotated = [...inboxes.slice(startIdx), ...inboxes.slice(0, startIdx)];
        const fit = rotated.find((m) => hasRoom(m, current));
        if (fit) {
          locked = fit.id;
          inboxes = [fit];
          found = true;
        }
      }
      if (!found) current = nextBusinessDate(current, days, 1);
    }
    if (!found) current = original;
  }

  const nextDay = (d: string) => nextBusinessDate(addDays(d, 1), days, 0);
  const out: PlannedSlot[] = [];

  for (const { step, index } of toSchedule) {
    const isFollowUp = index > 0;
    if (isFollowUp) {
      const prev =
        scheduledDates.length > 0
          ? scheduledDates[scheduledDates.length - 1]!
          : a.lastSentPosition >= 0 && a.startDate
            ? a.startDate
            : current;
      current = nextBusinessDate(prev, days, step.waitDays);
    }
    if (current < today) current = nextBusinessDate(today, days, 0);

    let scheduled = false;
    for (let safety = 0; safety < MAX_PLACEMENT_BUSINESS_DAYS; safety++) {
      const candidates = locked !== null ? inboxes.filter((m) => m.id === locked) : inboxes;
      let picked: PlanMailbox | null = null;
      for (let i = 0; i < candidates.length; i++) {
        const m = candidates[(roundRobin + i) % candidates.length]!;
        if (hasRoom(m, current)) {
          picked = m;
          break;
        }
      }
      if (!picked) {
        current = nextDay(current);
        continue;
      }
      if (locked === null) locked = picked.id;

      const wait = picked.waitMinutes;
      const pos = a.cache.count(picked.id, current) + 1;
      const last = a.cache.lastSend(picked.id, current);
      const endBoundary = wallMs(current, endMin * 60);
      const est = estimatedSendMinutes(startMin, wait, pos);

      let base: number;
      let gridMinute: number;
      if (current === today && est * 60 <= a.now.seconds) {
        // The grid time has passed: take the next free grid minute still ahead today.
        const free = nextFreeGridMinuteToday(a.cache, picked.id, today, startMin, endMin, wait, a.now);
        if (free === null) {
          current = nextDay(current);
          continue;
        }
        const grid = wallMs(today, free * 60);
        base = last !== undefined ? Math.max(grid, last + wait * 60_000) : grid;
        gridMinute = free;
      } else {
        base = last !== undefined ? last + wait * 60_000 : wallMs(current, est * 60);
        gridMinute = est;
      }
      if (base > endBoundary) {
        current = nextDay(current);
        continue;
      }
      let send = base;
      if (picked.jitterSeconds > 0) {
        send = base + Math.floor(random() * (picked.jitterSeconds + 1)) * 1000;
        if (send > endBoundary) send = base;
      }

      if (a.horizonEnd === null || current <= a.horizonEnd) {
        out.push({
          campaignLeadId: a.campaignLeadId,
          campaignId: a.campaign.id,
          stepPosition: step.position,
          mailboxId: picked.id,
          scheduledDate: current,
          positionInDay: pos,
          scheduledAt: wallSecondsToUtc(wallDate(send), wallSeconds(send), a.campaign.timeZone),
          variantId: pickVariant(step, random),
        });
        a.cache.place(picked.id, current, gridMinute, send);
      }
      scheduledDates.push(current);
      roundRobin = (inboxes.indexOf(picked) + 1) % inboxes.length;
      scheduled = true;
      break;
    }

    // A later step without this one would send into a thread that never started.
    if (!scheduled && !a.skipUnplaceable) break;
  }
  return out;
}
