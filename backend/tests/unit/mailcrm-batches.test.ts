import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  firstBatchSlot,
  localToInstant,
  mailcrmBatchStatus,
  newBatchSlot,
  newBatchSlots,
  nextSendingSlot,
  parseSlot,
  planBatches,
  rescheduleRestOnSendingDays,
  type BatchContext,
} from '../../src/modules/mailcrm/batch-schedule';

/**
 * MailCRM campaign batches (0060, owner 2026-12-14; docs/mailcrm.md §5A.7).
 *   - The pure schedule rules: default times at the window start on sending days only, a batch after
 *     the one before, Manual after Manual, "Save and reschedule the rest", filling the open batch,
 *     and the statuses. 2026-12-14 is a Monday.
 *   - The routes with the database stubbed: strict bodies, a half-set time, a batch already sent
 *     (409 BATCH_RELEASED), Send now on a campaign not running (409 CAMPAIGN_NOT_RUNNING), another
 *     campaign's batch (404), and what Send now and "reschedule the rest" write.
 * The real SQL end to end: scripts/smoke-mailcrm-batches.mjs.
 */

const MON_FRI = [0, 1, 2, 3, 4];
const MON_SAT = [0, 1, 2, 3, 4, 5];
const IST = 'Asia/Kolkata';
/** 2026-12-14 (Monday) at hh:mm in Kolkata (UTC+5:30). */
const ist = (date: string, hhmm: string) => new Date(`${date}T${hhmm}:00+05:30`);
const ctx = (now: Date, days = MON_FRI, windowStart = '09:00', tz = IST): BatchContext => ({ tz, now, windowStart, sendingDays: days });

