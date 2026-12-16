import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';

/**
 * Meta's WhatsApp webhook (modules/webhooks/whatsapp.service.ts, docs/whatsapp-india.md), driven
 * through the real app (createApp) so the raw-body capture in app.ts is what the signature is
 * checked against. The pool is stubbed: this pins which SQL runs — and that none does for an
 * unsigned call, since a forged STOP would silence a real customer.
 */

const { exec, one } = vi.hoisted(() => ({
  exec: vi.fn(async (_sql: string, _params?: unknown[]) => 1),
  one: vi.fn(async (_sql: string, _params?: unknown[]): Promise<unknown> => null),
}));

vi.mock('../../src/db/pool', () => ({
  exec,
  many: vi.fn(async () => []),
  one,
  transaction: vi.fn(),
  pool: { on: vi.fn(), query: vi.fn() },
}));

const SECRET = 'meta-app-secret-for-tests';
const VERIFY = 'tejotime-verify-token';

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
  WHATSAPP_APP_SECRET: SECRET,
  WHATSAPP_WEBHOOK_VERIFY_TOKEN: VERIFY,
  // The webhook does not depend on sending being on.
  WHATSAPP_ENABLED: 'false',
};

const PATH = '/api/v1/webhooks/whatsapp';

function sign(raw: string, secret = SECRET): string {
  return `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`;
}

function payload(value: Record<string, unknown>) {
  return { object: 'whatsapp_business_account', entry: [{ id: 'WABA', changes: [{ field: 'messages', value }] }] };
}

/** Every SQL the handler ran, as [sql, params]. */
const sqlRuns = () =>
  exec.mock.calls.map(([sql, params]) => [String(sql).replace(/\s+/g, ' ').trim(), params] as [string, unknown[] | undefined]);
/**
 * The customer side's statements. Every status and message is ALSO handed to WhatsApp Messaging
 * (whatsapp_message / business updates, tested at the bottom), so the customer assertions filter.
 */
const customerRuns = () => sqlRuns().filter(([sql]) => sql.startsWith('update customer'));
const notificationRuns = () => sqlRuns().filter(([sql]) => sql.startsWith('update notification'));
const marketingRuns = () => sqlRuns().filter(([sql]) => sql.startsWith('update whatsapp_message'));
const businessRuns = () => sqlRuns().filter(([sql]) => sql.startsWith('update business'));

