import { describe, expect, it } from 'vitest';
import {
  SlotCache,
  estimatedSendMinutes,
  nextBusinessDate,
  nextFreeGridMinuteToday,
  parseTime,
  pickVariant,
  reserveSlotsForLead,
  rotationSeed,
  type PlanMailbox,
  type PlanStep,
  type ReserveArgs,
} from '../../src/modules/mailcrm/queue/placement';

/**
 * The queue's placement rules (docs/mailcrm.md §Queue), against Quickly's reserve_slots_for_lead.
 * 2026-12-07 is a Monday; the campaign sends Mon–Fri, 09:00–17:00.
 */

const WEEKDAYS = [0, 1, 2, 3, 4];
const campaign = { id: 'c1', sendingDays: WEEKDAYS, hoursStart: '09:00', hoursEnd: '17:00', timeZone: 'UTC' };
const mailbox = (id: string, perDay = 50, waitMinutes = 5, jitterSeconds = 0): PlanMailbox => ({
  id,
  waitMinutes,
  jitterSeconds,
  limitOn: () => perDay,
});
const step = (position: number, waitDays = 0, extra: Partial<PlanStep> = {}): PlanStep => ({
  id: `s${position}`,
  position,
  waitDays,
  sequenceType: 'standard',
  variantIds: [],
  ...extra,
});
const at = (date: string, hhmm: string) => {
  const [h, m] = hhmm.split(':').map(Number) as [number, number];
  return { date, seconds: h * 3600 + m * 60 };
};
const lead = (n: number) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;

function reserve(over: Partial<ReserveArgs>) {
  return reserveSlotsForLead({
    campaignLeadId: lead(0),
    campaign,
    mailboxes: [mailbox('m1')],
    steps: [step(0)],
    startDate: null,
    lastSentPosition: -1,
    preferredMailboxId: null,
    cache: new SlotCache(),
    horizonEnd: null,
    skipUnplaceable: false,
    now: at('2026-12-07', '08:00'),
    random: () => 0,
    ...over,
  });
}

describe('MailCRM placement helpers', () => {
  it('reads sending hours like Quickly', () => {
    expect(parseTime('09:30')).toBe(570);
    expect(parseTime('24:00')).toBe(23 * 60 + 59);
    expect(parseTime('bad')).toBe(540);
    expect(parseTime('25:00')).toBe(540);
  });

  it('puts the n-th send of a day on the grid, held at 23:59', () => {
    expect(estimatedSendMinutes(540, 5, 1)).toBe(540);
    expect(estimatedSendMinutes(540, 5, 3)).toBe(550);
    expect(estimatedSendMinutes(1430, 10, 3)).toBe(23 * 60 + 59);
  });

  it('counts waits in sending days', () => {
    expect(nextBusinessDate('2026-12-11', WEEKDAYS, 1)).toBe('2026-12-14'); // Fri + 1 → Mon
    expect(nextBusinessDate('2026-12-12', WEEKDAYS, 0)).toBe('2026-12-14'); // Sat → Mon
    expect(nextBusinessDate('2026-12-11', WEEKDAYS, 0)).toBe('2026-12-11');
    expect(nextBusinessDate('2026-12-10', WEEKDAYS, 3)).toBe('2026-12-15'); // Thu + 3 → Tue
  });

  it('finds the next free grid minute today after a minute of buffer', () => {
    const cache = new SlotCache();
    expect(nextFreeGridMinuteToday(cache, 'm1', '2026-12-07', 540, 1020, 5, at('2026-12-07', '10:02'))).toBe(605);
    cache.place('m1', '2026-12-07', 605, 0);
    expect(nextFreeGridMinuteToday(cache, 'm1', '2026-12-07', 540, 1020, 5, at('2026-12-07', '10:02'))).toBe(610);
    expect(nextFreeGridMinuteToday(cache, 'm1', '2026-12-07', 540, 1020, 5, at('2026-12-07', '17:00'))).toBeNull();
  });

  it('picks the default copy or an enabled variant, never one for a personalized step', () => {
    const s = step(0, 0, { variantIds: ['v1', 'v2'] });
    expect(pickVariant(s, () => 0)).toBeNull();
    expect(pickVariant(s, () => 0.99)).toBe('v2');
    expect(pickVariant({ ...s, sequenceType: 'personalized' }, () => 0.99)).toBeNull();
  });
});