describe('MailCRM batch schedule rules', () => {
  it('Batch 1 goes today at the window start while it is still to come, else on the next sending day', () => {
    expect(firstBatchSlot(IST, ist('2026-12-14', '08:30'), '09:00', MON_FRI)).toEqual({ date: '2026-12-14', time: '09:00' });
    expect(firstBatchSlot(IST, ist('2026-12-14', '09:00'), '09:00', MON_FRI)).toEqual({ date: '2026-12-15', time: '09:00' });
    // Friday after 09:00, Mon–Fri: Monday.
    expect(firstBatchSlot(IST, ist('2026-12-18', '10:30'), '09:00', MON_FRI)).toEqual({ date: '2026-12-21', time: '09:00' });
    // Saturday morning is not a sending day for Mon–Fri, even before 09:00.
    expect(firstBatchSlot(IST, ist('2026-12-19', '07:00'), '09:00', MON_FRI)).toEqual({ date: '2026-12-21', time: '09:00' });
  });

  it('later batches go one a sending day: Mon–Sat skips Sunday only', () => {
    expect(nextSendingSlot({ date: '2026-12-18', time: '09:00' }, MON_SAT)).toEqual({ date: '2026-12-19', time: '09:00' });
    expect(nextSendingSlot({ date: '2026-12-19', time: '09:00' }, MON_SAT)).toEqual({ date: '2026-12-21', time: '09:00' });
    expect(newBatchSlots(null, 4, ctx(ist('2026-12-18', '08:00'), MON_SAT))).toEqual([
      { date: '2026-12-18', time: '09:00' },
      { date: '2026-12-19', time: '09:00' },
      { date: '2026-12-21', time: '09:00' },
      { date: '2026-12-22', time: '09:00' },
    ]);
  });

  it('a new batch follows the last one: its time, Manual after Manual, from the day a batch actually went', () => {
    const now = ist('2026-12-14', '11:00');
    // After a timed batch not yet sent: the next sending day at its time (14:00, not the window start).
    expect(newBatchSlot({ slot: { date: '2026-12-16', time: '14:00' }, releasedAt: null }, ctx(now))).toEqual({ date: '2026-12-17', time: '14:00' });
    // Manual follows Manual.
    expect(newBatchSlot({ slot: null, releasedAt: null }, ctx(now))).toBeNull();
    // Batch 1 was due Friday but went by Send now this morning: Batch 2 goes tomorrow at its time.
    expect(newBatchSlot({ slot: { date: '2026-12-18', time: '14:00' }, releasedAt: ist('2026-12-14', '10:00') }, ctx(now))).toEqual({
      date: '2026-12-15',
      time: '14:00',
    });
    // Leads added days after the last batch went: never a time in the past.
    expect(newBatchSlot({ slot: { date: '2026-12-01', time: '09:00' }, releasedAt: ist('2026-12-01', '09:00') }, ctx(now))).toEqual({
      date: '2026-12-15',
      time: '09:00',
    });
    // A campaign's existing leads (0060's released Batch 1, no time): Batch 1's default.
    expect(newBatchSlot({ slot: null, releasedAt: ist('2026-12-10', '12:00') }, ctx(ist('2026-12-14', '08:00')))).toEqual({
      date: '2026-12-14',
      time: '09:00',
    });
  });

  it('counts calendar days, so a batch keeps 09:00 local across daylight saving (New York, 14 Mar 2027)', () => {
    const ny = 'America/New_York';
    const slots = newBatchSlots({ slot: { date: '2027-03-12', time: '09:00' }, releasedAt: null }, 3, ctx(new Date('2027-03-01T00:00:00Z'), MON_SAT, '09:00', ny));
    expect(slots).toEqual([
      { date: '2027-03-13', time: '09:00' },
      { date: '2027-03-15', time: '09:00' },
      { date: '2027-03-16', time: '09:00' },
    ]);
    expect(localToInstant(slots[0]!, ny).toISOString()).toBe('2027-03-13T14:00:00.000Z'); // EST, UTC−5
    expect(localToInstant(slots[1]!, ny).toISOString()).toBe('2027-03-15T13:00:00.000Z'); // EDT, UTC−4
  });

  it('"Save and reschedule the rest" puts every later batch on the next sending days, at the edited time', () => {
    const list = [{ date: '2026-12-18', time: '10:30' }, null, { date: '2027-01-05', time: '09:00' }];
    expect(rescheduleRestOnSendingDays(list, 0, MON_FRI)).toEqual([
      { date: '2026-12-18', time: '10:30' },
      { date: '2026-12-21', time: '10:30' },
      { date: '2026-12-22', time: '10:30' },
    ]);
    // A Manual batch has no day to count from: nothing moves.
    expect(rescheduleRestOnSendingDays([null, list[2]!], 0, MON_FRI)).toEqual([null, list[2]]);
  });

  it('new leads fill the open batch first, then batches of the batch size', () => {
    expect(planBatches(100, 1250, 500)).toEqual({ intoOpen: 100, newSizes: [500, 500, 150] });
    expect(planBatches(0, 1000, 500)).toEqual({ intoOpen: 0, newSizes: [500, 500] });
    expect(planBatches(300, 20, 500)).toEqual({ intoOpen: 20, newSizes: [] });
    // 32,824 leads at 500: 66 batches, the last of 324.
    const big = planBatches(0, 32_824, 500).newSizes;
    expect(big).toHaveLength(66);
    expect(big[65]).toBe(324);
  });

  it('statuses: done once every lead had its first email, else paused / sending / scheduled / manual', () => {
    expect(mailcrmBatchStatus({ released: true, waitingFirst: 0, hasTime: true }, true)).toBe('done');
    expect(mailcrmBatchStatus({ released: true, waitingFirst: 3, hasTime: true }, true)).toBe('paused');
    expect(mailcrmBatchStatus({ released: false, waitingFirst: 3, hasTime: true }, true)).toBe('paused');
    expect(mailcrmBatchStatus({ released: true, waitingFirst: 3, hasTime: false }, false)).toBe('sending');
    expect(mailcrmBatchStatus({ released: false, waitingFirst: 500, hasTime: true }, false)).toBe('scheduled');
    expect(mailcrmBatchStatus({ released: false, waitingFirst: 500, hasTime: false }, false)).toBe('manual');
  });

  it('a time is a real date and a time, or both null for Manual', () => {
    expect(parseSlot(null, null)).toBeNull();
    expect(parseSlot('2026-12-15', '9:05')).toEqual({ date: '2026-12-15', time: '09:05' });
    expect(parseSlot('2026-02-30', '09:00')).toBeUndefined();
    expect(parseSlot('2026-12-15', null)).toBeUndefined();
    expect(parseSlot(null, '09:00')).toBeUndefined();
    expect(parseSlot('2026-12-15', '24:00')).toBeUndefined();
  });
});

