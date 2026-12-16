import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { YES_TAP_THANKS } from '../../src/lib/wacrm-auto-reply-ai';

/**
 * WACRM's AI auto-reply (docs/wacrm.md §6a, client 2026-12-15). An AI reads what a store sent and
 * either stays quiet (its WhatsApp Business greeting, away message or card; a hello, "ok", "not
 * interested") or answers a question about TejoTime. When: after the WAIT (`auto_reply_delay_minutes`,
 * 0 = at once) unless a person answers first; once the store's messages have SETTLED (a burst is judged
 * together); never within the GAP (`reply_target_minutes`) of the AI's own last reply; never within 24
 * hours of a person's reply; and each store message is judged once.
 *
 * Proves the timing rule (`autoReplyTiming`, pure) and what one sweep does with each kind of chat, with
 * the database, the model, Meta and the store lookup stubbed. The real SQL, the claims and the webhook →
 * pass → model → Meta path are covered by scripts/smoke-wacrm.mjs (AUTO-REPLY); the prompt and the
 * checks on the model's answer by wacrm-auto-reply-ai.test.ts.
 */

const { many, one, exec, send, ready, recipientFor, applyPendingStatuses, complete, aiState } = vi.hoisted(() => ({
  many: vi.fn(async (_sql: string, _params?: unknown[]): Promise<unknown[]> => []),
  one: vi.fn(async (_sql: string, _params?: unknown[]): Promise<unknown> => null),
  exec: vi.fn(async (_sql: string, _params?: unknown[]) => 1),
  send: vi.fn(async (_to: string, _message: unknown): Promise<{ id: string | null; errorCode?: string }> => ({ id: 'wamid.auto' })),
  ready: vi.fn((): boolean => true),
  recipientFor: vi.fn(async (_businessId: string): Promise<string> => '915550000001'),
  applyPendingStatuses: vi.fn(async (_wamid: string) => 0),
  complete: vi.fn(async (_prompt: { system: string; user: string }): Promise<{ ok: true; text: string } | { ok: false; busy: boolean }> => ({
    ok: false,
    busy: false,
  })),
  aiState: { configured: true },
}));

