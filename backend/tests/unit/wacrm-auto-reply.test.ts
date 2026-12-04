import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * WACRM's auto-reply (docs/wacrm.md §6a): it goes after the WAIT (`auto_reply_delay_minutes`, 0 = at
 * once) unless a person answers first, and never for a store message that came within the GAP
 * (`reply_target_minutes`) of our last message, a person's or the auto-reply's. Proves the rule
 * (`autoReplyTiming`, pure) with the client's own example, and what one sweep does with each kind of
 * chat, with the database, Meta and the store lookup stubbed. The real SQL, the claim and the
 * webhook → pass → Meta path are covered by scripts/smoke-wacrm.mjs (AUTO-REPLY).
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
const at = (hhmm: string) => new Date(`2026-12-04T${hhmm}Z`);
const soonAfter = (d: Date) => new Date(d.getTime() + 3_000);
const CONV = '11111111-1111-4111-8111-111111111111';
const BIZ = '22222222-2222-4222-8222-222222222222';
const NO_WAIT = { delayMinutes: 0, gapMinutes: 5 };

async function service() {
  process.env = { ...process.env, ...TEST_ENV };
  return import('../../src/modules/wacrm/auto-reply.service');
}

describe('autoReplyTiming', () => {
  const chat = (storeMessages: Date[], lastReplyAt: Date | null = null, lastAutoReplyAt: Date | null = null) => ({
    storeMessages,
    lastReplyAt,
    lastAutoReplyAt,
  });

  it("follows the client's example: chat till 4:40, then 4:45 yes, 4:46 no, 4:50 yes", async () => {
    const { autoReplyTiming } = await service();
    // 4:34 the store says hi for the first time: nobody has written to it, so at once.
    expect(autoReplyTiming(chat([at('04:34:00')]), NO_WAIT, soonAfter(at('04:34:00')))).toEqual({
      timing: 'due',
      triggerAt: at('04:34:00'),
    });
    const morning = [at('04:34:00'), at('04:36:00'), at('04:38:00')];
    // 4:38, a person answered at 4:37: they are chatting (the 4:34 auto-reply is stamped 4:34).
    expect(autoReplyTiming(chat(morning, at('04:37:00'), at('04:34:00')), NO_WAIT, soonAfter(at('04:38:00'))).timing).toBe('recent');
    // 4:45, the person's last message was at 4:40: five minutes, so at once.
    const at445 = [...morning, at('04:45:00')];
    expect(autoReplyTiming(chat(at445, at('04:40:00'), at('04:34:00')), NO_WAIT, soonAfter(at('04:45:00')))).toEqual({
      timing: 'due',
      triggerAt: at('04:45:00'),
    });
    // 4:46: the auto-reply answered the 4:45 message a minute before (stamped 4:45:00, when it was due).
    const at446 = [...at445, at('04:46:00')];
    expect(autoReplyTiming(chat(at446, at('04:40:00'), at('04:45:00')), NO_WAIT, soonAfter(at('04:46:00'))).timing).toBe('recent');
    // 4:50: five minutes after the message the last auto-reply answered, so at once again.
    const at450 = [...at446, at('04:50:00')];
    expect(autoReplyTiming(chat(at450, at('04:40:00'), at('04:45:00')), NO_WAIT, soonAfter(at('04:50:00')))).toEqual({
      timing: 'due',
      triggerAt: at('04:50:00'),
    });
  });

  it('counts the gap from our last message, a person or the auto-reply, whichever is later', async () => {
    const { autoReplyTiming } = await service();
    expect(autoReplyTiming(chat([at('04:45:00')], at('04:42:00')), NO_WAIT, soonAfter(at('04:45:00'))).timing).toBe('recent');
    expect(autoReplyTiming(chat([at('04:45:00'), at('04:47:00')], at('04:42:00')), NO_WAIT, soonAfter(at('04:47:00'))).timing).toBe('due');
    expect(autoReplyTiming(chat([at('04:47:00')], at('04:30:00'), at('04:43:00')), NO_WAIT, soonAfter(at('04:47:00'))).timing).toBe('recent');
    // The gap is the minutes from Settings.
    expect(autoReplyTiming(chat([at('04:47:00')], at('04:40:00')), { delayMinutes: 0, gapMinutes: 10 }, soonAfter(at('04:47:00'))).timing).toBe('recent');
    expect(autoReplyTiming(chat([at('04:50:00')], at('04:40:00')), { delayMinutes: 0, gapMinutes: 10 }, soonAfter(at('04:50:00'))).timing).toBe('due');
  });

  it('with a wait, waits from the trigger for a person, and more messages do not push it back', async () => {
    const { autoReplyTiming } = await service();
    const wait5 = { delayMinutes: 5, gapMinutes: 5 };
    const msgs = [ago(6), ago(0.5)];
    expect(autoReplyTiming(chat([ago(4)]), wait5, NOW)).toEqual({ timing: 'wait', triggerAt: ago(4) });
    expect(autoReplyTiming(chat(msgs), wait5, NOW)).toEqual({ timing: 'due', triggerAt: ago(6) });
    // A person answered during the wait: nothing after their reply is a gap later yet.
    expect(autoReplyTiming(chat(msgs, ago(2)), wait5, NOW).timing).toBe('recent');
  });

  it('leaves a chat we already wrote to after the store’s newest message', async () => {
    const { autoReplyTiming } = await service();
    expect(autoReplyTiming(chat([at('04:45:00')], at('04:46:00')), NO_WAIT, soonAfter(at('04:46:00'))).timing).toBe('answered');
    expect(autoReplyTiming(chat([at('04:45:00')], null, at('04:45:00')), NO_WAIT, soonAfter(at('04:45:00'))).timing).toBe('answered');
  });

  it('is too late once the store’s messages are older than the wait + an hour, or outside 24 hours', async () => {
    const { autoReplyTiming } = await service();
    expect(autoReplyTiming(chat([ago(59)]), NO_WAIT, NOW).timing).toBe('due');
    // Meta delivered it two hours late, or the API was down for an hour.
    expect(autoReplyTiming(chat([ago(120)]), NO_WAIT, NOW).timing).toBe('late');
    expect(autoReplyTiming(chat([ago(61)]), NO_WAIT, NOW).timing).toBe('late');
    expect(autoReplyTiming(chat([]), NO_WAIT, NOW).timing).toBe('late');
    // A store waiting since this morning that writes again now is answered for its new message.
    expect(autoReplyTiming(chat([ago(180), ago(1)]), NO_WAIT, NOW)).toEqual({ timing: 'due', triggerAt: ago(1) });
    // The longest wait the API accepts can't outlast WhatsApp's own 24 hours.
    const day = { delayMinutes: 1440, gapMinutes: 5 };
    expect(autoReplyTiming(chat([ago(1440)]), day, NOW).timing).toBe('late');
    expect(autoReplyTiming(chat([ago(1440), ago(1439)]), day, NOW).timing).toBe('due');
  });
});

