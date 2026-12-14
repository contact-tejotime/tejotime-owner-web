import { describe, expect, it } from 'vitest';
import {
  HEADER_REUSE_DAYS,
  MAX_CAMPAIGN_ATTEMPTS,
  addDays,
  batchStatus,
  campaignExclusions,
  dailyQuota,
  defaultSchedule,
  estimatedDays,
  extendSchedule,
  firstBatchDate,
  headerMediaIdOf,
  instantToLocal,
  isCalendarDate,
  isTimeZone,
  localToInstant,
  pickWithinQuota,
  rescheduleFrom,
  retryBatchSlot,
  retryVerdict,
  reusableHeader,
  sendTimeMinutes,
  splitBatches,
  type RetryInput,
} from '../../src/lib/wacrm-campaign';

/** WACRM Campaigns' rules (src/lib/wacrm-campaign.ts, docs/wacrm.md "Campaigns"). */

describe('splitBatches', () => {
  it('1,100 stores at 200 a batch are batches 1–6: 200 × 5, then 100', () => {
    expect(splitBatches(1100, 200)).toEqual([200, 200, 200, 200, 200, 100]);
  });

  it('an exact multiple has no short last batch', () => {
    expect(splitBatches(1000, 200)).toEqual([200, 200, 200, 200, 200]);
  });

  it('fewer stores than a batch is one batch of them all', () => {
    expect(splitBatches(37, 200)).toEqual([37]);
  });

  it('a batch of 1 is one store per batch', () => {
    expect(splitBatches(3, 1)).toEqual([1, 1, 1]);
  });

  it('no stores, no batches', () => {
    expect(splitBatches(0, 200)).toEqual([]);
  });

  it('every store is in exactly one batch', () => {
    for (const [total, size] of [
      [1100, 200],
      [4999, 250],
      [5000, 5000],
      [7, 3],
    ]) {
      const sizes = splitBatches(total, size);
      expect(sizes.reduce((a, b) => a + b, 0)).toBe(total);
      expect(sizes.every((s) => s >= 1 && s <= size)).toBe(true);
    }
  });

  it('refuses a batch size below 1 or not whole', () => {
    expect(() => splitBatches(10, 0)).toThrow(RangeError);
    expect(() => splitBatches(10, 2.5)).toThrow(RangeError);
  });
});

describe('estimatedDays', () => {
  it('one batch a day when a batch fits the daily cap', () => {
    expect(estimatedDays(splitBatches(1100, 200), 200)).toBe(6);
  });

  it('a batch bigger than the cap takes as many days as it needs', () => {
    expect(estimatedDays([500, 100], 200)).toBe(3 + 1);
  });
});

describe('campaignExclusions', () => {
  const judged = [
    { id: 'a', exclusion: null },
    { id: 'b', exclusion: 'opted_out' },
    { id: 'c', exclusion: null },
    { id: 'd', exclusion: 'invalid' },
    { id: 'e', exclusion: 'duplicate' },
    { id: 'f', exclusion: null },
    { id: 'g', exclusion: 'other_country' },
  ];

  it('keeps the stores that can be messaged, in order, with the toggle on', () => {
    const out = campaignExclusions(judged, new Set(['c']), true);
    expect(out.included).toEqual(['a', 'f']);
    expect(out.reasons.get('c')).toBe('already_received');
    expect(out.counts).toEqual({ opted_out: 1, invalid: 1, duplicate: 1, other_country: 1, already_received: 1, demo: 0 });
  });

  it('with the toggle off, a store that already got the template is kept', () => {
    const out = campaignExclusions(judged, new Set(['c']), false);
    expect(out.included).toEqual(['a', 'c', 'f']);
    expect(out.counts.already_received).toBe(0);
  });

  it('a store already left out keeps its own reason, not "already received"', () => {
    const out = campaignExclusions(judged, new Set(['b', 'd']), true);
    expect(out.reasons.get('b')).toBe('opted_out');
    expect(out.reasons.get('d')).toBe('invalid');
    expect(out.counts.already_received).toBe(0);
  });

  it('counts the "1,100 selected · 18 removed (10 opted out, 5 invalid, 3 duplicates)" line', () => {
    const rows = [
      ...Array.from({ length: 1100 }, (_, i) => ({ id: `ok${i}`, exclusion: null })),
      ...Array.from({ length: 10 }, (_, i) => ({ id: `o${i}`, exclusion: 'opted_out' })),
      ...Array.from({ length: 5 }, (_, i) => ({ id: `i${i}`, exclusion: 'invalid' })),
      ...Array.from({ length: 3 }, (_, i) => ({ id: `d${i}`, exclusion: 'duplicate' })),
    ];
    const out = campaignExclusions(rows, new Set(), true);
    expect(out.included).toHaveLength(1100);
    expect(Object.values(out.counts).reduce((a, b) => a + b, 0)).toBe(18);
    expect(out.counts).toMatchObject({ opted_out: 10, invalid: 5, duplicate: 3 });
  });
});

