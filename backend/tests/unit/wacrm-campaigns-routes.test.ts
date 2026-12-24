import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * WACRM Campaigns' API (/admin/wacrm/campaigns*, docs/wacrm.md "Campaigns") through the real admin
 * router and error handler, with the database stubbed by SQL text. Proves the validation, that any
 * batch may be sent (batches stopped going in order on 2026-12-14: NOT_NEXT_BATCH is gone), and the
 * refusals the page builds on: NOTHING_TO_SEND, and DAILY_LIMIT (with the numbers the "Send only N
 * now" prompt reads). 401/403 for every route is wacrm-routes.test.ts's
 * job (it walks the router). The real SQL and the whole flow: scripts/smoke-wacrm-campaigns.mjs.
 */

const { many, one, exec, transaction } = vi.hoisted(() => ({
  many: vi.fn(async (_sql: string, _params?: unknown[]): Promise<unknown[]> => []),
  one: vi.fn(async (_sql: string, _params?: unknown[]): Promise<unknown> => null),
  exec: vi.fn(async () => 0),
  transaction: vi.fn(),
}));

vi.mock('../../src/db/pool', () => ({ exec, many, one, transaction, pool: { on: vi.fn() } }));
vi.mock('../../src/modules/admin/admin.service', () => ({
  getActiveAdminByMobile: vi.fn(async () => ({ id: '00000000-0000-4000-8000-000000000001', mobile: '919399385943', name: 'A', role: 'owner' })),
}));

const BASE = '/api/v1/admin/wacrm';
const CAMPAIGN = '11111111-1111-4111-8111-111111111111';
const BATCH_1 = '22222222-2222-4222-8222-222222222221';
const BATCH_2 = '22222222-2222-4222-8222-222222222222';
const TEMPLATE = '33333333-3333-4333-8333-333333333333';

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
  WHATSAPP_ACCESS_TOKEN: 'EAAG-test',
  WHATSAPP_PHONE_NUMBER_ID: 'customer-sender',
  WHATSAPP_MARKETING_PHONE_NUMBER_ID: 'marketing-sender',
  WHATSAPP_API_BASE_URL: 'https://graph.facebook.com',
  WHATSAPP_COUNTRY_CODES: '91',
  WHATSAPP_TEST_TO: '',
  WHATSAPP_DAILY_CAP: '2',
};

const campaign = {
  id: CAMPAIGN,
  name: 'Diwali',
  template_id: TEMPLATE,
  template_name: 'diwali_offer',
  template_language: 'en',
  template_category: 'Marketing',
  variables: {},
  header_media_url: null,
  batch_size: 3,
  total: 6,
  skip_already_received: true,
  excluded: {},
  timezone: 'Asia/Kolkata',
  status: 'active',
  quality_alert_at: null,
  created_by: null,
  created_by_name: null,
  created_at: new Date(),
  updated_at: new Date(),
  completed_at: null,
};

const template = {
  id: TEMPLATE,
  name: 'diwali_offer',
  language: 'en',
  category: 'Marketing',
  header_type: null,
  header_media_key: null,
  body_text: 'Happy Diwali from TejoTime',
  status: 'APPROVED',
};

const store = (n: number) => ({
  id: `44444444-4444-4444-8444-44444444444${n}`,
  name: `Store ${n}`,
  slug: `store-${n}`,
  category: null,
  area: null,
  city: 'Surat',
  phone_full: `9198000000${String(n).padStart(2, '0')}`,
  whatsapp_phone: null,
  timezone: 'Asia/Kolkata',
  is_active: true,
  created_at: new Date(`2026-01-0${n}T00:00:00Z`),
  whatsapp_opted_out: false,
  whatsapp_invalid: false,
  whatsapp_interested: false,
  last_whatsapp_at: null,
  last_status: null,
  last_message_at: null,
  last_template: null,
});