describe('autoReplySweep', { timeout: 60_000 }, () => {
  let settings: {
    auto_reply_enabled: boolean;
    auto_reply_text: string;
    auto_reply_delay_minutes: number;
    reply_target_minutes: number;
  } | null;
  let claimWins: boolean;
  const candidate = (over: Record<string, unknown> = {}) => ({
    id: CONV,
    business_id: BIZ,
    last_reply_at: null,
    last_auto_reply_at: null,
    store_times: [ago(6)],
    latest_text: 'Hi, is anyone there?',
    latest_payload: null,
    ...over,
  });
  const claims = () => one.mock.calls.filter(([sql]) => sql.includes('update wacrm_conversation'));

  beforeEach(() => {
    vi.clearAllMocks();
    settings = {
      auto_reply_enabled: true,
      auto_reply_text: '  Hello, we got your message.  ',
      auto_reply_delay_minutes: 5,
      reply_target_minutes: 5,
    };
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
    // The candidates: store messages within wait + 60 minutes, and the gap. No daily limit.
    expect(many.mock.calls[0][1]).toEqual([65, 5]);
    expect(claims()).toHaveLength(1);
    // The claim re-checks the gap against the trigger and stamps when the reply was due (trigger + wait).
    expect(claims()[0][1]).toEqual([CONV, ago(6), ago(1), 5, 60]);
    expect(send).toHaveBeenCalledWith('915550000001', { type: 'text', text: 'Hello, we got your message.' });
    expect(exec.mock.calls[0][0]).toContain("'bot'");
    expect(exec.mock.calls[0][1]).toEqual([CONV, 'Hello, we got your message.', 'wamid.auto']);
    expect(applyPendingStatuses).toHaveBeenCalledWith('wamid.auto');
  });

  it('sends nothing before the wait is over', async () => {
    const { autoReplySweep } = await service();
    many.mockResolvedValue([candidate({ store_times: [ago(4), ago(1)] })]);
    expect(await autoReplySweep(NOW)).toEqual(['wait']);
    expect(claims()).toHaveLength(0);
    expect(send).not.toHaveBeenCalled();
  });

  it('uses the wait and the gap from Settings', async () => {
    const { autoReplySweep } = await service();
    settings = { ...settings!, auto_reply_delay_minutes: 10, reply_target_minutes: 3 };
    many.mockResolvedValue([candidate({ store_times: [ago(8)] })]);
    expect(await autoReplySweep(NOW)).toEqual(['wait']);
    expect(many.mock.calls[0][1]).toEqual([70, 3]);
  });

  it('with no wait (the default, 0051) a message just in is due at once', async () => {
    const { autoReplySweep } = await service();
    settings = { ...settings!, auto_reply_delay_minutes: 0 };
    many.mockResolvedValue([candidate({ store_times: [NOW] })]);
    expect(await autoReplySweep(NOW)).toEqual(['sent']);
    // Store messages within 0 + 60 minutes.
    expect(many.mock.calls[0][1]).toEqual([60, 5]);
    expect(claims()[0][1]).toEqual([CONV, NOW, NOW, 5, 60]);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('sends nothing when we wrote to the store within the gap', async () => {
    const { autoReplySweep } = await service();
    settings = { ...settings!, auto_reply_delay_minutes: 0 };
    many.mockResolvedValue([
      candidate({ store_times: [ago(0.1)], last_reply_at: ago(4) }),
      candidate({ store_times: [ago(1.1), ago(0.1)], last_auto_reply_at: ago(1.1) }),
    ]);
    expect(await autoReplySweep(NOW)).toEqual(['recent', 'recent']);
    expect(claims()).toHaveLength(0);
    expect(send).not.toHaveBeenCalled();
  });

  it('a pass asked for while one is sending does not start a second sender: the first goes round again', async () => {
    const { autoReplySweep } = await service();
    settings = { ...settings!, auto_reply_delay_minutes: 0 };
    let release!: () => void;
    send.mockImplementationOnce(() => new Promise((r) => { release = () => r({ id: 'wamid.auto' }); }));
    // No `now`: only a real-clock pass goes round again, so the message is stamped with the real clock.
    const justIn = new Date();
    many.mockResolvedValueOnce([candidate({ store_times: [justIn] })]).mockResolvedValue([]);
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

  it('leaves a chat a person has answered, a Stop, and a late delivery', async () => {
    const { autoReplySweep } = await service();
    many.mockResolvedValue([
      candidate({ last_reply_at: ago(1) }),
      candidate({ latest_text: 'STOP' }),
      candidate({ latest_text: 'Stop', latest_payload: 'WA_STOP' }),
      candidate({ store_times: [ago(120)] }),
      candidate({ store_times: null }),
    ]);
    expect(await autoReplySweep(NOW)).toEqual(['answered', 'stop', 'stop', 'late', 'late']);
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