// ---- Routes ---------------------------------------------------------------------------------------

const { many, one, exec, transaction } = vi.hoisted(() => ({
  many: vi.fn(async (_sql: string, _params?: unknown[]): Promise<unknown[]> => []),
  one: vi.fn(async (_sql: string, _params?: unknown[]): Promise<unknown> => null),
  exec: vi.fn(async (_sql: string, _params?: unknown[]): Promise<number> => 0),
  transaction: vi.fn(),
}));

vi.mock('../../src/db/pool', () => ({ exec, many, one, transaction, pool: { on: vi.fn() } }));
vi.mock('../../src/modules/admin/admin.service', () => ({
  getActiveAdminByMobile: vi.fn(async () => ({ id: '00000000-0000-4000-8000-000000000001', mobile: '919399385943', name: 'A', role: 'owner' })),
}));

const TEST_ENV = {
  NODE_ENV: 'test',
  LOG_LEVEL: 'error',
  DATABASE_URL: 'postgresql://postgres:postgres@localhost:5432/postgres',
  S3_ENDPOINT: 'https://example.storageapi.dev',
  S3_ACCESS_KEY_ID: 'test-access-key-id',
  S3_SECRET_ACCESS_KEY: 'test-secret-access-key',
  S3_BUCKET: 'test-bucket',
  JWT_ACCESS_SECRET: 'test-access-secret',
  JWT_REFRESH_SECRET: 'test-refresh-secret',
  CUSTOMER_TOKEN_SECRET: 'test-customer-secret',
  TICKET_URL_HMAC_SECRET: 'test-ticket-secret',
  PUBLIC_WEB_URL: 'https://www.tejotime.com',
  WHATSAPP_ENABLED: 'false',
  MAILCRM_MODE: 'production',
  MAILCRM_MAILBOXES: '',
  MAILCRM_TEST_TO: '',
};

const BASE = '/api/v1/admin/mailcrm';
const CAMPAIGN = '22222222-2222-4222-8222-222222222222';
const BATCH = '33333333-3333-4333-8333-333333333333';
const LATER = '44444444-4444-4444-8444-444444444444';
const CL1 = '55555555-5555-4555-8555-555555555555';
/**
 * The route tests' "now": Monday 08:00 in Kolkata. The service compares a batch's time with the clock,
 * so on the real one these dates passed and the suite broke by itself (CI, 2026-12-18).
 */
const NOW = ist('2026-12-14', '08:00');

interface Fake {
  campaign: { id: string; paused: boolean; batch_size: number; timezone: string | null; sending_days: number[]; sending_hours_start: string } | null;
  batch: { id: string; batch_no: number; scheduled_at: Date | null; released_at: Date | null; released_by: string | null } | null;
  later: Array<{ id: string; batch_no: number; scheduled_at: Date | null; released_at: null; released_by: null }>;
  everSent: boolean;
  eligible: string[];
}