describe('dailyQuota', () => {
  const recent = new Set(['911', '912', '913']);

  it('is the cap minus the unique numbers reached in the last 24 hours', () => {
    expect(dailyQuota(200, recent, [])).toEqual({ cap: 200, used: 3, remaining: 197, needed: 0, fits: true });
  });

  it('a number already reached in the window costs nothing more', () => {
    const q = dailyQuota(5, recent, ['911', '912', '921', '922']);
    expect(q.needed).toBe(2);
    expect(q.remaining).toBe(2);
    expect(q.fits).toBe(true);
  });

  it('a batch bigger than what is left does not fit', () => {
    const batch = Array.from({ length: 200 }, (_, i) => `91${1000 + i}`);
    const q = dailyQuota(250, new Set(Array.from({ length: 200 }, (_, i) => `90${i}`)), batch);
    expect(q).toMatchObject({ remaining: 50, needed: 200, fits: false });
  });

  it('never goes below zero when more numbers were reached than the cap', () => {
    expect(dailyQuota(2, recent, ['99']).remaining).toBe(0);
  });

  it('counts a number twice in the batch once', () => {
    expect(dailyQuota(10, new Set(), ['1', '1', '2']).needed).toBe(2);
  });
});

describe("the client's case (2026-12-14): Batch 3 after Batch 2 and one store of Batch 1", () => {
  it('a limit of 250 with 200 + 1 numbers used leaves 49, and Send only 49 takes 49 of Batch 3', () => {
    const batch1 = ['919800000000'];
    const batch2 = Array.from({ length: 200 }, (_, i) => `9198100${String(i).padStart(5, '0')}`);
    const batch3 = Array.from({ length: 200 }, (_, i) => `9198200${String(i).padStart(5, '0')}`);
    const recent = new Set([...batch1, ...batch2]);
    const q = dailyQuota(250, recent, batch3);
    expect(q).toEqual({ cap: 250, used: 201, remaining: 49, needed: 200, fits: false });
    const picked = pickWithinQuota(batch3.map((phone) => ({ phone })), recent, q.remaining);
    expect(picked).toHaveLength(49);
    expect(picked.map((p) => p.phone)).toEqual(batch3.slice(0, 49));
    // And after those 49 nothing is left today.
    expect(dailyQuota(250, new Set([...recent, ...batch3.slice(0, 49)]), batch3.slice(49)).remaining).toBe(0);
  });
});

describe('pickWithinQuota ("Send only N now")', () => {
  const items = ['a', 'b', 'old', 'c', 'd'].map((phone) => ({ phone }));

  it('takes the first N new numbers in order', () => {
    expect(pickWithinQuota(items, new Set(), 2).map((i) => i.phone)).toEqual(['a', 'b']);
  });

  it('a number already reached rides free, even after the allowance runs out', () => {
    expect(pickWithinQuota(items, new Set(['old']), 2).map((i) => i.phone)).toEqual(['a', 'b', 'old']);
  });

  it('nothing new when nothing is left', () => {
    expect(pickWithinQuota(items, new Set(), 0)).toEqual([]);
  });
});