describe('MailCRM reserveSlotsForLead', () => {
  it('places the first email at the window start and a follow-up wait_days sending days later', () => {
    const slots = reserve({ steps: [step(0), step(1, 2)] });
    expect(slots.map((s) => [s.stepPosition, s.scheduledDate, s.scheduledAt.toISOString(), s.positionInDay])).toEqual([
      [0, '2026-12-07', '2026-12-07T09:00:00.000Z', 1],
      [1, '2026-12-09', '2026-12-09T09:00:00.000Z', 1],
    ]);
  });

  it('packs a day to the mailbox limit, then moves to the next sending day', () => {
    const cache = new SlotCache();
    const mb = [mailbox('m1', 2)];
    const out = [1, 2, 3].flatMap((n) => reserve({ campaignLeadId: lead(n), mailboxes: mb, cache }));
    expect(out.map((s) => [s.scheduledDate, s.scheduledAt.toISOString().slice(11, 16)])).toEqual([
      ['2026-12-07', '09:00'],
      ['2026-12-07', '09:05'],
      ['2026-12-08', '09:00'],
    ]);
  });

  it('counts the load already planned and sent today', () => {
    const cache = new SlotCache();
    cache.seedSent('m1', '2026-12-07', 2);
    const [s] = reserve({ mailboxes: [mailbox('m1', 2)], cache });
    expect(s!.scheduledDate).toBe('2026-12-08');
  });

  it('never plans into the past today', () => {
    const [s] = reserve({ now: at('2026-12-07', '10:02') });
    expect(s!.scheduledAt.toISOString()).toBe('2026-12-07T10:05:00.000Z');
  });

  it('keeps the window end inclusive and moves on once it has passed', () => {
    expect(reserve({ now: at('2026-12-07', '16:58') })[0]!.scheduledAt.toISOString()).toBe('2026-12-07T17:00:00.000Z');
    expect(reserve({ now: at('2026-12-07', '17:00') })[0]!.scheduledAt.toISOString()).toBe('2026-12-08T09:00:00.000Z');
  });

  it('reads the window in the campaign timezone and stores UTC', () => {
    const [s] = reserve({ campaign: { ...campaign, timeZone: 'Asia/Kolkata' }, now: at('2026-12-07', '05:30') });
    expect(s!.scheduledAt.toISOString()).toBe('2026-12-07T03:30:00.000Z');
  });

  it('chains each send at least the wait after the previous, jitter included', () => {
    const cache = new SlotCache();
    const mb = [mailbox('m1', 50, 5, 60)];
    const out = [1, 2].flatMap((n) => reserve({ campaignLeadId: lead(n), mailboxes: mb, cache, random: () => 0.999 }));
    expect(out.map((s) => s.scheduledAt.toISOString().slice(11, 19))).toEqual(['09:01:00', '09:07:00']);
  });

  it('drops jitter that would pass the window end', () => {
    const [s] = reserve({ mailboxes: [mailbox('m1', 50, 5, 600)], now: at('2026-12-07', '16:58'), random: () => 0.999 });
    expect(s!.scheduledAt.toISOString()).toBe('2026-12-07T17:00:00.000Z');
  });

  it('keeps a lead on its mailbox and spreads new leads over the mailboxes', () => {
    const mbs = [mailbox('m1'), mailbox('m2')];
    expect(reserve({ mailboxes: mbs, steps: [step(0), step(1, 1)], preferredMailboxId: 'm2' }).map((s) => s.mailboxId)).toEqual(['m2', 'm2']);
    const cache = new SlotCache();
    const spread = [0, 1].map((n) => reserve({ campaignLeadId: lead(n), mailboxes: mbs, cache })[0]!.mailboxId);
    expect(spread).toEqual(['m1', 'm2']);
    expect(rotationSeed(lead(1)) % 2).toBe(1);
  });

  it('continues after the last sent step from the day it was sent', () => {
    const slots = reserve({ steps: [step(0), step(1, 2)], lastSentPosition: 0, startDate: '2026-12-07', now: at('2026-12-08', '08:00') });
    expect(slots.map((s) => [s.stepPosition, s.scheduledDate])).toEqual([[1, '2026-12-09']]);
  });

  it('keys slots on step position when ASAP leaves a personalized step out', () => {
    const slots = reserve({ steps: [step(0), step(2, 1)] });
    expect(slots.map((s) => s.stepPosition)).toEqual([0, 2]);
  });

  it('plans past the horizon but keeps only slots inside it', () => {
    const slots = reserve({ steps: [step(0), step(1, 5)], horizonEnd: '2026-12-08' });
    expect(slots.map((s) => s.stepPosition)).toEqual([0]);
  });

  it('ends the plan at a step it cannot place (v2) or skips it (legacy)', () => {
    const late: PlanMailbox = { ...mailbox('m1'), limitOn: (d) => (d < '2028-06-01' ? 0 : 50) };
    expect(reserve({ mailboxes: [late], steps: [step(0), step(1, 1)] })).toEqual([]);
    const legacy = reserve({ mailboxes: [late], steps: [step(0), step(1, 1)], skipUnplaceable: true });
    expect(legacy.map((s) => s.stepPosition)).toEqual([1]);
    expect(legacy[0]!.scheduledDate >= '2028-06-01').toBe(true);
  });

  it('assigns the variant when it plans the slot', () => {
    const [s] = reserve({ steps: [step(0, 0, { variantIds: ['v1'] })], random: () => 0.9 });
    expect(s!.variantId).toBe('v1');
  });
});