describe('MailCRM batch routes', { timeout: 60_000 }, () => {
  const originalEnv = { ...process.env };
  let fake: Fake;
  let writes: Array<{ sql: string; params: unknown[] }>;

  async function call(method: 'get' | 'patch' | 'post', path: string, body?: object) {
    process.env = { ...originalEnv, ...TEST_ENV };
    const { adminRouter } = await import('../../src/modules/admin/admin.routes');
    const { errorHandler } = await import('../../src/middleware/error-handler');
    const { requestId } = await import('../../src/middleware/request-id');
    const { signAdminToken } = await import('../../src/modules/auth/token.service');
    const a = express();
    a.use(express.json());
    a.use(requestId);
    a.use('/api/v1/admin', adminRouter);
    a.use(errorHandler);
    const r = request(a)[method](BASE + path).set('authorization', `Bearer ${signAdminToken('919399385943')}`);
    return body ? r.send(body) : r;
  }

  const answer = (sql: string, params: unknown[] = []): unknown[] => {
    if (/^select id, paused, batch_size/.test(sql)) return fake.campaign ? [fake.campaign] : [];
    if (/from mailcrm_campaign_batch\s+where id = \$1 and campaign_id = \$2 for update/.test(sql)) {
      return fake.batch && params[0] === fake.batch.id && params[1] === fake.campaign?.id ? [fake.batch] : [];
    }
    if (/where campaign_id = \$1 and batch_no > \$2 and released_at is null/.test(sql)) return fake.later;
    if (/exists \(select 1 from mailcrm_email_log where campaign_id/.test(sql)) return [{ yes: fake.everSent }];
    if (/select cl\.id from mailcrm_campaign_lead cl/.test(sql)) return fake.eligible.map((id) => ({ id }));
    if (/^\s*(update|insert)/.test(sql)) writes.push({ sql, params });
    // A job with a dedupe key is inserted inside a transaction, and Postgres always returns its id.
    if (/^\s*insert into mailcrm_job/.test(sql)) return [{ id: '1' }];
    return [];
  };

  beforeEach(() => {
    vi.resetModules();
    // Date only: supertest needs the real timers.
    vi.useFakeTimers({ toFake: ['Date'], now: NOW });
    writes = [];
    fake = {
      campaign: { id: CAMPAIGN, paused: false, batch_size: 500, timezone: IST, sending_days: MON_FRI, sending_hours_start: '09:00' },
      batch: { id: BATCH, batch_no: 2, scheduled_at: null, released_at: null, released_by: null },
      later: [],
      everSent: true,
      eligible: [CL1],
    };
    transaction.mockReset();
    transaction.mockImplementation(async (fn: (c: { query: (sql: string, p?: unknown[]) => Promise<{ rows: unknown[] }> }) => unknown) =>
      fn({ query: async (sql: string, p?: unknown[]) => ({ rows: answer(sql, p) }) }),
    );
    one.mockReset();
    one.mockImplementation(async (sql: string, p?: unknown[]) => {
      if (/^\s*insert into mailcrm_job/.test(sql)) {
        writes.push({ sql, params: p ?? [] });
        return { id: '1' };
      }
      return answer(sql, p)[0] ?? null;
    });
    many.mockReset();
    many.mockResolvedValue([]);
  });

  afterEach(() => {
    vi.useRealTimers();
    process.env = { ...originalEnv };
  });

  it('a time must be a date and a time, or both null; nothing else is accepted', async () => {
    const half = await call('patch', `/campaigns/${CAMPAIGN}/batches/${BATCH}`, { date: '2026-12-15', time: null });
    expect(half.status).toBe(400);
    const extra = await call('patch', `/campaigns/${CAMPAIGN}/batches/${BATCH}`, { date: null, time: null, scheduledAt: '2026-12-15T09:00:00Z' });
    expect(extra.status).toBe(400);
    const badDate = await call('patch', `/campaigns/${CAMPAIGN}/batches/${BATCH}`, { date: '2026-02-30', time: '09:00' });
    expect(badDate.status).toBe(400);
    expect(writes).toHaveLength(0);
  });

  it('a batch of another campaign is 404, and an unknown campaign too', async () => {
    const other = await call('patch', `/campaigns/${CAMPAIGN}/batches/${LATER}`, { date: '2026-12-15', time: '09:00' });
    expect(other.status).toBe(404);
    fake.campaign = null;
    const gone = await call('post', `/campaigns/${CAMPAIGN}/batches/${BATCH}/send`);
    expect(gone.status).toBe(404);
    expect(writes).toHaveLength(0);
  });

  it('a batch already sent can neither change its time nor be sent again (409 BATCH_RELEASED)', async () => {
    fake.batch!.released_at = new Date('2026-12-14T03:30:00Z');
    const edit = await call('patch', `/campaigns/${CAMPAIGN}/batches/${BATCH}`, { date: '2026-12-15', time: '09:00' });
    expect(edit.status).toBe(409);
    expect(edit.body.error.code).toBe('BATCH_RELEASED');
    const send = await call('post', `/campaigns/${CAMPAIGN}/batches/${BATCH}/send`);
    expect(send.status).toBe(409);
    expect(send.body.error.code).toBe('BATCH_RELEASED');
    expect(writes).toHaveLength(0);
  });

  it('Send now waits for Start, or for Resume (409 CAMPAIGN_NOT_RUNNING)', async () => {
    fake.campaign!.paused = true;
    fake.everSent = false;
    const notStarted = await call('post', `/campaigns/${CAMPAIGN}/batches/${BATCH}/send`);
    expect(notStarted.status).toBe(409);
    expect(notStarted.body.error.code).toBe('CAMPAIGN_NOT_RUNNING');
    expect(notStarted.body.error.message).toMatch(/has not started/);
    fake.everSent = true;
    const paused = await call('post', `/campaigns/${CAMPAIGN}/batches/${BATCH}/send`);
    expect(paused.body.error.message).toMatch(/paused/);
    expect(writes).toHaveLength(0);
  });

  it('Send now releases the batch by hand and hands its leads to the planner', async () => {
    const r = await call('post', `/campaigns/${CAMPAIGN}/batches/${BATCH}/send`);
    expect(r.status).toBe(200);
    const release = writes.find((w) => /update mailcrm_campaign_batch set released_at = \$2, released_by = 'manual'/.test(w.sql));
    expect(release?.params[0]).toBe(BATCH);
    const job = writes.find((w) => /insert into mailcrm_job/.test(w.sql));
    expect(job?.params[0]).toBe('recalculate_reserve');
    expect(JSON.parse(String(job?.params[1]))).toEqual({ campaignId: CAMPAIGN, campaignLeadIds: [CL1] });
  });

  it('"Save and reschedule the rest" moves the later batches to the next sending days, in the campaign zone', async () => {
    fake.later = [
      { id: LATER, batch_no: 3, scheduled_at: null, released_at: null, released_by: null },
      { id: CL1, batch_no: 4, scheduled_at: new Date('2027-01-05T03:30:00Z'), released_at: null, released_by: null },
    ];
    const r = await call('patch', `/campaigns/${CAMPAIGN}/batches/${BATCH}`, { date: '2026-12-18', time: '10:30', rest: true });
    expect(r.status).toBe(200);
    const upd = writes.find((w) => /update mailcrm_campaign_batch b set scheduled_at = t\.at/.test(w.sql))!;
    expect(upd.params[0]).toEqual([BATCH, LATER, CL1]);
    expect((upd.params[1] as Date[]).map((d) => d.toISOString())).toEqual([
      '2026-12-18T05:00:00.000Z', // Fri 10:30 IST
      '2026-12-21T05:00:00.000Z', // Mon
      '2026-12-22T05:00:00.000Z', // Tue
    ]);
    // Without `rest`, only that batch moves; and Manual is both null.
    writes = [];
    await call('patch', `/campaigns/${CAMPAIGN}/batches/${BATCH}`, { date: null, time: null, rest: true });
    const manual = writes.find((w) => /update mailcrm_campaign_batch b set scheduled_at = t\.at/.test(w.sql))!;
    expect(manual.params).toEqual([[BATCH], [null]]);
  });

  it('a time already past asks for a release at once, but not in a paused campaign; a time to come waits for the sweep', async () => {
    const release = () => writes.filter((w) => /insert into mailcrm_job/.test(w.sql)).map((w) => w.params.slice(0, 2));
    const past = await call('patch', `/campaigns/${CAMPAIGN}/batches/${BATCH}`, { date: '2026-12-14', time: '07:59' });
    expect(past.status).toBe(200);
    expect(release()).toEqual([['release_due_batches', 'release_due_batches']]);
    writes = [];
    const ahead = await call('patch', `/campaigns/${CAMPAIGN}/batches/${BATCH}`, { date: '2026-12-14', time: '08:01' });
    expect(ahead.status).toBe(200);
    expect(release()).toEqual([]);
    writes = [];
    fake.campaign!.paused = true;
    const paused = await call('patch', `/campaigns/${CAMPAIGN}/batches/${BATCH}`, { date: '2026-12-14', time: '07:59' });
    expect(paused.status).toBe(200);
    expect(release()).toEqual([]);
  });
});