describe('retryVerdict', () => {
  const failedAt = new Date('2026-12-10T10:00:00Z');
  const at = (hours: number) => new Date(failedAt.getTime() + hours * 3600_000);
  const base: RetryInput = {
    state: 'sent',
    messageStatus: 'failed',
    errorCode: '131000',
    failedAt,
    attempts: 1,
    everDelivered: false,
    undeliverableFailures: 0,
  };
  const v = (over: Partial<RetryInput>, hours = 1) => retryVerdict({ ...base, ...over }, at(hours));

  it('only a failed message can be retried', () => {
    expect(v({ messageStatus: 'delivered' }).kind).toBe('never');
    expect(v({ state: 'pending', messageStatus: null }).kind).toBe('never');
    expect(v({ messageStatus: 'skipped', errorCode: 'opted_out' }).kind).toBe('never');
  });

  it('never resends to a store whose message was delivered', () => {
    expect(v({ everDelivered: true })).toMatchObject({ kind: 'never', reason: 'delivered' });
  });

  it('at most 3 sends per store per campaign', () => {
    expect(MAX_CAMPAIGN_ATTEMPTS).toBe(3);
    expect(v({ attempts: 2 }).kind).toBe('now');
    expect(v({ attempts: 3 })).toMatchObject({ kind: 'never', reason: 'max_attempts' });
  });

  it('131026: one retry once 24 hours have passed', () => {
    expect(v({ errorCode: '131026', undeliverableFailures: 1 }, 23)).toMatchObject({ kind: 'after', reason: 'wait_24h', at: at(24) });
    expect(v({ errorCode: '131026', undeliverableFailures: 1 }, 25)).toMatchObject({ kind: 'now', inRetryAll: true });
  });

  it('131026 a second time: Undeliverable, and stop', () => {
    expect(v({ errorCode: '131026', undeliverableFailures: 2, attempts: 2 }, 48)).toMatchObject({
      kind: 'never',
      reason: 'undeliverable',
      undeliverable: true,
    });
    expect(v({ state: 'undeliverable' })).toMatchObject({ kind: 'never', undeliverable: true });
  });

  it('131049 (per-person marketing limit): only after at least 24 hours', () => {
    expect(v({ errorCode: '131049' }, 23.9)).toMatchObject({ kind: 'after', at: at(24) });
    expect(v({ errorCode: '131049' }, 24)).toMatchObject({ kind: 'now', inRetryAll: true });
  });

  it('131048 (spam rate limit): never in "Retry all", and the page asks to check quality', () => {
    expect(v({ errorCode: '131048' })).toMatchObject({ kind: 'now', inRetryAll: false, action: 'check_quality', reason: 'quality' });
  });

  it('130429 / 131056 (throughput): retryable now — the sender already backed off', () => {
    expect(v({ errorCode: '130429' })).toMatchObject({ kind: 'now', inRetryAll: true, reason: 'throttled' });
    expect(v({ errorCode: '131056' })).toMatchObject({ kind: 'now', inRetryAll: true });
  });

  it('a bad number: no retry; mark it invalid or edit the contact', () => {
    for (const code of ['133010', '131021', '100']) {
      expect(v({ errorCode: code })).toMatchObject({ kind: 'never', reason: 'bad_number', action: 'mark_invalid' });
    }
  });

  it('bad parameters / template problems: no retry', () => {
    for (const code of ['132000', '132012', '131008', '131009', '132001', '132015']) {
      expect(v({ errorCode: code })).toMatchObject({ kind: 'never', reason: 'bad_template' });
    }
  });

  it('131050 (stopped our marketing): no retry', () => {
    expect(v({ errorCode: '131050' })).toMatchObject({ kind: 'never', reason: 'opted_out' });
  });

  it('a send that may have arrived (network, interrupted): one by one only', () => {
    expect(v({ errorCode: 'network' })).toMatchObject({ kind: 'now', inRetryAll: false, reason: 'maybe_delivered' });
    expect(v({ errorCode: 'interrupted' })).toMatchObject({ kind: 'now', inRetryAll: false });
  });

  it('anything else: retryable now', () => {
    expect(v({ errorCode: '131000' })).toMatchObject({ kind: 'now', inRetryAll: true, reason: 'retryable' });
    expect(v({ errorCode: null })).toMatchObject({ kind: 'now', inRetryAll: true });
  });
});