describe('WACRM campaigns API', { timeout: 60_000 }, () => {
  const originalEnv = { ...process.env };

  async function call(method: 'get' | 'post' | 'patch', path: string, body?: object, env: Record<string, string> = {}) {
    process.env = { ...originalEnv, ...TEST_ENV, ...env };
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

  beforeEach(() => {
    vi.resetModules();
    many.mockReset();
    many.mockResolvedValue([]);
    one.mockReset();
    one.mockResolvedValue(null);
    exec.mockClear();
    transaction.mockReset();
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  const valid = { name: 'Diwali', template_id: TEMPLATE, batchSize: 200 };

  it('refuses a batch size below 1 or above 5,000', async () => {
    for (const batchSize of [0, 5001, 2.5]) {
      const res = await call('post', '/campaigns', { ...valid, batchSize });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    }
  });

  it('refuses a batch time that is not HH:MM, a date not on the calendar, and a date without a time', async () => {
    for (const slot of [
      { date: '2026-12-11', time: '25:00' },
      { date: '2026-02-30', time: '10:00' },
      { date: '11-12-2026', time: '10:00' },
      { date: '2026-12-11' },
    ]) {
      const res = await call('post', '/campaigns', { ...valid, schedule: [slot] });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    }
  });

  it('refuses a time zone the server does not know', async () => {
    one.mockImplementation(async (sql: string) => (sql.includes('from wacrm_template') ? template : null));
    const res = await call('post', '/campaigns', { ...valid, timezone: 'Asia/Kolkatta' });
    expect(res.status).toBe(400);
    expect(res.body.error.message).toMatch(/not a time zone/);
  });

  // Every slot, not the body alone (client, 2026-12-24): the template's URL button carries {{1}}.
  it('a URL button’s variable must be mapped like a body placeholder; store_number is a store detail', async () => {
    const withButton = {
      ...template,
      header_type: 'text',
      header_content: 'TejoTime for {{1}}',
      buttons: [{ type: 'URL', text: 'Open page', url: 'https://www.tejotime.com/{{1}}' }],
    };
    one.mockImplementation(async (sql: string) => (sql.includes('from wacrm_template') ? withButton : null));
    const bare = await call('post', '/campaigns', { ...valid, variables: {} });
    expect(bare.status).toBe(400);
    expect(bare.body.error.message).toBe(
      'Give every placeholder a value before sending: {{1}} in the header, {{1}} in the "Open page" button.',
    );
    expect(transaction).not.toHaveBeenCalled();

    vi.resetModules();
    one.mockImplementation(async (sql: string) => (sql.includes('from wacrm_template') ? withButton : null));
    const mapped = await call('post', '/campaigns', {
      ...valid,
      variables: { header: { type: 'field', value: 'company' }, button_0: { type: 'field', value: 'store_number' } },
    });
    // Past the placeholder check (no stores are stubbed, so it stops later, on the audience).
    expect(mapped.body.error?.message ?? '').not.toMatch(/placeholder|store detail/);
  });

  // 0059 replaced the daily auto-send with a time on each batch: a body still sending it is refused
  // rather than silently creating a campaign that sends by hand only.
  it("0058's autoSend / sendTime are a 400", async () => {
    const res = await call('post', '/campaigns', { ...valid, autoSend: true, sendTime: '10:00' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    const patch = await call('patch', `/campaigns/${CAMPAIGN}`, { autoSend: false });
    expect(patch.status).toBe(400);
  });

  it('creates each batch with its time in the campaign zone; a missing entry follows the last timed one', async () => {
    const stores = [store(1), store(2), store(3)];
    one.mockImplementation(async (sql: string) => {
      if (sql.includes('from wacrm_template')) return template;
      if (sql.includes('from wacrm_campaign c')) return campaign;
      return null;
    });
    many.mockImplementation(async (sql: string) => (sql.includes('order by b.created_at, b.id') ? stores : []));
    const inserted: { batches?: unknown[]; recipients?: unknown[] } = {};
    transaction.mockImplementation(async (fn: (client: unknown) => unknown) =>
      fn({
        query: vi.fn(async (sql: string, params: unknown[]) => {
          if (sql.includes('insert into wacrm_campaign (')) return { rows: [{ id: CAMPAIGN }] };
          if (sql.includes('insert into wacrm_campaign_batch')) {
            inserted.batches = params;
            return { rows: (params[1] as number[]).map((_, i) => ({ id: `batch-${i + 1}`, batch_no: i + 1 })) };
          }
          if (sql.includes('insert into wacrm_campaign_recipient')) inserted.recipients = params;
          return { rows: [] };
        }),
      }),
    );
    // Three stores in batches of 1: Batch 1 at 10:00 on the 11th, Batch 2 by hand, Batch 3 (the
    // wizard sent no entry for it) a day per batch number after Batch 1.
    const res = await call('post', '/campaigns', {
      ...valid,
      batchSize: 1,
      timezone: 'Asia/Kolkata',
      schedule: [{ date: '2026-12-11', time: '10:00' }, null],
    });
    expect(res.status).toBe(201);
    const [, sizes, at] = inserted.batches as [string, number[], (Date | null)[]];
    expect(sizes).toEqual([1, 1, 1]);
    expect(at.map((d) => d?.toISOString() ?? null)).toEqual(['2026-12-11T04:30:00.000Z', null, '2026-12-13T04:30:00.000Z']);
    // Store i is in batch i + 1, in the audience's order: what the wizard's `withOrder` showed.
    const [, batchIds, storeIds] = inserted.recipients as unknown[][];
    expect(storeIds).toEqual(stores.map((s) => s.id));
    expect(batchIds).toEqual(['batch-1', 'batch-2', 'batch-3']);
  });

  it('a body without a schedule makes every batch by hand', async () => {
    one.mockImplementation(async (sql: string) => {
      if (sql.includes('from wacrm_template')) return template;
      if (sql.includes('from wacrm_campaign c')) return campaign;
      return null;
    });
    many.mockImplementation(async (sql: string) => (sql.includes('order by b.created_at, b.id') ? [store(1), store(2)] : []));
    let at: unknown[] = [];
    transaction.mockImplementation(async (fn: (client: unknown) => unknown) =>
      fn({
        query: vi.fn(async (sql: string, params: unknown[]) => {
          if (sql.includes('insert into wacrm_campaign (')) return { rows: [{ id: CAMPAIGN }] };
          if (sql.includes('insert into wacrm_campaign_batch')) {
            at = params[2] as unknown[];
            return { rows: [{ id: 'batch-1', batch_no: 1 }] };
          }
          return { rows: [] };
        }),
      }),
    );
    const res = await call('post', '/campaigns', valid);
    expect(res.status).toBe(201);
    expect(at).toEqual([null]);
  });

  it('the audience in batch order (withOrder): the stores the Batches step lists per batch', async () => {
    many.mockImplementation(async (sql: string) => (sql.includes('order by b.created_at, b.id') ? [store(1), store(2), store(3)] : []));
    const res = await call('post', '/campaigns/audience', { skipAlreadyReceived: false, withOrder: true });
    expect(res.status).toBe(200);
    expect(res.body.order).toEqual([store(1).id, store(2).id, store(3).id]);
    const without = await call('post', '/campaigns/audience', { skipAlreadyReceived: false });
    expect(without.body.order).toBeUndefined();
  });

  describe('PATCH /campaigns/:id/schedule', () => {
    const rows = (startedFirst = false) => [
      { id: BATCH_1, batch_no: 1, scheduled_at: new Date('2026-12-11T04:30:00Z'), started_at: startedFirst ? new Date() : null },
      { id: BATCH_2, batch_no: 2, scheduled_at: new Date('2026-12-12T04:30:00Z'), started_at: null },
    ];
    let updates: unknown[][] = [];
    beforeEach(() => {
      updates = [];
      transaction.mockImplementation(async (fn: (client: unknown) => unknown) =>
        fn({
          query: vi.fn(async (sql: string, params: unknown[]) => {
            updates.push([sql, ...params]);
            return { rows: [] };
          }),
        }),
      );
    });
    const withCampaign = (status = 'active', startedFirst = false) => {
      one.mockImplementation(async (sql: string) => (sql.includes('from wacrm_campaign c') ? { ...campaign, status } : null));
      many.mockImplementation(async (sql: string) => (sql.includes('select id, batch_no, scheduled_at, started_at') ? rows(startedFirst) : []));
    };

    it('needs both a date and a time, or neither (by hand), and something to change', async () => {
      const half = await call('patch', `/campaigns/${CAMPAIGN}/schedule`, { batches: [{ id: BATCH_2, date: null, time: '10:00' }] });
      expect(half.status).toBe(400);
      const nothing = await call('patch', `/campaigns/${CAMPAIGN}/schedule`, {});
      expect(nothing.status).toBe(400);
    });

    it('moves one batch, and a zone change keeps every unsent batch at its wall-clock time', async () => {
      withCampaign();
      const res = await call('patch', `/campaigns/${CAMPAIGN}/schedule`, {
        timezone: 'America/New_York',
        batches: [{ id: BATCH_2, date: '2026-12-20', time: '09:00' }],
      });
      expect(res.status).toBe(200);
      const zone = updates.find(([sql]) => String(sql).includes('update wacrm_campaign set timezone'));
      expect(zone?.slice(1)).toEqual([CAMPAIGN, 'America/New_York']);
      const batch = updates.find(([sql]) => String(sql).includes('update wacrm_campaign_batch'));
      const [, , ids, ats] = batch as [string, string, string[], (Date | null)[]];
      const byId = Object.fromEntries(ids.map((id, i) => [id, ats[i]?.toISOString() ?? null]));
      // Batch 1 was 10:00 in Kolkata: 10:00 in New York (EST, UTC-5). Batch 2 is what was asked.
      expect(byId).toEqual({ [BATCH_1]: '2026-12-11T15:00:00.000Z', [BATCH_2]: '2026-12-20T14:00:00.000Z' });
    });

    it('a cleared time makes a batch by hand', async () => {
      withCampaign();
      const res = await call('patch', `/campaigns/${CAMPAIGN}/schedule`, { batches: [{ id: BATCH_2, date: null, time: null }] });
      expect(res.status).toBe(200);
      const batch = updates.find(([sql]) => String(sql).includes('update wacrm_campaign_batch'));
      expect(batch?.slice(2)).toEqual([[BATCH_2], [null]]);
    });

    it('a started batch is BATCH_STARTED, another campaign’s batch a 404, a finished campaign CAMPAIGN_CLOSED', async () => {
      withCampaign('active', true);
      const started = await call('patch', `/campaigns/${CAMPAIGN}/schedule`, { batches: [{ id: BATCH_1, date: '2026-12-20', time: '10:00' }] });
      expect(started.status).toBe(409);
      expect(started.body.error.code).toBe('BATCH_STARTED');

      withCampaign();
      const foreign = await call('patch', `/campaigns/${CAMPAIGN}/schedule`, {
        batches: [{ id: '22222222-2222-4222-8222-222222222299', date: '2026-12-20', time: '10:00' }],
      });
      expect(foreign.status).toBe(404);

      withCampaign('cancelled');
      const closed = await call('patch', `/campaigns/${CAMPAIGN}/schedule`, { batches: [{ id: BATCH_2, date: '2026-12-20', time: '10:00' }] });
      expect(closed.status).toBe(409);
      expect(closed.body.error.code).toBe('CAMPAIGN_CLOSED');
      expect(transaction).not.toHaveBeenCalled();
    });
  });

  it('refuses a template that is not approved', async () => {
    one.mockImplementation(async (sql: string) => (sql.includes('from wacrm_template') ? { ...template, status: 'PENDING' } : null));
    const res = await call('post', '/campaigns', valid);
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('TEMPLATE_NOT_APPROVED');
  });

  it('a retry names its rows, or asks for all', async () => {
    const res = await call('post', `/campaigns/${CAMPAIGN}/retry`, { mode: 'now' });
    expect(res.status).toBe(400);
    const bad = await call('post', `/campaigns/${CAMPAIGN}/retry`, { all: true, mode: 'later' });
    expect(bad.status).toBe(400);
  });

  it('refuses an unknown recipient status filter', async () => {
    const res = await call('get', `/campaigns/${CAMPAIGN}/recipients?status=bounced`);
    expect(res.status).toBe(400);
  });

  it('/campaigns/audience is not read as a campaign id', async () => {
    const res = await call('post', '/campaigns/audience', { skipAlreadyReceived: true });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ count: 0, matched: 0, daily_cap: 2 });
  });

  // The owner raised the daily limit from 200 to 250 (2026-12-12). A blank variable is unset (and
  // keeps dotenv from filling it in from a developer's backend/.env), so this reads the default.
  it('the daily limit is 250 unless WHATSAPP_DAILY_CAP says otherwise', async () => {
    const unset = await call('get', '/campaigns/daily-cap', undefined, { WHATSAPP_DAILY_CAP: '' });
    expect(unset.status).toBe(200);
    expect(unset.body).toEqual({ used: 0, cap: 250, remaining: 250 });
    vi.resetModules();
    const set = await call('get', '/campaigns/daily-cap', undefined, { WHATSAPP_DAILY_CAP: '180' });
    expect(set.body).toEqual({ used: 0, cap: 180, remaining: 180 });
  });

  // The panel's Contacts step sent `templateId`, and both of its calls were a 400 ("Could not load
  // the stores", 2026-12-11). The panel side: npm run test:wacrm-campaigns.
  it('the audience takes the template as template_id; templateId is a 400', async () => {
    one.mockImplementation(async (sql: string) => (sql.includes('from wacrm_template') ? template : null));
    const ok = await call('post', '/campaigns/audience', { template_id: TEMPLATE, skipAlreadyReceived: true, withStores: true });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ count: 0, stores: [] });
    expect(one.mock.calls.some(([sql, params]) => sql.includes('from wacrm_template') && params?.[0] === TEMPLATE)).toBe(true);

    const wrong = await call('post', '/campaigns/audience', { templateId: TEMPLATE, skipAlreadyReceived: true });
    expect(wrong.status).toBe(400);
    expect(wrong.body.error.code).toBe('VALIDATION_ERROR');
  });

  // The client, 2026-12-14: Batch 1 had one store left, and Send now on Batch 2 was NOT_NEXT_BATCH.
  // Batch 2 now goes; only the daily limit can hold it, as it holds every batch.
  it('any batch may go: Send now on Batch 2 while Batch 1 still has a store waiting is held only by the daily limit', async () => {
    const stores = [store(1), store(2), store(3)];
    one.mockImplementation(async (sql: string) => {
      if (sql.includes('from wacrm_campaign c')) return campaign;
      if (sql.includes('select id, batch_no from wacrm_campaign_batch where id')) return { id: BATCH_2, batch_no: 2 };
      // What the old order check read: Batch 1, still with a store ready. Nothing reads it now.
      if (sql.includes('cb.started_at from wacrm_campaign_batch cb')) return { id: BATCH_1, batch_no: 1, scheduled_at: null, started_at: null };
      if (sql.includes('from wacrm_template')) return template;
      return null;
    });
    many.mockImplementation(async (sql: string, params?: unknown[]) => {
      if (sql.includes('select id from wacrm_campaign_recipient')) return params?.[0] === BATCH_2 ? stores.map((_, i) => ({ id: `r${i}` })) : [];
      if (sql.includes('select r.id, r.business_id from wacrm_campaign_recipient')) {
        return stores.map((s, i) => ({ id: `r${i}`, business_id: s.id }));
      }
      if (sql.includes('from business b') && sql.includes('lateral')) return stores;
      if (sql.includes("interval '24 hours'")) return [{ phone: '919000000000' }];
      return [];
    });
    const res = await call('post', `/campaigns/${CAMPAIGN}/batches/${BATCH_2}/send`, {});
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('DAILY_LIMIT');
    const detail = Object.fromEntries((res.body.error.details as { field: string; rule: string }[]).map((d) => [d.field, d.rule]));
    expect(detail).toEqual({ remaining: '1', needed: '3', cap: '2' });
  });

  it('a batch with no store ready is NOTHING_TO_SEND, naming that batch', async () => {
    one.mockImplementation(async (sql: string) => {
      if (sql.includes('from wacrm_campaign c')) return campaign;
      if (sql.includes('select id, batch_no from wacrm_campaign_batch where id')) return { id: BATCH_2, batch_no: 2 };
      if (sql.includes('min(not_before)')) return { at: null };
      return null;
    });
    const sent = await call('post', `/campaigns/${CAMPAIGN}/batches/${BATCH_2}/send`, {});
    expect(sent.status).toBe(409);
    expect(sent.body.error).toMatchObject({ code: 'NOTHING_TO_SEND', message: 'Batch 2 has nothing left to send.' });

    const until = new Date('2026-12-15T04:30:00Z');
    one.mockImplementation(async (sql: string) => {
      if (sql.includes('from wacrm_campaign c')) return campaign;
      if (sql.includes('select id, batch_no from wacrm_campaign_batch where id')) return { id: BATCH_2, batch_no: 2 };
      if (sql.includes('min(not_before)')) return { at: until };
      return null;
    });
    const held = await call('post', `/campaigns/${CAMPAIGN}/batches/${BATCH_2}/send`, {});
    expect(held.body.error.message).toBe(
      `Nothing in Batch 2 can go yet: its stores are waiting out Meta's 24 hours, until ${until.toISOString()}.`,
    );
  });

  it('a paused campaign sends nothing', async () => {
    one.mockImplementation(async (sql: string) => (sql.includes('from wacrm_campaign c') ? { ...campaign, status: 'paused' } : null));
    const res = await call('post', `/campaigns/${CAMPAIGN}/batches/${BATCH_1}/send`, {});
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('CAMPAIGN_PAUSED');
  });

  it('over the daily cap: DAILY_LIMIT with what is left and what the batch needs', async () => {
    const stores = [store(1), store(2), store(3)];
    one.mockImplementation(async (sql: string) => {
      if (sql.includes('from wacrm_campaign c')) return campaign;
      if (sql.includes('select id, batch_no from wacrm_campaign_batch where id')) return { id: BATCH_1, batch_no: 1 };
      if (sql.includes('cb.started_at from wacrm_campaign_batch cb')) return { id: BATCH_1, batch_no: 1, scheduled_at: null, started_at: null };
      if (sql.includes('from wacrm_template')) return template;
      return null;
    });
    many.mockImplementation(async (sql: string) => {
      if (sql.includes('select id from wacrm_campaign_recipient')) return stores.map((_, i) => ({ id: `r${i}` }));
      if (sql.includes('select r.id, r.business_id from wacrm_campaign_recipient')) {
        return stores.map((s, i) => ({ id: `r${i}`, business_id: s.id }));
      }
      if (sql.includes('from business b') && sql.includes('lateral')) return stores;
      // One number already had a template in the last 24 hours: 1 of the cap of 2 is left.
      if (sql.includes("interval '24 hours'")) return [{ phone: '919000000000' }];
      return [];
    });
    const res = await call('post', `/campaigns/${CAMPAIGN}/batches/${BATCH_1}/send`, {});
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('DAILY_LIMIT');
    const detail = Object.fromEntries((res.body.error.details as { field: string; rule: string }[]).map((d) => [d.field, d.rule]));
    expect(detail).toEqual({ remaining: '1', needed: '3', cap: '2' });
    expect(transaction).not.toHaveBeenCalled();
  });
});
