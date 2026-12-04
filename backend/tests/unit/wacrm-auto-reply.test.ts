import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * WACRM's auto-reply (docs/wacrm.md §6a): it goes only once nobody on the team has answered a store
 * within the wait. Proves the timing rule (`autoReplyTiming`, pure) and what one sweep does with each
 * kind of chat, with the database, Meta and the store lookup stubbed. The real SQL, the claim and the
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

const NOW = new Date('2026-12-03T10:00:00Z');
const ago = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000);
const CONV = '11111111-1111-4111-8111-111111111111';
const BIZ = '22222222-2222-4222-8222-222222222222';

async function service() {
  process.env = { ...process.env, ...TEST_ENV };
  return import('../../src/modules/wacrm/auto-reply.service');
}

describe('autoReplyTiming', () => {
  it('waits the full wait from the first unanswered message', async () => {
    const { autoReplyTiming } = await service();
    expect(autoReplyTiming(ago(4), ago(4), 5, NOW)).toBe('wait');
    expect(autoReplyTiming(ago(4.99), ago(1), 5, NOW)).toBe('wait');
    expect(autoReplyTiming(ago(5), ago(5), 5, NOW)).toBe('due');
    // More messages from the store do not push it back: the first one started the clock.
    expect(autoReplyTiming(ago(6), ago(0.5), 5, NOW)).toBe('due');
  });

  it('is too late once the newest message is an hour past the wait, or outside 24 hours', async () => {
    const { autoReplyTiming } = await service();
    expect(autoReplyTiming(ago(65), ago(65), 5, NOW)).toBe('due');
    expect(autoReplyTiming(ago(66), ago(66), 5, NOW)).toBe('late');
    // A store waiting since this morning that writes again now is answered now.
    expect(autoReplyTiming(ago(180), ago(1), 5, NOW)).toBe('due');
    // A message Meta delivered two hours late.
    expect(autoReplyTiming(ago(120), ago(120), 5, NOW)).toBe('late');
    // The longest wait the API accepts can't outlast WhatsApp's own 24 hours.
    expect(autoReplyTiming(ago(1440), ago(1440), 1440, NOW)).toBe('late');
    expect(autoReplyTiming(ago(1440), ago(1439), 1440, NOW)).toBe('due');
  });
});

describe('autoReplySweep', { timeout: 60_000 }, () => {
  let settings: { auto_reply_enabled: boolean; auto_reply_text: string; auto_reply_delay_minutes: number } | null;
  let claimWins: boolean;
  const candidate = (over: Record<string, unknown> = {}) => ({
    id: CONV,
    business_id: BIZ,
    waiting_since: ago(6),
    latest_at: ago(6),
    latest_text: 'Hi, is anyone there?',
    latest_payload: null,
    ...over,
  });
  const claims = () => one.mock.calls.filter(([sql]) => sql.includes('update wacrm_conversation'));

  beforeEach(() => {
    vi.clearAllMocks();
    settings = { auto_reply_enabled: true, auto_reply_text: '  Hello, we got your message.  ', auto_reply_delay_minutes: 5 };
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

  it('sends the text once the wait is over, claimed first, and stores it as the bot', async () => {
    const { autoReplySweep } = await service();
    many.mockResolvedValue([candidate()]);
    expect(await autoReplySweep(NOW)).toEqual(['sent']);
    // The candidates: newest message within wait + 60 minutes, 24-hour cooldown.
    expect(many.mock.calls[0][1]).toEqual([65, 24]);
    expect(claims()).toHaveLength(1);
    expect(claims()[0][1]).toEqual([CONV, 24]);
    expect(send).toHaveBeenCalledWith('915550000001', { type: 'text', text: 'Hello, we got your message.' });
    expect(exec.mock.calls[0][0]).toContain("'bot'");
    expect(exec.mock.calls[0][1]).toEqual([CONV, 'Hello, we got your message.', 'wamid.auto']);
    expect(applyPendingStatuses).toHaveBeenCalledWith('wamid.auto');
  });

  it('sends nothing before the wait is over', async () => {
    const { autoReplySweep } = await service();
    many.mockResolvedValue([candidate({ waiting_since: ago(4), latest_at: ago(1) })]);
    expect(await autoReplySweep(NOW)).toEqual(['wait']);
    expect(claims()).toHaveLength(0);
    expect(send).not.toHaveBeenCalled();
  });

  it('uses the wait from Settings', async () => {
    const { autoReplySweep } = await service();
    settings = { ...settings!, auto_reply_delay_minutes: 10 };
    many.mockResolvedValue([candidate({ waiting_since: ago(8), latest_at: ago(8) })]);
    expect(await autoReplySweep(NOW)).toEqual(['wait']);
    expect(many.mock.calls[0][1]).toEqual([70, 24]);
  });

  it('with no wait (the default, 0051) a message just in is due at once', async () => {
    const { autoReplySweep } = await service();
    settings = { ...settings!, auto_reply_delay_minutes: 0 };
    many.mockResolvedValue([candidate({ waiting_since: NOW, latest_at: NOW })]);
    expect(await autoReplySweep(NOW)).toEqual(['sent']);
    // Newest message within 0 + 60 minutes.
    expect(many.mock.calls[0][1]).toEqual([60, 24]);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('a pass asked for while one is sending does not start a second sender: the first goes round again', async () => {
    const { autoReplySweep } = await service();
    settings = { ...settings!, auto_reply_delay_minutes: 0 };
    let release!: () => void;
    send.mockImplementationOnce(() => new Promise((r) => { release = () => r({ id: 'wamid.auto' }); }));
    // No `now`: only a real-clock pass goes round again, so the message is stamped with the real clock.
    const justIn = new Date();
    many.mockResolvedValueOnce([candidate({ waiting_since: justIn, latest_at: justIn })]).mockResolvedValue([]);
    const first = autoReplySweep();
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(await autoReplySweep()).toEqual([]);
    release();
    expect(await first).toEqual(['sent']);
    // The running pass read the candidates a second time for the message that came in meanwhile.
    expect(many).toHaveBeenCalledTimes(2);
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

  it('leaves a chat whose messages a person has answered, a Stop, and a late delivery', async () => {
    const { autoReplySweep } = await service();
    many.mockResolvedValue([
      candidate({ waiting_since: null }),
      candidate({ latest_text: 'STOP' }),
      candidate({ latest_text: 'Stop', latest_payload: 'WA_STOP' }),
      candidate({ waiting_since: ago(120), latest_at: ago(120) }),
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