describe('the batch schedule (0059)', () => {
  const KOL = 'Asia/Kolkata';
  const NY = 'America/New_York';

  it('reads HH:MM and Postgres HH:MM:SS', () => {
    expect(sendTimeMinutes('10:00')).toBe(600);
    expect(sendTimeMinutes('09:30:00')).toBe(570);
    expect(() => sendTimeMinutes('24:00')).toThrow(RangeError);
  });

  it('knows a time zone from a typo', () => {
    expect(isTimeZone('Asia/Kolkata')).toBe(true);
    expect(isTimeZone('Asia/Kolkatta')).toBe(false);
  });

  it('knows a calendar date', () => {
    expect(isCalendarDate('2026-12-11')).toBe(true);
    expect(isCalendarDate('2028-02-29')).toBe(true);
    expect(isCalendarDate('2026-02-30')).toBe(false);
    expect(isCalendarDate('2026-13-01')).toBe(false);
    expect(isCalendarDate('11-12-2026')).toBe(false);
  });

  it('adds calendar days across months and years', () => {
    expect(addDays('2026-12-30', 3)).toBe('2027-01-02');
    expect(addDays('2028-02-28', 1)).toBe('2028-02-29');
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28');
  });

  it('Batch 1 is today before 10:00 and tomorrow from 10:00 on (client, 2026-12-11)', () => {
    // 04:29 UTC is 09:59 in Kolkata; 04:30 is 10:00; 09:30 is 15:00.
    expect(firstBatchDate(KOL, new Date('2026-12-11T04:29:00Z'))).toBe('2026-12-11');
    expect(firstBatchDate(KOL, new Date('2026-12-11T04:30:00Z'))).toBe('2026-12-12');
    expect(firstBatchDate(KOL, new Date('2026-12-11T09:30:00Z'))).toBe('2026-12-12');
    // 14:59 UTC is 09:59 in New York (EST); 15:00 is 10:00.
    expect(firstBatchDate(NY, new Date('2026-12-11T14:59:00Z'))).toBe('2026-12-11');
    expect(firstBatchDate(NY, new Date('2026-12-11T15:00:00Z'))).toBe('2026-12-12');
  });

  it('uses the local date, not the UTC one (just after midnight in Kolkata)', () => {
    // 2026-12-11 19:00 UTC is 00:30 on the 12th in Kolkata: Batch 1 is the 12th at 10:00.
    expect(firstBatchDate(KOL, new Date('2026-12-11T19:00:00Z'))).toBe('2026-12-12');
  });

  it('the default: 10:00, a day apart', () => {
    expect(defaultSchedule(3, KOL, new Date('2026-12-11T02:30:00Z'))).toEqual([
      { date: '2026-12-11', time: '10:00' },
      { date: '2026-12-12', time: '10:00' },
      { date: '2026-12-13', time: '10:00' },
    ]);
    expect(defaultSchedule(0, KOL, new Date())).toEqual([]);
  });

  it('keeps 10:00 local across daylight saving (New York): 23 h, then 25 h apart', () => {
    // Spring forward on 2027-03-14: 10:00 EST is 15:00 UTC, 10:00 EDT is 14:00 UTC.
    const spring = defaultSchedule(2, NY, new Date('2027-03-13T12:00:00Z')).map((s) => localToInstant(s, NY));
    expect(spring.map((d) => d.toISOString())).toEqual(['2027-03-13T15:00:00.000Z', '2027-03-14T14:00:00.000Z']);
    expect(spring[1].getTime() - spring[0].getTime()).toBe(23 * 3600_000);
    // Fall back on 2027-11-07.
    const fall = defaultSchedule(2, NY, new Date('2027-11-06T12:00:00Z')).map((s) => localToInstant(s, NY));
    expect(fall[1].getTime() - fall[0].getTime()).toBe(25 * 3600_000);
  });

  it('turns a local date and time into an instant and back', () => {
    expect(localToInstant({ date: '2026-12-11', time: '10:00' }, KOL).toISOString()).toBe('2026-12-11T04:30:00.000Z');
    expect(instantToLocal(new Date('2026-12-11T04:30:00Z'), KOL)).toEqual({ date: '2026-12-11', time: '10:00' });
    // The same instant reads as another day in New York.
    expect(instantToLocal(new Date('2026-12-11T04:30:00Z'), NY)).toEqual({ date: '2026-12-10', time: '23:30' });
  });

  it('"Reschedule the rest": a day apart from the chosen batch, at its time; earlier ones untouched', () => {
    const list = [
      { date: '2026-12-11', time: '10:00' },
      { date: '2026-12-20', time: '11:30' },
      null,
      { date: '2026-12-12', time: '10:00' },
    ];
    expect(rescheduleFrom(list, 1)).toEqual([
      { date: '2026-12-11', time: '10:00' },
      { date: '2026-12-20', time: '11:30' },
      { date: '2026-12-21', time: '11:30' },
      { date: '2026-12-22', time: '11:30' },
    ]);
    // From a by-hand batch there is no day to count from.
    expect(rescheduleFrom(list, 2)).toEqual(list);
  });

  it('fits a schedule to a new batch count, keeping each batch number’s entry', () => {
    const list = [{ date: '2026-12-11', time: '10:00' }, null, { date: '2026-12-15', time: '09:00' }];
    expect(extendSchedule(list, 2)).toEqual(list.slice(0, 2));
    expect(extendSchedule(list, 5)).toEqual([
      ...list,
      { date: '2026-12-16', time: '09:00' },
      { date: '2026-12-17', time: '09:00' },
    ]);
    // New batches after a timed one that isn't last still follow it, a day per batch number.
    expect(extendSchedule([{ date: '2026-12-11', time: '10:00' }, null], 4)).toEqual([
      { date: '2026-12-11', time: '10:00' },
      null,
      { date: '2026-12-13', time: '10:00' },
      { date: '2026-12-14', time: '10:00' },
    ]);
    // Nothing timed: the new batches are by hand too (an API body without a schedule sends nothing by itself).
    expect(extendSchedule([], 3)).toEqual([null, null, null]);
    expect(extendSchedule([null], 2)).toEqual([null, null]);
  });

  it('a retry batch goes the day after the last batch, never at once, and by hand after a by-hand batch', () => {
    const morning = new Date('2026-12-11T02:30:00Z'); // 08:00 in Kolkata
    expect(retryBatchSlot({ date: '2026-12-14', time: '10:00' }, KOL, morning)).toEqual({ date: '2026-12-15', time: '10:00' });
    // The last batch was long ago: not the day after it (past), but Batch 1's default day now.
    expect(retryBatchSlot({ date: '2026-11-01', time: '10:00' }, KOL, morning)).toEqual({ date: '2026-12-11', time: '10:00' });
    expect(retryBatchSlot({ date: '2026-11-01', time: '07:00' }, KOL, morning)).toEqual({ date: '2026-12-12', time: '07:00' });
    expect(retryBatchSlot(null, KOL, morning)).toBeNull();
  });
});

