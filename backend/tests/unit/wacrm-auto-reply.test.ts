import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * WACRM's auto-reply (docs/wacrm.md §6a): it goes right away when a store writes, unless we (a person
 * or the auto-reply) messaged that store in the minutes before. Proves the timing rule
 * (`autoReplyTiming`, pure) with the client's own example, and what one sweep does with each kind of
 * chat, with the database, Meta and the store lookup stubbed. The real SQL, the claim and the
 * webhook → sweep → Meta path are covered by scripts/smoke-wacrm.mjs (AUTO-REPLY).
 */

const { many, one, exec, send, ready, recipientFor, applyPendingStatuses } = vi.hoisted(() => ({
  many: vi.fn(async (_sql: string, _params?: unknown[]): Promise<unknown[]> => []),
  one: vi.fn(async (_sql: string, _params?: unknown[]): Promise<unknown> => null),
  exec: vi.fn(async (_sql: string, _params?: unknown[]) => 1),
  send: vi.fn(async (_to: string, _message: unknown): Promise<{ id: string | null; errorCode?: string }> => ({ id: 'wamid.auto' })),
  ready: vi.fn((): boolean => true),
  recipientFor: vi.fn(async (_businessId: string): Promise<string> => '915550000001'),
  applyPendingStatuses: vi.fn(async (_wamid: string) => 0),
}));

vi.mock('../../src/db/pool', () => ({ exec, many, one, transaction: vi.fn(), pool: { on: vi.fn() } }));
vi.mock('../../src/integrations/whatsapp', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/integrations/whatsapp')>()),
  marketingSendingReady: ready,
  sendWhatsAppMessage: send,
}));
vi.mock('../../src/modules/wacrm/inbox.service', () => ({ recipientFor }));
vi.mock('../../src/modules/wacrm/wacrm-webhook', () => ({ applyPendingStatuses }));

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
};

const NOW = new Date('2026-12-04T11:00:00Z');
const ago = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000);
/** A wall-clock time on the day of the client's example (4:34 … 4:50). */
const at = (hhmm: string) => new Date(`2026-12-04T${hhmm}:00Z`);
const CONV = '11111111-1111-4111-8111-111111111111';
const BIZ = '22222222-2222-4222-8222-222222222222';

async function service() {
  process.env = { ...process.env, ...TEST_ENV };
  return import('../../src/modules/wacrm/auto-reply.service');
}

describe('autoReplyTiming', () => {
  /** A store message received at `received` (Meta's time the same), judged a few seconds later. */
  const chat = (received: Date, lastReplyAt: Date | null, lastAutoReplyAt: Date | null) => ({
    receivedAt: received,
    latestAt: received,
    lastReplyAt,
    lastAutoReplyAt,
  });
  const soonAfter = (d: Date) => new Date(d.getTime() + 3_000);

  it("follows the client's example: chat till 4:40, then 4:45 yes, 4:46 no, 4:50 yes", async () => {
    const { autoReplyTiming } = await service();
    // 4:34 the store says hi for the first time: nobody has written to it, so at once.
    expect(autoReplyTiming(chat(at('04:34'), null, null), 5, soonAfter(at('04:34')))).toBe('due');
    // 4:38, a person answered at 4:36: they are chatting.
    expect(autoReplyTiming(chat(at('04:38'), at('04:36'), at('04:34')), 5, soonAfter(at('04:38')))).toBe('recent');
    // 4:45, the person's last message was at 4:40: five minutes, so at once.
    expect(autoReplyTiming(chat(at('04:45'), at('04:40'), at('04:34')), 5, soonAfter(at('04:45')))).toBe('due');
    // 4:46: the auto-reply answered the 4:45 message a minute before.
    expect(autoReplyTiming(chat(at('04:46'), at('04:40'), at('04:45')), 5, soonAfter(at('04:46')))).toBe('recent');
    // 4:50: five minutes after the message the last auto-reply answered, so at once again.
    expect(autoReplyTiming(chat(at('04:50'), at('04:40'), at('04:45')), 5, soonAfter(at('04:50')))).toBe('due');
  });

  it('counts the gap from our last message, a person or the auto-reply, whichever is later', async () => {
    const { autoReplyTiming } = await service();
    expect(autoReplyTiming(chat(at('04:45'), at('04:42'), null), 5, soonAfter(at('04:45')))).toBe('recent');
    expect(autoReplyTiming(chat(at('04:47'), at('04:42'), null), 5, soonAfter(at('04:47')))).toBe('due');
    expect(autoReplyTiming(chat(at('04:47'), at('04:30'), at('04:43')), 5, soonAfter(at('04:47')))).toBe('recent');
    // The gap is the minutes from Settings.
    expect(autoReplyTiming(chat(at('04:47'), at('04:40'), null), 10, soonAfter(at('04:47')))).toBe('recent');
    expect(autoReplyTiming(chat(at('04:50'), at('04:40'), null), 10, soonAfter(at('04:50')))).toBe('due');
  });

  it('leaves a message we already wrote after (crossed messages, or already auto-replied)', async () => {
    const { autoReplyTiming } = await service();
    expect(autoReplyTiming(chat(at('04:45'), at('04:46'), null), 5, soonAfter(at('04:46')))).toBe('answered');
    expect(autoReplyTiming(chat(at('04:45'), null, at('04:45')), 5, soonAfter(at('04:45')))).toBe('answered');
  });

  it('is too late once the message is more than an hour old by Meta’s clock', async () => {
    const { autoReplyTiming } = await service();
    expect(autoReplyTiming({ receivedAt: ago(0), latestAt: ago(60), lastReplyAt: null, lastAutoReplyAt: null }, 5, NOW)).toBe('due');
    // Meta delivered it two hours late: received now, written then.
    expect(autoReplyTiming({ receivedAt: ago(0), latestAt: ago(120), lastReplyAt: null, lastAutoReplyAt: null }, 5, NOW)).toBe('late');
    // The API was down: received 61 minutes ago and only judged now.
    expect(autoReplyTiming({ receivedAt: ago(61), latestAt: ago(61), lastReplyAt: null, lastAutoReplyAt: null }, 5, NOW)).toBe('late');
  });
});