vi.mock('../../src/db/pool', () => ({ exec, many, one, transaction: vi.fn(), pool: { on: vi.fn() } }));
vi.mock('../../src/integrations/whatsapp', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/integrations/whatsapp')>()),
  marketingSendingReady: ready,
  sendWhatsAppMessage: send,
}));
vi.mock('../../src/integrations/wacrm-ai', () => ({
  wacrmAi: {
    get configured() {
      return aiState.configured;
    },
    complete,
  },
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

const NOW = new Date('2026-12-15T11:00:00Z');
const ago = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000);
const secondsAgo = (s: number) => new Date(NOW.getTime() - s * 1_000);
/** A wall-clock time on one day (4:34 … 4:50). */
const at = (hhmm: string) => new Date(`2026-12-15T${hhmm}Z`);
/** Long enough after a message for it to have settled. */
const settledAfter = (d: Date) => new Date(d.getTime() + 11_000);
const CONV = '11111111-1111-4111-8111-111111111111';
const BIZ = '22222222-2222-4222-8222-222222222222';
/** The store's newest message: the AI's judgement is written on it (0062). */
const MSG = '44444444-4444-4444-8444-444444444444';
const NO_WAIT = { delayMinutes: 0, gapMinutes: 5 };

const ANSWER =
  'TejoTime is an online booking and queue system for your clinic. Customers see the live wait time and book online.\n\nWhen can we call you for a quick 5-minute demo?';
/** The model's answer, as the seam (integrations/wacrm-ai.ts) hands it over. */
const said = (text: string) => ({ ok: true as const, text });
const decision = (o: object) => said(JSON.stringify(o));
const REPLY = decision({ action: 'reply', kind: 'question', reply: ANSWER });
const QUIET = decision({ action: 'skip', kind: 'automated', reply: '' });
const BUSY = { ok: false as const, busy: true };
const REFUSED = { ok: false as const, busy: false };

async function service() {
  process.env = { ...process.env, ...TEST_ENV };
  return import('../../src/modules/wacrm/auto-reply.service');
}

describe('autoReplyTiming', () => {
  const chat = (
    storeMessages: Date[],
    over: { lastReplyAt?: Date | null; lastAutoReplyAt?: Date | null; checkedAt?: Date | null } = {},
  ) => ({ storeMessages, lastReplyAt: null, lastAutoReplyAt: null, checkedAt: null, ...over });

  it('answers a store, then not its bot’s instant answer to ours, then again a gap later', async () => {
    const { autoReplyTiming } = await service();
    // 4:34 the store asks: nothing from us yet, so due once it has settled.
    expect(autoReplyTiming(chat([at('04:34:00')]), NO_WAIT, settledAfter(at('04:34:00')))).toEqual({
      timing: 'due',
      triggerAt: at('04:34:00'),
    });
    // The AI answered it (stamped 4:34:00, when it was due), and was judged up to it.
    const answered = { lastAutoReplyAt: at('04:34:00'), checkedAt: at('04:34:00') };
    // 4:34:20 the store's own bot answers ours: within the gap, so the model is not even asked.
    const bot = [at('04:34:00'), at('04:34:20')];
    expect(autoReplyTiming(chat(bot, answered), NO_WAIT, settledAfter(at('04:34:20'))).timing).toBe('recent');
    // 4:40, a gap after the AI's reply: due again, for the 4:40 message (the 4:34:20 one is context).
    const later = [...bot, at('04:40:00')];
    expect(autoReplyTiming(chat(later, answered), NO_WAIT, settledAfter(at('04:40:00')))).toEqual({
      timing: 'due',
      triggerAt: at('04:40:00'),
    });
    // The gap is the minutes from Settings.
    expect(autoReplyTiming(chat(later, answered), { delayMinutes: 0, gapMinutes: 10 }, settledAfter(at('04:40:00'))).timing).toBe('recent');
  });

  it('judges a store message once: what was judged (answered or not) is not judged again', async () => {
    const { autoReplyTiming } = await service();
    // The AI stayed quiet for a 4:34 greeting: checked, nothing stamped.
    expect(autoReplyTiming(chat([at('04:34:00')], { checkedAt: at('04:34:00') }), NO_WAIT, settledAfter(at('04:34:00'))).timing).toBe(
      'checked',
    );
    // 4:35 a person at the store asks: the quiet greeting left no gap behind, so it is due at once.
    expect(
      autoReplyTiming(chat([at('04:34:00'), at('04:35:00')], { checkedAt: at('04:34:00') }), NO_WAIT, settledAfter(at('04:35:00'))),
    ).toEqual({ timing: 'due', triggerAt: at('04:35:00') });
  });

  it('waits for a burst to settle, and judges it from its first unjudged message', async () => {
    const { autoReplyTiming } = await service();
    // A greeting, then an away message 2 s later, the newest 3 s old: not yet.
    expect(autoReplyTiming(chat([secondsAgo(5), secondsAgo(3)]), NO_WAIT, NOW)).toEqual({ timing: 'wait', triggerAt: secondsAgo(5) });
    expect(autoReplyTiming(chat([secondsAgo(12), secondsAgo(10)]), NO_WAIT, NOW)).toEqual({ timing: 'due', triggerAt: secondsAgo(12) });
  });

  it('stays out of a chat for 24 hours after a person on the team replied in it', async () => {
    const { autoReplyTiming } = await service();
    expect(autoReplyTiming(chat([ago(1)], { lastReplyAt: ago(3 * 60) }), NO_WAIT, NOW).timing).toBe('person');
    expect(autoReplyTiming(chat([ago(1)], { lastReplyAt: ago(23 * 60 + 59) }), NO_WAIT, NOW).timing).toBe('person');
    expect(autoReplyTiming(chat([ago(1)], { lastReplyAt: ago(24 * 60) }), NO_WAIT, NOW).timing).toBe('due');
    // A person who answered after the store's newest message: that chat is answered.
    expect(autoReplyTiming(chat([ago(5)], { lastReplyAt: ago(4) }), NO_WAIT, NOW).timing).toBe('answered');
  });

  it('with a wait, waits from the trigger for a person; a person answering in it ends it', async () => {
    const { autoReplyTiming } = await service();
    const wait5 = { delayMinutes: 5, gapMinutes: 5 };
    expect(autoReplyTiming(chat([ago(4)]), wait5, NOW)).toEqual({ timing: 'wait', triggerAt: ago(4) });
    // More messages do not push it back, once they have settled.
    expect(autoReplyTiming(chat([ago(6), ago(0.5)]), wait5, NOW)).toEqual({ timing: 'due', triggerAt: ago(6) });
    expect(autoReplyTiming(chat([ago(6), ago(0.5)], { lastReplyAt: ago(2) }), wait5, NOW).timing).toBe('person');
  });

  it('leaves a chat the AI already answered after the store’s newest message', async () => {
    const { autoReplyTiming } = await service();
    expect(autoReplyTiming(chat([ago(1)], { lastAutoReplyAt: ago(1) }), NO_WAIT, NOW).timing).toBe('answered');
  });

  it('is too late once the store’s messages are older than the wait + an hour, or outside 24 hours', async () => {
    const { autoReplyTiming } = await service();
    expect(autoReplyTiming(chat([ago(59)]), NO_WAIT, NOW).timing).toBe('due');
    expect(autoReplyTiming(chat([ago(120)]), NO_WAIT, NOW).timing).toBe('late');
    expect(autoReplyTiming(chat([ago(61)]), NO_WAIT, NOW).timing).toBe('late');
    expect(autoReplyTiming(chat([]), NO_WAIT, NOW).timing).toBe('late');
    expect(autoReplyTiming(chat([ago(180), ago(1)]), NO_WAIT, NOW)).toEqual({ timing: 'due', triggerAt: ago(1) });
    const day = { delayMinutes: 1440, gapMinutes: 5 };
    expect(autoReplyTiming(chat([ago(1440)]), day, NOW).timing).toBe('late');
    expect(autoReplyTiming(chat([ago(1440), ago(1439)]), day, NOW).timing).toBe('due');
  });
});

describe('autoReplySweep', { timeout: 60_000 }, () => {
  let settings: { auto_reply_enabled: boolean; auto_reply_delay_minutes: number; reply_target_minutes: number } | null;
  let judgeWins: boolean;
  let claimWins: boolean;
  /** Whether the store was not yet marked interested (the flag flips). */
  let interestedFlips: boolean;
  /** The chat the model reads, NEWEST FIRST (as THREAD_SQL orders it). */
  let thread: { sender_type: string; content_type: string; content_text: string | null; created_at: Date }[];
  let candidates: Record<string, unknown>[];

  const candidate = (over: Record<string, unknown> = {}) => ({
    id: CONV,
    business_id: BIZ,
    last_reply_at: null,
    last_auto_reply_at: null,
    auto_reply_checked_at: null,
    store_times: [ago(6)],
    latest_text: 'how does this work?',
    latest_payload: null,
    latest_at: ago(6),
    latest_id: MSG,
    ...over,
  });
  const storeRow = (text: string | null, createdAt: Date, contentType = 'text') => ({
    sender_type: 'customer',
    content_type: contentType,
    content_text: text,
    created_at: createdAt,
  });
  const judges = () => one.mock.calls.filter(([sql]) => sql.includes('set auto_reply_checked_at'));
  const claims = () => one.mock.calls.filter(([sql]) => sql.includes('set last_auto_reply_at'));
  const candidateReads = () => many.mock.calls.filter(([sql]) => sql.includes('limit 100'));
  /** The judgements written on store messages: [messageId, kind, outcome]. */
  const judgements = () => exec.mock.calls.filter(([sql]) => sql.includes('set ai_kind')).map(([, params]) => params);
  const inserts = () => exec.mock.calls.filter(([sql]) => sql.includes('insert into wacrm_message'));
  const flagFlips = () => one.mock.calls.filter(([sql]) => sql.includes('set whatsapp_interested = true'));
  const notifications = () => exec.mock.calls.filter(([sql]) => sql.includes('insert into wacrm_notification'));

  beforeEach(() => {
    vi.clearAllMocks();
    // A fresh module each test: the busy cooldown is kept in process.
    vi.resetModules();
    settings = { auto_reply_enabled: true, auto_reply_delay_minutes: 5, reply_target_minutes: 5 };
    judgeWins = true;
    claimWins = true;
    interestedFlips = true;
    aiState.configured = true;
    thread = [storeRow('how does this work?', ago(6)), { sender_type: 'agent', content_type: 'template', content_text: 'Grow with TejoTime', created_at: ago(60) }];
    candidates = [];
    ready.mockReturnValue(true);
    send.mockResolvedValue({ id: 'wamid.auto' });
    recipientFor.mockResolvedValue('915550000001');
    complete.mockResolvedValue(REPLY);
    one.mockImplementation(async (sql: string) => {
      if (sql.includes('from wacrm_settings')) return settings;
      if (sql.includes('set auto_reply_checked_at')) return judgeWins ? { id: CONV } : null;
      if (sql.includes('set last_auto_reply_at')) return claimWins ? { id: CONV } : null;
      if (sql.includes('set whatsapp_interested = true')) return interestedFlips ? { name: 'Kriva Skin And Hair Clinic' } : null;
      if (sql.includes('from business')) return { name: 'Kriva Skin And Hair Clinic', category: 'Clinic' };
      return null;
    });
    many.mockImplementation(async (sql: string) => {
      if (sql.includes('limit 100')) return candidates;
      if (sql.includes('limit $3')) return thread.map((r) => ({ ...r }));
      return [];
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('a question gets the AI’s answer once the wait is over: judged, claimed, sent, stored as an AI message', async () => {
    const { autoReplySweep } = await service();
    candidates = [candidate()];
    expect(await autoReplySweep(NOW)).toEqual(['sent']);
    // The candidates: store messages within wait + 60 minutes, the gap, and the person's 24 hours.
    expect(candidateReads()[0][1]).toEqual([65, 5, 24]);
    // Judged up to the store's newest message, before the model was asked.
    expect(judges()).toHaveLength(1);
    expect(judges()[0][1]).toEqual([CONV, ago(6)]);
    // The model read the store's name and the chat, the question marked NEW.
    expect(complete).toHaveBeenCalledTimes(1);
    const prompt = complete.mock.calls[0][0];
    expect(prompt.user).toContain('Business: Kriva Skin And Hair Clinic (category: Clinic)');
    expect(prompt.user).toContain('[TejoTime] Grow with TejoTime\n[Business, NEW] how does this work?');
    // The claim to send re-checks the gap and the person rule; it stamps when the reply was due.
    expect(claims()).toHaveLength(1);
    expect(claims()[0][1]).toEqual([CONV, ago(6), ago(1), 5, 60, 24]);
    expect(send).toHaveBeenCalledWith('915550000001', { type: 'text', text: ANSWER });
    expect(exec.mock.calls[0][0]).toContain("'bot'");
    expect(exec.mock.calls[0][0]).toMatch(/ai_generated\)\s+values \(\$1, 'bot', 'text', \$2, \$3, 'sent', \$4\)/);
    // The last value is ai_generated: true for the model's answer.
    expect(exec.mock.calls[0][1]).toEqual([CONV, ANSWER, 'wamid.auto', true]);
    expect(applyPendingStatuses).toHaveBeenCalledWith('wamid.auto');
  });

  it('stays quiet for a store’s own automatic message: judged once, nothing sent, no gap started', async () => {
    const { autoReplySweep } = await service();
    complete.mockResolvedValue(QUIET);
    thread = [storeRow('🌸 Welcome to Kriva Skin & Hair Clinic 🌸', ago(6))];
    candidates = [candidate({ latest_text: '🌸 Welcome to Kriva Skin & Hair Clinic 🌸' })];
    expect(await autoReplySweep(NOW)).toEqual(['skipped']);
    expect(judges()).toHaveLength(1);
    expect(complete).toHaveBeenCalledTimes(1);
    expect(claims()).toHaveLength(0);
    expect(send).not.toHaveBeenCalled();
    // The only write: what the AI made of it, on the store's message, for the inbox to show.
    expect(exec).toHaveBeenCalledTimes(1);
    expect(judgements()).toEqual([[MSG, 'automated', 'quiet']]);
  });

  it('sends nothing when the model refuses the call, answers nonsense, or writes a price or a link: never a fixed text', async () => {
    const { autoReplySweep } = await service();
    complete
      .mockResolvedValueOnce(REFUSED)
      .mockResolvedValueOnce(said('I think this is a question'))
      .mockResolvedValueOnce(decision({ action: 'reply', kind: 'question', reply: 'Only ₹499 a month!' }))
      .mockResolvedValueOnce(decision({ action: 'reply', kind: 'question', reply: 'See https://www.tejotime.com' }));
    candidates = [candidate(), candidate(), candidate(), candidate()];
    expect(await autoReplySweep(NOW)).toEqual(['ai_failed', 'ai_failed', 'rejected', 'rejected']);
    expect(claims()).toHaveLength(0);
    expect(send).not.toHaveBeenCalled();
  });

  it('when the model is busy (rate limit, outage), gives the message back, stops the pass, and asks again after a minute', async () => {
    const { autoReplySweep, AUTO_REPLY_BUSY_COOLDOWN_SECONDS } = await service();
    const OTHER = '33333333-3333-4333-8333-333333333333';
    complete.mockResolvedValueOnce(BUSY);
    candidates = [candidate(), candidate({ id: OTHER })];
    // The first chat's model call is rate-limited: the second is left for the next pass, not asked at once.
    expect(await autoReplySweep(NOW)).toEqual(['ai_busy']);
    expect(complete).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
    // The claim to judge is given back, to what it was before (nothing judged yet), unless moved since.
    const release = exec.mock.calls.find(([sql]) => sql.includes('auto_reply_checked_at = $3'));
    expect(release?.[1]).toEqual([CONV, ago(6), null]);
    expect(release?.[0]).toMatch(/where id = \$1 and auto_reply_checked_at = \$2/);
    // The next pass: that chat cools down, the other is judged and answered.
    const soon = new Date(NOW.getTime() + 15_000);
    expect(await autoReplySweep(soon)).toEqual(['cooldown', 'sent']);
    expect(complete).toHaveBeenCalledTimes(2);
    // A minute on, the first is asked again and answered.
    const later = new Date(NOW.getTime() + AUTO_REPLY_BUSY_COOLDOWN_SECONDS * 1_000 + 1);
    candidates = [candidate()];
    expect(await autoReplySweep(later)).toEqual(['sent']);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('does not ask the model about a voice note, a location or a sticker alone, and leaves it judged', async () => {
    const { autoReplySweep } = await service();
    thread = [storeRow(null, ago(6), 'audio')];
    candidates = [candidate({ latest_text: null })];
    expect(await autoReplySweep(NOW)).toEqual(['no_text']);
    thread = [storeRow('21.1486583,72.7729761', ago(6), 'location'), storeRow(null, ago(6.1), 'image')];
    expect(await autoReplySweep(NOW)).toEqual(['no_text']);
    expect(judges()).toHaveLength(2);
    expect(complete).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('judges a burst once it settles, all of it in one call: the greeting stays context, the question is answered', async () => {
    const { autoReplySweep } = await service();
    settings = { ...settings!, auto_reply_delay_minutes: 0 };
    candidates = [candidate({ store_times: [secondsAgo(4), secondsAgo(3)], latest_at: secondsAgo(3) })];
    expect(await autoReplySweep(NOW)).toEqual(['wait']);
    expect(judges()).toHaveLength(0);
    expect(complete).not.toHaveBeenCalled();

    thread = [storeRow('how does this work?', secondsAgo(3)), storeRow('Welcome to Kriva Skin & Hair Clinic', secondsAgo(4))];
    const later = new Date(NOW.getTime() + 10_000);
    expect(await autoReplySweep(later)).toEqual(['sent']);
    expect(complete).toHaveBeenCalledTimes(1);
    expect(complete.mock.calls[0][0].user).toContain(
      '[Business, NEW] Welcome to Kriva Skin & Hair Clinic\n[Business, NEW] how does this work?',
    );
  });

  it('marks only the store messages after the last judged one as NEW', async () => {
    const { autoReplySweep } = await service();
    thread = [storeRow('what is this?', ago(6)), storeRow('Thank you for contacting SAVANI SKIN', ago(30))];
    candidates = [candidate({ store_times: [ago(30), ago(6)], auto_reply_checked_at: ago(30) })];
    expect(await autoReplySweep(NOW)).toEqual(['sent']);
    expect(complete.mock.calls[0][0].user).toContain('[Business] Thank you for contacting SAVANI SKIN\n[Business, NEW] what is this?');
  });

  it('stays out of a chat a person replied in within 24 hours, and of one already judged', async () => {
    const { autoReplySweep } = await service();
    candidates = [candidate({ last_reply_at: ago(3 * 60) }), candidate({ auto_reply_checked_at: ago(6) })];
    expect(await autoReplySweep(NOW)).toEqual(['person', 'checked']);
    expect(judges()).toHaveLength(0);
    expect(complete).not.toHaveBeenCalled();
  });

  it('sends nothing before the wait is over, or within the gap of the AI’s last reply', async () => {
    const { autoReplySweep } = await service();
    candidates = [
      candidate({ store_times: [ago(4), ago(1)], latest_at: ago(1) }),
      candidate({ store_times: [ago(7), ago(6)], last_auto_reply_at: ago(7), auto_reply_checked_at: ago(7) }),
    ];
    expect(await autoReplySweep(NOW)).toEqual(['wait', 'recent']);
    expect(complete).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('uses the wait and the gap from Settings', async () => {
    const { autoReplySweep } = await service();
    settings = { ...settings!, auto_reply_delay_minutes: 10, reply_target_minutes: 3 };
    candidates = [candidate({ store_times: [ago(8)], latest_at: ago(8) })];
    expect(await autoReplySweep(NOW)).toEqual(['wait']);
    expect(candidateReads()[0][1]).toEqual([70, 3, 24]);
  });

  it('asks the model once per message: a lost claim to judge asks nothing, a lost claim to send sends nothing', async () => {
    const { autoReplySweep } = await service();
    candidates = [candidate()];
    judgeWins = false;
    expect(await autoReplySweep(NOW)).toEqual(['taken']);
    expect(complete).not.toHaveBeenCalled();
    judgeWins = true;
    claimWins = false;
    expect(await autoReplySweep(NOW)).toEqual(['taken']);
    expect(complete).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
  });

  it('does nothing at all when it is off, when the backend has no AI key, or sending is not set up', async () => {
    const { autoReplySweep } = await service();
    candidates = [candidate()];
    settings = { ...settings!, auto_reply_enabled: false };
    expect(await autoReplySweep(NOW)).toEqual([]);
    settings = { ...settings!, auto_reply_enabled: true };
    aiState.configured = false;
    expect(await autoReplySweep(NOW)).toEqual([]);
    aiState.configured = true;
    ready.mockReturnValue(false);
    expect(await autoReplySweep(NOW)).toEqual([]);
    expect(many).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('a Yes tap on our button gets the fixed thank-you with no model call, stored as a person-free bot message', async () => {
    const { autoReplySweep } = await service();
    candidates = [candidate({ latest_text: 'हाँ, रुचि है', latest_payload: 'INTERESTED' })];
    expect(await autoReplySweep(NOW)).toEqual(['sent']);
    expect(complete).not.toHaveBeenCalled();
    expect(judges()).toHaveLength(1);
    expect(claims()).toHaveLength(1);
    expect(send).toHaveBeenCalledWith('915550000001', { type: 'text', text: YES_TAP_THANKS });
    // Not an AI message, so no AI badge; the flag and the bell are the webhook's job, not done twice.
    expect(exec.mock.calls[0][1]).toEqual([CONV, YES_TAP_THANKS, 'wamid.auto', false]);
    expect(flagFlips()).toHaveLength(0);
    expect(notifications()).toHaveLength(0);
    expect(judgements()).toEqual([[MSG, 'interested', 'replied']]);
  });

  it('the thank-you is not an AI reply and obeys the same rules: a person’s reply or a lost claim stops it', async () => {
    const { autoReplySweep } = await service();
    claimWins = false;
    candidates = [candidate({ latest_text: 'हाँ, रुचि है', latest_payload: 'INTERESTED' })];
    expect(await autoReplySweep(NOW)).toEqual(['taken']);
    expect(send).not.toHaveBeenCalled();
    // A typed "yes" has no payload: the model reads it as before.
    claimWins = true;
    candidates = [candidate({ latest_text: 'yes', latest_payload: null })];
    await autoReplySweep(NOW);
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it('a No tap is honoured like a Stop: nothing sent, the model never asked', async () => {
    const { autoReplySweep } = await service();
    candidates = [
      candidate({ latest_text: 'नहीं, धन्यवाद', latest_payload: 'NOT_INTERESTED' }),
      candidate({ latest_text: 'नहीं, धन्यवाद', latest_payload: 'No-Button-Payload' }),
    ];
    expect(await autoReplySweep(NOW)).toEqual(['stop', 'stop']);
    expect(complete).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('leaves a Stop and a late delivery without asking the model', async () => {
    const { autoReplySweep } = await service();
    candidates = [
      candidate({ latest_text: 'STOP' }),
      candidate({ latest_text: 'Stop', latest_payload: 'WA_STOP' }),
      candidate({ store_times: [ago(120)], latest_at: ago(120) }),
      candidate({ store_times: null }),
    ];
    expect(await autoReplySweep(NOW)).toEqual(['stop', 'stop', 'late', 'late']);
    expect(judges()).toHaveLength(0);
    expect(complete).not.toHaveBeenCalled();
  });

  it('stores nothing when Meta refuses, and one store failing does not stop the next', async () => {
    const { autoReplySweep } = await service();
    send.mockResolvedValueOnce({ id: null, errorCode: '131047' });
    recipientFor.mockRejectedValueOnce(new Error('no number'));
    candidates = [candidate(), candidate(), candidate()];
    expect(await autoReplySweep(NOW)).toEqual(['recipient', 'failed', 'sent']);
    expect(inserts()).toHaveLength(1);
    // The first two wrote an answer that never went: "held" under the store's message.
    expect(judgements()).toEqual([
      [MSG, 'question', 'held'],
      [MSG, 'question', 'held'],
      [MSG, 'question', 'replied'],
    ]);
  });

  it('writes what the AI made of each message under it: replied, quiet, held, failed; nothing while busy or for a voice note', async () => {
    const { autoReplySweep } = await service();
    complete
      .mockResolvedValueOnce(REPLY)
      .mockResolvedValueOnce(decision({ action: 'skip', kind: 'greeting', reply: '' }))
      .mockResolvedValueOnce(decision({ action: 'reply', kind: 'question', reply: 'Only ₹499 a month!' }))
      .mockResolvedValueOnce(said('no json here'));
    const ids = ['a', 'b', 'c', 'd'].map((x) => `${x.repeat(8)}-${x.repeat(4)}-4${x.repeat(3)}-8${x.repeat(3)}-${x.repeat(12)}`);
    candidates = ids.map((latest_id) => candidate({ latest_id }));
    expect(await autoReplySweep(NOW)).toEqual(['sent', 'skipped', 'rejected', 'ai_failed']);
    expect(judgements()).toEqual([
      [ids[0], 'question', 'replied'],
      [ids[1], 'greeting', 'quiet'],
      [ids[2], 'question', 'held'],
      [ids[3], null, 'failed'],
    ]);
    // The SQL: only a store message, and updated_at moves so the open chat re-reads it.
    const sql = exec.mock.calls.find(([q]) => q.includes('set ai_kind'))![0];
    expect(sql).toMatch(/updated_at = now\(\)/);
    expect(sql).toMatch(/sender_type = 'customer'/);

    // A lost claim to send (a person replied while the model thought): held.
    exec.mockClear();
    claimWins = false;
    candidates = [candidate()];
    expect(await autoReplySweep(NOW)).toEqual(['taken']);
    expect(judgements()).toEqual([[MSG, 'question', 'held']]);

    // Busy, and a voice note: nothing is written (busy is judged again later; a voice note never asked).
    exec.mockClear();
    claimWins = true;
    complete.mockResolvedValueOnce(BUSY);
    expect(await autoReplySweep(NOW)).toEqual(['ai_busy']);
    thread = [storeRow(null, ago(6), 'audio')];
    candidates = [candidate({ id: '55555555-5555-4555-8555-555555555555', latest_text: null })];
    expect(await autoReplySweep(NOW)).toEqual(['no_text']);
    expect(judgements()).toEqual([]);
  });

  it('a store the AI finds interested gets the Interested flag, and each owner one notification, once', async () => {
    const { autoReplySweep } = await service();
    const INTERESTED = decision({ action: 'reply', kind: 'interested', reply: ANSWER });
    complete.mockResolvedValue(INTERESTED);
    thread = [storeRow('send details', ago(6))];
    candidates = [candidate({ latest_text: 'send details' })];
    expect(await autoReplySweep(NOW)).toEqual(['sent']);
    // The flag the Interested button sets, only if not set yet.
    expect(flagFlips()).toHaveLength(1);
    expect(flagFlips()[0][0]).toMatch(/where id = \$1 and not whatsapp_interested/);
    expect(flagFlips()[0][1]).toEqual([BIZ]);
    // One notification for every active owner admin, naming the store and opening the chat.
    expect(notifications()).toHaveLength(1);
    const [sql, params] = notifications()[0];
    expect(sql).toMatch(/'store_interested'/);
    expect(sql).toMatch(/a\.role = 'owner' and a\.is_active/);
    expect(params).toEqual([CONV, BIZ, 'Kriva Skin And Hair Clinic is interested. The AI read their message.']);
    expect(judgements()).toEqual([[MSG, 'interested', 'replied']]);

    // Already marked (the button, or an earlier message): no second notification.
    exec.mockClear();
    one.mockClear();
    interestedFlips = false;
    expect(await autoReplySweep(NOW)).toEqual(['sent']);
    expect(flagFlips()).toHaveLength(1);
    expect(notifications()).toHaveLength(0);

    // Interest counts even when its answer is refused (a price), and never for a question.
    exec.mockClear();
    one.mockClear();
    interestedFlips = true;
    complete
      .mockResolvedValueOnce(decision({ action: 'reply', kind: 'interested', reply: 'Only Rs 499 a month' }))
      .mockResolvedValueOnce(REPLY);
    candidates = [candidate(), candidate()];
    expect(await autoReplySweep(NOW)).toEqual(['rejected', 'sent']);
    expect(flagFlips()).toHaveLength(1);
    expect(notifications()).toHaveLength(1);
  });

  it('a failure marking the store interested never stops the reply', async () => {
    const { autoReplySweep } = await service();
    complete.mockResolvedValue(decision({ action: 'reply', kind: 'interested', reply: ANSWER }));
    exec.mockImplementation(async (sql: string) => {
      if (sql.includes('insert into wacrm_notification')) throw new Error('db down');
      return 1;
    });
    candidates = [candidate()];
    expect(await autoReplySweep(NOW)).toEqual(['sent']);
    expect(send).toHaveBeenCalledTimes(1);
    exec.mockImplementation(async () => 1);
  });

  it('a pass asked for while one is sending does not start a second one: the first goes round again', async () => {
    const { autoReplySweep } = await service();
    settings = { ...settings!, auto_reply_delay_minutes: 0 };
    let release!: () => void;
    send.mockImplementationOnce(() => new Promise((r) => { release = () => r({ id: 'wamid.auto' }); }));
    // No `now`: only a real-clock pass goes round again, so the message is timed by the real clock.
    const settledIn = new Date(Date.now() - 20_000);
    thread = [storeRow('what is this?', settledIn)];
    let reads = 0;
    many.mockImplementation(async (sql: string) => {
      if (sql.includes('limit 100')) return reads++ === 0 ? [candidate({ store_times: [settledIn], latest_at: settledIn })] : [];
      if (sql.includes('limit $3')) return thread;
      return [];
    });
    const first = autoReplySweep();
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(await autoReplySweep()).toEqual([]);
    release();
    expect(await first).toEqual(['sent']);
    // The running pass read the candidates a second time for the message that came in meanwhile.
    expect(reads).toBe(2);
  });

  it('the webhook’s pass runs once the message has had time to settle, not at once', async () => {
    const { autoReplySoon, AUTO_REPLY_SETTLE_SECONDS } = await service();
    vi.useFakeTimers();
    autoReplySoon();
    await vi.advanceTimersByTimeAsync(AUTO_REPLY_SETTLE_SECONDS * 1_000 - 1);
    expect(one).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(600);
    await vi.waitFor(() => expect(one).toHaveBeenCalled());
  });
});