describe('batchStatus', () => {
  const counts = { recipients: 200, pending: 200, inFlight: 0, cancelled: 0 };

  it('scheduled with a time, waiting for Send now without one', () => {
    expect(batchStatus(counts, 'active', true)).toBe('scheduled');
    expect(batchStatus(counts, 'draft', true)).toBe('scheduled');
    expect(batchStatus(counts, 'active', false)).toBe('pending');
  });

  it('sending while any message is on its way, even when paused', () => {
    expect(batchStatus({ ...counts, pending: 50, inFlight: 1 }, 'active', true)).toBe('sending');
    expect(batchStatus({ ...counts, pending: 50, inFlight: 1 }, 'paused', false)).toBe('sending');
  });

  it('paused with some left, whatever its time', () => {
    expect(batchStatus({ ...counts, pending: 10 }, 'paused', true)).toBe('paused');
    expect(batchStatus({ ...counts, pending: 10 }, 'paused', false)).toBe('paused');
  });

  it('done when nothing is left, whatever failed', () => {
    expect(batchStatus({ ...counts, pending: 0 }, 'active', true)).toBe('done');
  });

  it('cancelled when none of it went', () => {
    expect(batchStatus({ ...counts, pending: 0, cancelled: 200 }, 'cancelled', false)).toBe('cancelled');
    expect(batchStatus({ ...counts, pending: 0, cancelled: 50 }, 'cancelled', false)).toBe('done');
    expect(batchStatus({ ...counts, pending: 10 }, 'cancelled', true)).toBe('cancelled');
  });
});