describe('autoReplySweep', { timeout: 60_000 }, () => {
  let settings: { auto_reply_enabled: boolean; auto_reply_text: string; reply_target_minutes: number } | null;
  let claimWins: boolean;
  const candidate = (over: Record<string, unknown> = {}) => ({
    id: CONV,
    business_id: BIZ,
    last_inbound_at: ago(0.05),
    last_reply_at: null,
    last_auto_reply_at: null,
    latest_at: ago(0.05),
    latest_text: 'Hi, is anyone there?',
    latest_payload: null,
    ...over,
  });
  const claims = () => one.mock.calls.filter(([sql]) => sql.includes('update wacrm_conversation'));

  beforeEach(() => {
    vi.clearAllMocks();
    settings = { auto_reply_enabled: true, auto_reply_text: '  Hello, we got your message.  ', reply_target_minutes: 5 };
    claimWins = true;
    ready.mockReturnValue(true);
    send.mockResolvedValue({ id: 'wamid.auto' });
    recipientFor.mockResolvedValue('915550000001');
    one.mockImplementation(async (sql: string) => {
      if (sql.includes('from wacrm_settings')) return settings;
      if (sql.includes('update wacrm_conversation')) return claimWins ? { id: CONV } : null;
      return null;
    });
    many.mockResolvedValue([]);
  });

  it('sends the text at once, claimed first, and stores it as the bot', async () => {
    const { autoReplySweep } = await service();
    many.mockResolvedValue([candidate()]);
    expect(await autoReplySweep(NOW)).toEqual(['sent']);
    // The candidates: newest message within the hour, and the gap from Settings. No daily limit.
    expect(many.mock.calls[0][1]).toEqual([60, 5]);
    expect(claims()).toHaveLength(1);
    expect(claims()[0][1]).toEqual([CONV, 5]);
    // The claim stamps the message it answers, not the moment it is sent.
    expect(claims()[0][0]).toContain('set last_auto_reply_at = last_inbound_at');
    expect(send).toHaveBeenCalledWith('915550000001', { type: 'text', text: 'Hello, we got your message.' });
    expect(exec.mock.calls[0][0]).toContain("'bot'");
    expect(exec.mock.calls[0][1]).toEqual([CONV, 'Hello, we got your message.', 'wamid.auto']);
    expect(applyPendingStatuses).toHaveBeenCalledWith('wamid.auto');
  });

  it('sends nothing when we wrote to the store within the gap', async () => {
    const { autoReplySweep } = await service();
    many.mockResolvedValue([
      candidate({ last_reply_at: ago(4) }),
      candidate({ last_auto_reply_at: ago(1) }),
    ]);
    expect(await autoReplySweep(NOW)).toEqual(['recent', 'recent']);
    expect(claims()).toHaveLength(0);
    expect(send).not.toHaveBeenCalled();
  });

  it('uses the gap from Settings', async () => {
    const { autoReplySweep } = await service();
    settings = { ...settings!, reply_target_minutes: 10 };
    many.mockResolvedValue([candidate({ last_reply_at: ago(8) })]);
    expect(await autoReplySweep(NOW)).toEqual(['recent']);
    expect(many.mock.calls[0][1]).toEqual([60, 10]);
  });

  it('does nothing at all when it is off, has no text, or sending is not set up', async () => {
    const { autoReplySweep } = await service();
    settings = { ...settings!, auto_reply_enabled: false };
    expect(await autoReplySweep(NOW)).toEqual([]);
    settings = { ...settings!, auto_reply_enabled: true, auto_reply_text: '   ' };
    expect(await autoReplySweep(NOW)).toEqual([]);
    settings = { ...settings!, auto_reply_text: 'Hello' };
    ready.mockReturnValue(false);
    expect(await autoReplySweep(NOW)).toEqual([]);
    expect(many).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('leaves a message a person already answered, a Stop, and a late delivery', async () => {
    const { autoReplySweep } = await service();
    many.mockResolvedValue([
      candidate({ last_inbound_at: ago(1), latest_at: ago(1), last_reply_at: ago(0.5) }),
      candidate({ latest_text: 'STOP' }),
      candidate({ latest_text: 'Stop', latest_payload: 'WA_STOP' }),
      candidate({ latest_at: ago(120) }),
    ]);
    expect(await autoReplySweep(NOW)).toEqual(['answered', 'stop', 'stop', 'late']);
    expect(claims()).toHaveLength(0);
    expect(send).not.toHaveBeenCalled();
  });

  it('sends nothing when the claim is lost (a person replied, or another pass won)', async () => {
    const { autoReplySweep } = await service();
    claimWins = false;
    many.mockResolvedValue([candidate()]);
    expect(await autoReplySweep(NOW)).toEqual(['taken']);
    expect(send).not.toHaveBeenCalled();
  });

  it('stores nothing when Meta refuses, and one store failing does not stop the next', async () => {
    const { autoReplySweep } = await service();
    send.mockResolvedValueOnce({ id: null, errorCode: '131047' });
    recipientFor.mockRejectedValueOnce(new Error('no number'));
    many.mockResolvedValue([candidate(), candidate(), candidate()]);
    expect(await autoReplySweep(NOW)).toEqual(['recipient', 'failed', 'sent']);
    expect(exec).toHaveBeenCalledTimes(1);
  });
});