describe('WhatsApp webhook', { timeout: 30_000 }, () => {
  const originalEnv = { ...process.env };

  async function app(env: Record<string, string> = {}) {
    process.env = { ...originalEnv, ...TEST_ENV, ...env };
    const { createApp } = await import('../../src/app');
    return createApp();
  }

  async function post(body: unknown, signature?: string) {
    const raw = JSON.stringify(body);
    const req = request(await app()).post(PATH).set('Content-Type', 'application/json');
    if (signature !== undefined) req.set('X-Hub-Signature-256', signature);
    return req.send(raw);
  }

  beforeEach(() => {
    vi.resetModules();
    exec.mockClear();
    one.mockReset();
    one.mockResolvedValue(null);
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  describe('verification handshake (GET)', () => {
    it('echoes hub.challenge as plain text when the verify token matches', async () => {
      const res = await request(await app())
        .get(PATH)
        .query({ 'hub.mode': 'subscribe', 'hub.verify_token': VERIFY, 'hub.challenge': '1158201444' });
      expect(res.status).toBe(200);
      expect(res.text).toBe('1158201444');
      expect(res.headers['content-type']).toMatch(/text\/plain/);
    });

    it('refuses a wrong token, a wrong mode, and any token when none is configured', async () => {
      const wrong = await request(await app())
        .get(PATH)
        .query({ 'hub.mode': 'subscribe', 'hub.verify_token': 'guess', 'hub.challenge': '1' });
      expect(wrong.status).toBe(403);

      vi.resetModules();
      const mode = await request(await app())
        .get(PATH)
        .query({ 'hub.mode': 'unsubscribe', 'hub.verify_token': VERIFY, 'hub.challenge': '1' });
      expect(mode.status).toBe(403);

      vi.resetModules();
      const unset = await request(await app({ WHATSAPP_WEBHOOK_VERIFY_TOKEN: '' }))
        .get(PATH)
        .query({ 'hub.mode': 'subscribe', 'hub.verify_token': '', 'hub.challenge': '1' });
      expect(unset.status).toBe(403);
    });
  });

  describe('signature (POST)', () => {
    const stop = payload({ messages: [{ from: '919824470182', type: 'text', text: { body: 'STOP' } }] });

    it('refuses a missing, a wrong and a forged signature — and runs no SQL', async () => {
      expect((await post(stop)).status).toBe(401);
      vi.resetModules();
      expect((await post(stop, 'sha256=' + '0'.repeat(64))).status).toBe(401);
      vi.resetModules();
      expect((await post(stop, sign(JSON.stringify(stop), 'someone-elses-secret'))).status).toBe(401);
      expect(exec).not.toHaveBeenCalled();
    });

    it('refuses everything when no app secret is configured', async () => {
      process.env = { ...originalEnv, ...TEST_ENV, WHATSAPP_APP_SECRET: '' };
      const { createApp } = await import('../../src/app');
      const raw = JSON.stringify(stop);
      const res = await request(createApp())
        .post(PATH)
        .set('Content-Type', 'application/json')
        .set('X-Hub-Signature-256', sign(raw, ''))
        .send(raw);
      expect(res.status).toBe(401);
      expect(exec).not.toHaveBeenCalled();
    });

    it('signs the exact bytes: the same JSON re-spaced no longer matches', async () => {
      const spaced = JSON.stringify(stop, null, 2);
      const res = await request(await app())
        .post(PATH)
        .set('Content-Type', 'application/json')
        .set('X-Hub-Signature-256', sign(JSON.stringify(stop)))
        .send(spaced);
      expect(res.status).toBe(401);
    });
  });

  describe('STOP', () => {
    it('opts the number out at every store, matched as +<digits>', async () => {
      const body = payload({ messages: [{ from: '919824470182', type: 'text', text: { body: '  Stop ' } }] });
      const res = await post(body, sign(JSON.stringify(body)));

      expect(res.status).toBe(200);
      const runs = customerRuns();
      expect(runs).toHaveLength(1);
      expect(runs[0][0]).toMatch(/^update customer set sms_opt_out_at = now\(\)/);
      // No business_id: the customer messaged TejoTime's one number, not a store's.
      expect(runs[0][0]).not.toMatch(/business_id/);
      expect(runs[0][1]).toEqual([['+919824470182']]);
    });

    it("also takes UNSUBSCRIBE and the marketing template's Stop promotions button", async () => {
      const body = payload({
        messages: [
          { from: '919824470182', type: 'text', text: { body: 'unsubscribe' } },
          { from: '919000000001', type: 'button', button: { text: 'Stop promotions', payload: 'Stop promotions' } },
        ],
      });
      await post(body, sign(JSON.stringify(body)));
      expect(customerRuns().map((r) => r[1])).toEqual([[['+919824470182']], [['+919000000001']]]);
    });

    it('ignores any other message', async () => {
      const body = payload({
        messages: [
          { from: '919824470182', type: 'text', text: { body: 'Can I come at 5 instead? stop by later' } },
          { from: '919824470182', type: 'image' },
        ],
      });
      const res = await post(body, sign(JSON.stringify(body)));
      expect(res.status).toBe(200);
      expect(exec).not.toHaveBeenCalled();
    });
  });

  describe('delivery statuses', () => {
    it('moves the row forward only: sent while queued, delivered/read over queued or sent, failed with the code', async () => {
      const body = payload({
        statuses: [
          { id: 'wamid.A', status: 'sent', recipient_id: '919824470182' },
          { id: 'wamid.B', status: 'delivered', recipient_id: '919824470182' },
          { id: 'wamid.C', status: 'read', recipient_id: '919824470182' },
          {
            id: 'wamid.D',
            status: 'failed',
            recipient_id: '919824470182',
            errors: [{ code: 131026, title: 'Message undeliverable' }],
          },
        ],
      });
      const res = await post(body, sign(JSON.stringify(body)));
      expect(res.status).toBe(200);

      const runs = notificationRuns();
      expect(runs).toHaveLength(4);
      expect(runs[0][0]).toContain("set status = 'sent'");
      expect(runs[0][0]).toContain("status = 'queued'");
      expect(runs[0][1]).toEqual(['wamid.A']);
      // A late "delivered" never overwrites "failed".
      expect(runs[1][0]).toContain("set status = 'delivered'");
      expect(runs[1][0]).toContain("status in ('queued', 'sent')");
      expect(runs[2][0]).toContain("set status = 'delivered'");
      expect(runs[2][1]).toEqual(['wamid.C']);
      expect(runs[3][0]).toContain("set status = 'failed'");
      expect(runs[3][1]).toEqual(['wamid.D', '131026: Message undeliverable']);
      // Only our WhatsApp rows: a Twilio sid can never be touched by a Meta callback.
      for (const [sql] of runs) expect(sql).toContain("channel = 'whatsapp'");
    });

    it('answers 200 even when an update fails, so Meta does not retry the whole batch', async () => {
      exec.mockRejectedValueOnce(new Error('connection reset'));
      const body = payload({ statuses: [{ id: 'wamid.A', status: 'delivered' }, { id: 'wamid.B', status: 'delivered' }] });
      const res = await post(body, sign(JSON.stringify(body)));
      expect(res.status).toBe(200);
      // Both customer updates were still tried after the first threw, and each status was also
      // offered to WhatsApp Messaging and to WACRM (docs/wacrm.md), each in its own try: 2 + 2 + 2.
      expect(notificationRuns()).toHaveLength(2);
      expect(exec).toHaveBeenCalledTimes(6);
      expect(exec.mock.calls.filter(([sql]) => String(sql).includes('update wacrm_message'))).toHaveLength(2);
    });

    it('ignores a payload that is not a WhatsApp Business Account event', async () => {
      const body = { object: 'page', entry: [] };
      const res = await post(body, sign(JSON.stringify(body)));
      expect(res.status).toBe(200);
      expect(exec).not.toHaveBeenCalled();
    });
  });

  describe('WhatsApp Messaging to stores (docs/whatsapp-marketing.md)', () => {
    const TS = '1764600000'; // Meta's unix seconds
    const AT = new Date(Number(TS) * 1000);

    it("moves the marketing row forward by wamid, stamping Meta's own time", async () => {
      const body = payload({
        statuses: [
          { id: 'wamid.M1', status: 'sent', timestamp: TS },
          { id: 'wamid.M1', status: 'delivered', timestamp: TS },
          { id: 'wamid.M1', status: 'read', timestamp: TS },
        ],
      });
      expect((await post(body, sign(JSON.stringify(body)))).status).toBe(200);

      const runs = marketingRuns();
      expect(runs).toHaveLength(3);
      for (const [, params] of runs) expect(params).toEqual(['wamid.M1', AT]);
      // Forward only: each status moves only rows that are behind it, and never a failed one.
      expect(runs[0][0]).toContain("case when status in ('queued', 'sending') then 'sent' else status end");
      expect(runs[1][0]).toContain("case when status in ('queued', 'sending', 'sent') then 'delivered' else status end");
      expect(runs[1][0]).toContain("status <> 'failed'");
      expect(runs[2][0]).toContain("then 'read' else status end");
      expect(runs[2][0]).toContain('delivered_at = coalesce(delivered_at, $2)');
      // The customer rows get their usual update for the same ids, which simply matches nothing.
      expect(notificationRuns()).toHaveLength(3);
    });

    it('records a failure with its code and details; "stopped marketing" (131050) also opts the store out', async () => {
      const body = payload({
        statuses: [
          { id: 'wamid.F1', status: 'failed', timestamp: TS, errors: [{ code: 131026, title: 'Message undeliverable' }] },
          {
            id: 'wamid.F2',
            status: 'failed',
            timestamp: TS,
            errors: [{ code: 131050, title: 'Unable to deliver', error_data: { details: 'User stopped marketing messages' } }],
          },
        ],
      });
      await post(body, sign(JSON.stringify(body)));

      const runs = marketingRuns();
      expect(runs).toHaveLength(2);
      expect(runs[0][0]).toContain("set status = 'failed'");
      expect(runs[0][0]).toContain("status <> 'replied'");
      expect(runs[0][1]).toEqual(['wamid.F1', AT, '131026', 'Message undeliverable']);
      expect(runs[1][1]).toEqual(['wamid.F2', AT, '131050', 'User stopped marketing messages']);

      const biz = businessRuns();
      expect(biz).toHaveLength(1);
      expect(biz[0][0]).toContain('set whatsapp_opted_out = true');
      expect(biz[0][1]).toEqual(['wamid.F2']);
    });

    it('a tapped "Interested" quick reply marks the message replied and the store interested', async () => {
      one.mockResolvedValueOnce({ id: 'msg-1', business_id: 'biz-1' });
      const body = payload({
        messages: [
          {
            from: '919824470182',
            timestamp: TS,
            type: 'button',
            context: { id: 'wamid.M1' },
            button: { text: 'Interested', payload: 'WA_INTERESTED' },
          },
        ],
      });
      await post(body, sign(JSON.stringify(body)));

      // Matched by the message it answers, not by the number; then the flag is flipped.
      expect(one).toHaveBeenCalledTimes(2);
      expect(one.mock.calls[0][1]).toEqual(['wamid.M1']);
      expect(String(one.mock.calls[1][0])).toContain('set whatsapp_interested = true');
      expect(one.mock.calls[1][1]).toEqual(['biz-1']);
      const runs = marketingRuns();
      expect(runs).toHaveLength(1);
      expect(runs[0][0]).toContain("set status = 'replied'");
      expect(runs[0][1]).toEqual(['msg-1', AT, 'Interested']);
      expect(businessRuns()).toHaveLength(0);
      expect(customerRuns()).toHaveLength(0);
    });

    it('the first Yes tap (payload INTERESTED, the long label) rings every owner admin once; a repeat does not', async () => {
      const tap = () =>
        payload({
          messages: [
            {
              from: '919824470182',
              timestamp: TS,
              type: 'button',
              context: { id: 'wamid.M1' },
              button: { text: 'हाँ, रुचि है', payload: 'INTERESTED' },
            },
          ],
        });
      // First tap: the message row, then the flag flips (returns the store's name), then its conversation.
      one.mockResolvedValueOnce({ id: 'msg-1', business_id: 'biz-1' });
      one.mockResolvedValueOnce({ name: 'Kriva Clinic' });
      one.mockResolvedValueOnce({ id: 'conv-1' });
      await post(tap(), sign(JSON.stringify(tap())));
      const notes = sqlRuns().filter(([sql]) => sql.includes('insert into wacrm_notification'));
      expect(notes).toHaveLength(1);
      expect(notes[0][1]).toEqual(['conv-1', 'biz-1', 'Kriva Clinic is interested. They tapped Yes on our message.']);

      // Second tap: the flag was already on, so the flip returns nothing and nothing rings.
      exec.mockClear();
      one.mockReset();
      one.mockResolvedValue(null);
      one.mockResolvedValueOnce({ id: 'msg-1', business_id: 'biz-1' });
      await post(tap(), sign(JSON.stringify(tap())));
      expect(sqlRuns().filter(([sql]) => sql.includes('insert into wacrm_notification'))).toHaveLength(0);
    });

    it('a tapped No (payload NOT_INTERESTED, or the label alone) opts the store out and keeps the label as the reply', async () => {
      for (const button of [
        { text: 'नहीं, धन्यवाद', payload: 'NOT_INTERESTED' },
        // Meta's own payload for a button sent with none: the label decides.
        { text: 'नहीं, धन्यवाद', payload: 'No-Button-Payload' },
      ]) {
        exec.mockClear();
        one.mockReset();
        one.mockResolvedValue(null);
        one.mockResolvedValueOnce({ id: 'msg-4', business_id: 'biz-4' });
        const body = payload({
          messages: [{ from: '919000000004', timestamp: TS, type: 'button', context: { id: 'wamid.M4' }, button }],
        });
        await post(body, sign(JSON.stringify(body)));

        expect(businessRuns().map(([, params]) => params)).toEqual([['919000000004'], ['biz-4']]);
        expect(marketingRuns()[0][1]).toEqual(['msg-4', AT, 'नहीं, धन्यवाद']);
        expect(sqlRuns().filter(([sql]) => sql.includes('whatsapp_interested'))).toHaveLength(0);
      }
    });

    it('Stop in Gujarati opts the store out by number, and never touches customers', async () => {
      const body = payload({ messages: [{ from: '919824470182', timestamp: TS, type: 'text', text: { body: ' બંધ  કરો ' } }] });
      await post(body, sign(JSON.stringify(body)));

      const biz = businessRuns();
      expect(biz).toHaveLength(1);
      expect(biz[0][0]).toContain("coalesce(nullif(whatsapp_phone, ''), phone_full) = $1");
      expect(biz[0][1]).toEqual(['919824470182']);
      // The customer STOP list is unchanged: Gujarati is marketing-only.
      expect(customerRuns()).toHaveLength(0);
      // No marketing message to match (one → null): nothing else is written.
      expect(marketingRuns()).toHaveLength(0);
    });

    it('a tapped Stop button counts by its payload, whatever the label says; the store it went to is opted out too', async () => {
      one.mockResolvedValueOnce({ id: 'msg-2', business_id: 'biz-2' });
      const body = payload({
        messages: [
          { from: '919000000001', timestamp: TS, type: 'button', context: { id: 'wamid.M2' }, button: { text: 'Nahi', payload: 'WA_STOP' } },
        ],
      });
      await post(body, sign(JSON.stringify(body)));

      const biz = businessRuns();
      expect(biz.map(([, params]) => params)).toEqual([['919000000001'], ['biz-2']]);
      expect(marketingRuns()[0][1]).toEqual(['msg-2', AT, 'Nahi']);
    });

    it('English STOP still opts the customer out, and the store too', async () => {
      const body = payload({ messages: [{ from: '919824470182', type: 'text', text: { body: 'STOP' } }] });
      await post(body, sign(JSON.stringify(body)));
      expect(customerRuns()).toHaveLength(1);
      expect(businessRuns()).toHaveLength(1);
    });

    it('typed text with no context is matched to the latest marketing message to that number and kept as the reply', async () => {
      one.mockResolvedValueOnce({ id: 'msg-3', business_id: 'biz-3' });
      const body = payload({ messages: [{ from: '919824470182', timestamp: TS, type: 'text', text: { body: 'Please call me after 5' } }] });
      await post(body, sign(JSON.stringify(body)));

      expect(String(one.mock.calls[0][0])).toContain("interval '30 days'");
      expect(one.mock.calls[0][1]).toEqual(['919824470182']);
      expect(marketingRuns()[0][1]).toEqual(['msg-3', AT, 'Please call me after 5']);
      expect(businessRuns()).toHaveLength(0);
    });

    it('a reply to some other message of ours (a booking confirmation) is not pinned on a marketing message', async () => {
      const body = payload({
        messages: [{ from: '919824470182', type: 'text', context: { id: 'wamid.booking' }, text: { body: 'yes' } }],
      });
      await post(body, sign(JSON.stringify(body)));
      // Looked up by that id only (no fallback by number), found nothing, wrote nothing.
      expect(one).toHaveBeenCalledTimes(1);
      expect(one.mock.calls[0][1]).toEqual(['wamid.booking']);
      expect(exec).not.toHaveBeenCalled();
    });
  });

  describe('replyIntent', () => {
    it('reads payloads first, then the word lists, ignoring case, spacing and a trailing !', async () => {
      const { replyIntent } = await import('../../src/modules/whatsapp-marketing/marketing-webhook');
      expect(replyIntent('anything', 'WA_STOP')).toBe('stop');
      expect(replyIntent('Stop', 'WA_INTERESTED')).toBe('interested');
      expect(replyIntent('  Yes! ', null)).toBe('interested');
      expect(replyIntent('રસ છે', null)).toBe('interested');
      expect(replyIntent('हाँ', null)).toBe('interested');
      expect(replyIntent('बंद करो', null)).toBe('stop');
      expect(replyIntent('UNSUBSCRIBE', null)).toBe('stop');
      expect(replyIntent('stop by later', null)).toBe('other');
      expect(replyIntent('', null)).toBe('other');
    });

    it('the Yes / No template: payload first, then the long labels, never a payload Meta made up', async () => {
      const { replyIntent } = await import('../../src/modules/whatsapp-marketing/marketing-webhook');
      expect(replyIntent('anything', 'INTERESTED')).toBe('interested');
      expect(replyIntent('anything', 'NOT_INTERESTED')).toBe('not_interested');
      // The payload outranks the label.
      expect(replyIntent('हाँ, रुचि है', 'NOT_INTERESTED')).toBe('not_interested');
      expect(replyIntent('हाँ, रुचि है', 'No-Button-Payload')).toBe('interested');
      expect(replyIntent('हाँ, रुचि है', null)).toBe('interested');
      expect(replyIntent('नहीं, धन्यवाद', 'No-Button-Payload')).toBe('not_interested');
      expect(replyIntent('नहीं, धन्यवाद', null)).toBe('not_interested');
      expect(replyIntent('No thanks!', null)).toBe('not_interested');
      expect(replyIntent('नहीं तो', null)).toBe('other');
    });
  });
});