describe('the header file a send re-uses (2026-12-14)', () => {
  const image = (id: unknown) => [
    { type: 'header', parameters: [{ type: 'image', image: { id } }] },
    { type: 'body', parameters: [{ type: 'text', text: 'Sharp Cut' }] },
  ];

  it("reads the media id out of a sent message's header, for that kind of header only", () => {
    expect(headerMediaIdOf(image('1688963866197236'), 'image')).toBe('1688963866197236');
    expect(headerMediaIdOf([{ type: 'header', parameters: [{ type: 'video', video: { id: 'V1' } }] }], 'video')).toBe('V1');
    expect(headerMediaIdOf(image('1688963866197236'), 'video')).toBeNull();
    // A header sent as a link (the inbox) or with no header at all has no id to reuse.
    expect(headerMediaIdOf([{ type: 'header', parameters: [{ type: 'image', image: { link: 'https://x/y.jpg' } }] }], 'image')).toBeNull();
    expect(headerMediaIdOf([{ type: 'body', parameters: [] }], 'image')).toBeNull();
    expect(headerMediaIdOf(image(''), 'image')).toBeNull();
    expect(headerMediaIdOf(image(42), 'image')).toBeNull();
    expect(headerMediaIdOf(null, 'image')).toBeNull();
    expect(headerMediaIdOf('[]', 'image')).toBeNull();
  });

  const now = new Date('2026-12-14T10:00:00Z');
  const daysAgo = (d: number) => new Date(now.getTime() - d * 24 * 60 * 60 * 1000);
  const KEY = 'wacrm/template/2026/12/6579f582-65fb-474c-939c-794bb29a77f2.jpg';

  it("re-uses the last send's upload of the same file while it is under 25 days old", () => {
    expect(HEADER_REUSE_DAYS).toBe(25);
    const last = { sentAt: daysAgo(3), key: KEY, mediaId: 'M1' };
    expect(reusableHeader(last, KEY, now)).toBe('M1');
    expect(reusableHeader({ ...last, sentAt: daysAgo(24.9) }, KEY, now)).toBe('M1');
    expect(reusableHeader({ ...last, sentAt: daysAgo(25) }, KEY, now)).toBeNull();
    expect(reusableHeader({ ...last, sentAt: daysAgo(31) }, KEY, now)).toBeNull();
  });

  it('uploads again for another file, or when nothing was uploaded before', () => {
    const last = { sentAt: daysAgo(1), key: KEY, mediaId: 'M1' };
    // The template's sample was replaced since the last send.
    expect(reusableHeader(last, 'wacrm/template/2026/12/new.jpg', now)).toBeNull();
    expect(reusableHeader({ ...last, key: null }, KEY, now)).toBeNull();
    expect(reusableHeader({ ...last, mediaId: null }, KEY, now)).toBeNull();
    expect(reusableHeader(null, KEY, now)).toBeNull();
  });

  it("re-uses any of the campaign's uploads of a public link, which each upload copied under a new key", () => {
    const last = { sentAt: daysAgo(2), key: 'wacrm/outbound/2026/12/copy-2.jpg', mediaId: 'M2' };
    expect(reusableHeader(last, null, now)).toBe('M2');
    expect(reusableHeader({ ...last, sentAt: daysAgo(26) }, null, now)).toBeNull();
  });
});
