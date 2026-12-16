import { logger } from '../../config/logger';
import { exec, many, one } from '../../db/pool';
import { marketingSendingReady, sendWhatsAppMessage } from '../../integrations/whatsapp';
import { wacrmAi } from '../../integrations/wacrm-ai';
import {
  buildAutoReplyPrompt,
  hasWords,
  parseAutoReplyDecision,
  THREAD_LIMIT,
  YES_TAP_THANKS,
  type AutoReplyDecision,
  type ThreadMessage,
} from '../../lib/wacrm-auto-reply-ai';
import { replyIntent } from '../whatsapp-marketing/marketing-webhook';
import { recipientFor } from './inbox.service';
import { applyPendingStatuses } from './wacrm-webhook';

/**
 * WACRM's AI auto-reply (docs/wacrm.md §6a). When a store writes to the WACRM sender, an AI reads what
 * it sent and either stays quiet or answers it.
 *
 * Why (client 2026-12-15): almost every store runs a WhatsApp Business account, so the first thing it
 * sends back is its own greeting, away message or business card, and the fixed "Hello, welcome to
 * Tejotime! We got your message and will reply shortly" (2026-12-03 to 2026-12-15) answered a bot with
 * a bot. Now the model stays quiet for those, for greetings, "ok", "thanks" and "not interested", and
 * answers questions about TejoTime and interest briefly (lib/wacrm-auto-reply-ai.ts holds the rules).
 * When the model can't be asked, or its answer breaks a rule, NOTHING is sent: there is no fixed text
 * to fall back on, because that is what misled stores.
 *
 * When a store message is judged, `autoReplyTiming` decides. Settings give two numbers:
 *   - the WAIT, `wacrm_settings.auto_reply_delay_minutes` (0051, default 0): how long to wait for a
 *     person to answer before the AI does;
 *   - the GAP, `wacrm_settings.reply_target_minutes` (default 5, also the dashboard's "late" line): no
 *     AI reply for a store message that came within the gap of the AI's own last reply. This is what
 *     stops two bots answering each other: the store's bot answers ours within seconds.
 * And three rules of its own:
 *   - SETTLE: the newest store message must be AUTO_REPLY_SETTLE_SECONDS old, so a burst (a greeting,
 *     then an away message, then a business card, a second apart) is judged once, together;
 *   - PERSON: once a person on the team has replied in the chat, the AI stays out of it for
 *     AUTO_REPLY_PERSON_PAUSE_HOURS (client 2026-12-15), so it never cuts into a conversation;
 *   - CHECKED: a store message is judged once. `auto_reply_checked_at` (0061) is the Meta time of the
 *     newest store message judged, whether the AI answered or stayed quiet.
 * The older rules still hold: the store's messages must be recent (the last wait +
 * AUTO_REPLY_MAX_LATE_MINUTES by Meta's clock, and the newest inside WhatsApp's 24 hours), the chat must
 * not be closed, and a Stop, an opted-out or an invalid store gets nothing.
 *
 * Text only: no template is needed, because the store's own message opened WhatsApp's 24-hour window,
 * and Meta does not charge for replies inside it.
 *
 * The webhook never sends it itself: it asks for a pass a settle time after it stores a store's message
 * (`autoReplySoon`). A sweep (scheduler.ts, every AUTO_REPLY_SWEEP_SECONDS) runs the same pass on a
 * timer, so a wait still ends, and a message that came during a restart is still judged.
 *
 * Two claims, each one conditional UPDATE:
 *   - the claim to JUDGE moves `auto_reply_checked_at` to the newest store message, before the model is
 *     asked, so two passes never ask it twice for one message;
 *   - the claim to SEND, only when the model answered, re-checks the gap and the person rule against
 *     the trigger and stamps `last_auto_reply_at`, so a person's reply that lands while the model is
 *     thinking stops the send, and two passes can never both send. It stamps when the reply was DUE
 *     (trigger + wait), not when it went, so the gap runs from store message to store message; when it
 *     goes much later than due, the send time less AUTO_REPLY_PROMPT_SECONDS. A send Meta refused is
 *     not tried again for that message.
 *
 * When the model is BUSY (Groq's rate limit, an outage, a timeout; integrations/wacrm-ai.ts) the claim
 * to judge is given back, so the message is judged on a later pass, as long as it is still recent. That
 * chat waits AUTO_REPLY_BUSY_COOLDOWN_SECONDS, so one chat the provider keeps failing on can't hold up
 * the others, and the pass stops there rather than asking again at once. Groq's free tier answers about
 * six judgements a minute, so a campaign batch's burst of greetings is worked through in order, and a
 * real question in it is still answered. A model that answered nonsense is not asked again.
 *
 * The reply is stored as a `bot` message with `ai_generated`, so the inbox shows the "AI" badge and the
 * dashboard counts it as an AI reply. It does not touch the conversation's preview, unread count or
 * `last_reply_at`: the store's message stays on top, and the store stays in the dashboard's reply queue
 * until a PERSON answers.
 *
 * Shown and acted on (0062, TSB-23): every judgement is written on the store's newest message
 * (`ai_kind`, `ai_outcome`), so the inbox says under it what the AI made of it and what it did. A store
 * judged `interested` ("send details", "call me") gets the Interested flag, the one the Interested button
 * sets, and when that flag flips each owner admin gets a `store_interested` notification.
 */

export const AUTO_REPLY_MAX_LATE_MINUTES = 60;
export const AUTO_REPLY_SWEEP_SECONDS = 15;
/** How late after "due" a send may be and still stamp the due time (see the claim to send). */
export const AUTO_REPLY_PROMPT_SECONDS = 60;
/** The newest store message must be this old before the AI judges, so a burst is judged together. */
export const AUTO_REPLY_SETTLE_SECONDS = 10;
/** After a person on the team replies in a chat, the AI stays out of it this long (client 2026-12-15). */
export const AUTO_REPLY_PERSON_PAUSE_HOURS = 24;
/** A chat the model was too busy to judge is asked again no sooner than this. */
export const AUTO_REPLY_BUSY_COOLDOWN_SECONDS = 60;
/** WhatsApp's customer-service window: past it Meta refuses free-form text. */
const WHATSAPP_WINDOW_MS = 24 * 3_600_000;

export interface AutoReplyRule {
  /** The wait for a person, `auto_reply_delay_minutes`; 0 = at once. */
  delayMinutes: number;
  /** The gap after the AI's last reply, `reply_target_minutes`. */
  gapMinutes: number;
}

export interface AutoReplyChat {
  /** Meta's time of the store's messages, oldest first. Older ones may be included; they are ignored. */
  storeMessages: Date[];
  /** A person's last reply (`last_reply_at`). */
  lastReplyAt: Date | null;
  /** When the AI's last reply was due (`last_auto_reply_at`, the claim to send's stamp). */
  lastAutoReplyAt: Date | null;
  /** The newest store message already judged (`auto_reply_checked_at`). */
  checkedAt: Date | null;
}

/**
 * - `due`: ask the model now; `triggerAt` is the store message it answers.
 * - `wait`: the wait for a person, or the settle, is not over.
 * - `recent`: no unjudged store message came at least the gap after the AI's last reply.
 * - `answered`: we wrote after the store's newest message.
 * - `person`: a person on the team replied within the last 24 hours.
 * - `checked`: the store's newest message was already judged.
 * - `late`: nothing recent enough to answer.
 */
export type AutoReplyTiming = 'due' | 'wait' | 'recent' | 'answered' | 'person' | 'checked' | 'late';

/**
 * The whole timing rule, pure, so it is tested on its own (tests/unit/wacrm-auto-reply.test.ts). The
 * sweep's SQL only narrows the chats and hands over each one's store messages.
 */
export function autoReplyTiming(
  chat: AutoReplyChat,
  rule: AutoReplyRule,
  now: Date,
): { timing: AutoReplyTiming; triggerAt: Date | null } {
  const t = now.getTime();
  const oldest = t - (rule.delayMinutes + AUTO_REPLY_MAX_LATE_MINUTES) * 60_000;
  const recent = chat.storeMessages.map((d) => d.getTime()).filter((m) => m > oldest).sort((a, b) => a - b);
  const newest = recent[recent.length - 1];
  if (newest === undefined || t - newest >= WHATSAPP_WINDOW_MS) return { timing: 'late', triggerAt: null };

  const person = chat.lastReplyAt?.getTime() ?? -Infinity;
  const ai = chat.lastAutoReplyAt?.getTime() ?? -Infinity;
  if (Math.max(person, ai) >= newest) return { timing: 'answered', triggerAt: null };
  if (t - person < AUTO_REPLY_PERSON_PAUSE_HOURS * 3_600_000) return { timing: 'person', triggerAt: null };
  const checked = chat.checkedAt?.getTime() ?? -Infinity;
  if (checked >= newest) return { timing: 'checked', triggerAt: null };

  const trigger = recent.find((m) => m > checked && m >= ai + rule.gapMinutes * 60_000);
  if (trigger === undefined) return { timing: 'recent', triggerAt: null };
  const settled = t - newest >= AUTO_REPLY_SETTLE_SECONDS * 1_000;
  if (t < trigger + rule.delayMinutes * 60_000 || !settled) return { timing: 'wait', triggerAt: new Date(trigger) };
  return { timing: 'due', triggerAt: new Date(trigger) };
}

export type AutoReplyOutcome =
  | 'sent'
  | 'failed'
  | AutoReplyTiming
  | 'stop'
  | 'no_text'
  | 'skipped'
  | 'rejected'
  | 'ai_failed'
  /** The model was busy or down: the message is given back, to be judged on a later pass. */
  | 'ai_busy'
  /** The model was busy for this chat a moment ago: not asked again yet. */
  | 'cooldown'
  | 'recipient'
  | 'taken';

interface Candidate {
  id: string;
  business_id: string;
  last_reply_at: Date | null;
  last_auto_reply_at: Date | null;
  auto_reply_checked_at: Date | null;
  /** The store's messages from the last wait + an hour, oldest first; null when none. */
  store_times: Date[] | null;
  latest_text: string | null;
  latest_payload: string | null;
  /** Meta's time of the store's newest message. */
  latest_at: Date;
  /** The store's newest message: the AI's judgement is written on it (0062). */
  latest_id: string;
}

/*
 * The chats that may be due. Looser than the rule (autoReplyTiming has the last word), but it applies
 * the gap, the person rule and "already judged" to the newest message, so chats that can't be due never
 * fill the LIMIT and starve one that is: a campaign batch's 200 stores answering with their greetings
 * at once are judged once each, then drop out. `last_inbound_at` (when OUR webhook stored the newest
 * message) is never earlier than Meta's time. The age filter uses idx_wacrm_conversation_waiting.
 */
const CANDIDATES_SQL = `
  select c.id, c.business_id, c.last_reply_at, c.last_auto_reply_at, c.auto_reply_checked_at, s.store_times,
         l.content_text as latest_text, l.interactive_reply_id as latest_payload, l.created_at as latest_at,
         l.id as latest_id
    from wacrm_conversation c
    join business b on b.id = c.business_id
    cross join lateral (
      select m.id, m.content_text, m.interactive_reply_id, m.created_at
        from wacrm_message m
       where m.conversation_id = c.id and m.sender_type = 'customer'
       order by m.created_at desc, m.id desc
       limit 1
    ) l
    cross join lateral (
      select array_agg(m.created_at order by m.created_at) as store_times
        from wacrm_message m
       where m.conversation_id = c.id and m.sender_type = 'customer'
         and m.created_at > now() - make_interval(mins => $1)
    ) s
   where c.status <> 'closed'
     and c.last_inbound_at > now() - make_interval(mins => $1)
     and l.created_at > coalesce(c.auto_reply_checked_at, '-infinity'::timestamptz)
     and coalesce(c.last_auto_reply_at, '-infinity'::timestamptz) <= c.last_inbound_at - make_interval(mins => $2)
     and (c.last_reply_at is null or c.last_reply_at < now() - make_interval(hours => $3))
     and not b.whatsapp_opted_out and not b.whatsapp_invalid
   order by c.last_inbound_at
   limit 100`;

/* The claim to judge: only one pass asks the model about a store's newest message ($2). */
const JUDGE_SQL = `
  update wacrm_conversation
     set auto_reply_checked_at = $2::timestamptz, updated_at = now()
   where id = $1
     and status <> 'closed'
     and coalesce(auto_reply_checked_at, '-infinity'::timestamptz) < $2::timestamptz
   returning id`;

/* The model was busy: give the message back, unless something judged a newer one meanwhile. */
const RELEASE_SQL = `
  update wacrm_conversation
     set auto_reply_checked_at = $3::timestamptz, updated_at = now()
   where id = $1 and auto_reply_checked_at = $2::timestamptz`;

/* The chat the model reads: its last messages up to the newest store message judged, newest first. */
const THREAD_SQL = `
  select m.sender_type, m.content_type, m.content_text, m.created_at
    from wacrm_message m
   where m.conversation_id = $1 and m.created_at <= $2::timestamptz
     and (m.sender_type = 'customer' or m.status <> 'failed')
   order by m.created_at desc, m.id desc
   limit $3`;

/*
 * The claim to send: the gap again, against the trigger ($2), and the person rule ($6 hours),
 * atomically. A person's reply while the model was thinking, or another pass that already sent for
 * this trigger, makes the UPDATE match nothing. The stamp is when the reply was due ($3), or, when it
 * goes much later than that, about now.
 */
const CLAIM_SQL = `
  update wacrm_conversation
     set last_auto_reply_at = greatest($3::timestamptz, now() - make_interval(secs => $5)), updated_at = now()
   where id = $1
     and status <> 'closed'
     and last_inbound_at is not null
     and coalesce(last_auto_reply_at, '-infinity'::timestamptz) <= $2::timestamptz - make_interval(mins => $4)
     and (last_reply_at is null or last_reply_at < now() - make_interval(hours => $6))
   returning id`;

const asDate = (v: Date | string | null): Date | null => (v ? new Date(v) : null);

/**
 * What became of a judgement, shown under the store's message in the inbox (0062, TSB-23):
 * `replied` sent; `quiet` the AI chose not to answer; `held` it wrote an answer that was not sent (a
 * rule broke, a person replied first, Meta refused, no number); `failed` no usable answer.
 */
export type AiOutcome = 'replied' | 'quiet' | 'held' | 'failed';

/* The judgement, on the newest store message judged. updated_at moves so the open chat re-reads it. */
const JUDGEMENT_SQL = `
  update wacrm_message set ai_kind = $2, ai_outcome = $3, updated_at = now()
   where id = $1 and sender_type = 'customer'`;

/*
 * A store the AI found interested gets the Interested flag, the one the Interested button sets
 * (marketing-webhook.ts). Only a flip notifies: a store already marked never notifies twice.
 */
const INTERESTED_SQL = `
  update business set whatsapp_interested = true
   where id = $1 and not whatsapp_interested
   returning name`;

/* One notification for each owner admin (WACRM is owner-only; the query session.service.ts uses). */
const INTERESTED_NOTIFY_SQL = `
  insert into wacrm_notification (admin_id, type, conversation_id, business_id, title, body)
  select a.id, 'store_interested', $1, $2, 'Store interested', $3
    from admins a
   where a.role = 'owner' and a.is_active`;

/** Never throws: showing the judgement must not stop the reply. */
async function recordJudgement(messageId: string, kind: AutoReplyDecision['kind'] | null, outcome: AiOutcome): Promise<void> {
  await exec(JUDGEMENT_SQL, [messageId, kind, outcome]).catch((err) =>
    logger.warn({ err, messageId }, 'WACRM AI auto-reply: judgement not recorded'),
  );
}

/** Never throws. True when this judgement ticked the store's Interested flag. */
async function markInterested(c: Candidate): Promise<boolean> {
  try {
    const flipped = await one<{ name: string | null }>(INTERESTED_SQL, [c.business_id]);
    if (!flipped) return false;
    const name = flipped.name?.trim() || 'A store';
    await exec(INTERESTED_NOTIFY_SQL, [c.id, c.business_id, `${name} is interested. The AI read their message.`]);
    logger.info({ conversationId: c.id, businessId: c.business_id }, 'WACRM AI auto-reply: store marked interested');
    return true;
  } catch (err) {
    logger.warn({ err, conversationId: c.id }, 'WACRM AI auto-reply: interested flag not set');
    return false;
  }
}

/**
 * The model's decision about a store's newest messages: 'busy' when it should be asked again later,
 * null when it answered nothing usable.
 */
async function decide(c: Candidate, checkedBefore: Date | null, latestAt: Date): Promise<AutoReplyDecision | 'no_text' | 'busy' | null> {
  const rows = await many<{ sender_type: string; content_type: string; content_text: string | null; created_at: Date }>(THREAD_SQL, [
    c.id,
    latestAt,
    THREAD_LIMIT,
  ]);
  const before = checkedBefore?.getTime() ?? -Infinity;
  const thread: ThreadMessage[] = rows.reverse().map((r) => ({
    from: r.sender_type === 'customer' ? 'store' : 'tejotime',
    contentType: r.content_type,
    text: r.content_text,
    isNew: r.sender_type === 'customer' && new Date(r.created_at).getTime() > before,
  }));
  // A voice note, a location or a sticker alone: a person listens or looks; the model is not asked.
  if (!thread.some((m) => m.isNew && hasWords(m))) return 'no_text';
  const store = await one<{ name: string | null; category: string | null }>('select name, category from business where id = $1', [
    c.business_id,
  ]);
  const answer = await wacrmAi.complete(buildAutoReplyPrompt({ storeName: store?.name ?? '', category: store?.category ?? null, thread }));
  if (!answer.ok) return answer.busy ? 'busy' : null;
  // Groq, or Google AI when Groq was limited (2026-12-15): which one judged is worth knowing in the logs.
  logger.info({ conversationId: c.id, provider: answer.provider }, 'WACRM AI auto-reply: judged');
  return parseAutoReplyDecision(answer.text);
}

/** Chats the model was busy for, and when they may be asked again. In process, like the scheduler. */
const busyUntil = new Map<string, number>();

async function replyTo(c: Candidate, rule: AutoReplyRule, now: Date): Promise<AutoReplyOutcome> {
  const checkedAt = asDate(c.auto_reply_checked_at);
  const { timing, triggerAt } = autoReplyTiming(
    {
      storeMessages: (c.store_times ?? []).map((d) => new Date(d)),
      lastReplyAt: asDate(c.last_reply_at),
      lastAutoReplyAt: asDate(c.last_auto_reply_at),
      checkedAt,
    },
    rule,
    now,
  );
  if (timing !== 'due' || !triggerAt) return timing;
  // A Stop is answered by being honoured (marketing-webhook.ts opts the store out), never by a
  // reply; the opt-out normally keeps the store out of the candidates already.
  const intent = replyIntent(c.latest_text, c.latest_payload);
  // A "No, thanks" tap is honoured the same way (the webhook opts the store out).
  if (intent === 'stop' || intent === 'not_interested') return 'stop';
  // A tap of Yes on our own button (a typed "yes" has no payload and goes to the model as before).
  const yesTap = intent === 'interested' && c.latest_payload !== null;
  if (!yesTap && (busyUntil.get(c.id) ?? 0) > now.getTime()) return 'cooldown';

  const latestAt = new Date(c.latest_at);
  if (!(await one<{ id: string }>(JUDGE_SQL, [c.id, latestAt]))) return 'taken';

  // The tap is answered with fixed words and no model: nothing to judge, and the webhook has already
  // ticked Interested and rung the owners' bell (marketing-webhook.ts markStoreInterested).
  const decision = yesTap
    ? ({ action: 'reply', kind: 'interested', text: YES_TAP_THANKS } as const)
    : await decide(c, checkedAt, latestAt);
  if (decision === 'busy') {
    await exec(RELEASE_SQL, [c.id, latestAt, checkedAt]);
    busyUntil.set(c.id, now.getTime() + AUTO_REPLY_BUSY_COOLDOWN_SECONDS * 1_000);
    return 'ai_busy';
  }
  busyUntil.delete(c.id);
  if (decision === 'no_text') return 'no_text';
  if (!decision) {
    await recordJudgement(c.latest_id, null, 'failed');
    return 'ai_failed';
  }
  // Whatever it then does with the reply: "send details" is interest even if the answer is refused.
  if (decision.kind === 'interested' && !yesTap) await markInterested(c);
  if (decision.action === 'skip') {
    logger.info({ conversationId: c.id, kind: decision.kind }, 'WACRM AI auto-reply: stayed quiet');
    await recordJudgement(c.latest_id, decision.kind, 'quiet');
    return 'skipped';
  }
  if (decision.action === 'rejected') {
    logger.warn({ conversationId: c.id, kind: decision.kind, reason: decision.reason }, 'WACRM AI auto-reply: reply refused');
    await recordJudgement(c.latest_id, decision.kind, 'held');
    return 'rejected';
  }

  let to: string;
  try {
    to = await recipientFor(c.business_id);
  } catch {
    await recordJudgement(c.latest_id, decision.kind, 'held');
    return 'recipient';
  }

  const dueAt = new Date(triggerAt.getTime() + rule.delayMinutes * 60_000);
  const claimed = await one<{ id: string }>(CLAIM_SQL, [
    c.id,
    triggerAt,
    dueAt,
    rule.gapMinutes,
    AUTO_REPLY_PROMPT_SECONDS,
    AUTO_REPLY_PERSON_PAUSE_HOURS,
  ]);
  if (!claimed) {
    // A person replied while the model was thinking (or the chat was closed): theirs stands.
    await recordJudgement(c.latest_id, decision.kind, 'held');
    return 'taken';
  }

  const result = await sendWhatsAppMessage(to, { type: 'text', text: decision.text });
  if (!result.id) {
    logger.warn({ conversationId: c.id, metaCode: result.errorCode }, 'WACRM: auto-reply refused');
    await recordJudgement(c.latest_id, decision.kind, 'held');
    return 'failed';
  }
  const wamid = result.id;

  try {
    await exec(
      `insert into wacrm_message (conversation_id, sender_type, content_type, content_text, wamid, status, ai_generated)
       values ($1, 'bot', 'text', $2, $3, 'sent', $4)`,
      [c.id, decision.text, wamid, !yesTap],
    );
  } catch (err) {
    // Meta has it; only our copy is missing, and the claim still stops a second one.
    logger.error({ err, wamid }, 'WACRM: auto-reply sent but not saved');
    await recordJudgement(c.latest_id, decision.kind, 'replied');
    return 'sent';
  }
  await recordJudgement(c.latest_id, decision.kind, 'replied');
  await applyPendingStatuses(wamid).catch((err) => logger.warn({ err, wamid }, 'WACRM: pending statuses not applied'));
  return 'sent';
}

let sweeping = false;
/** A pass was asked for while one was running: the running one goes round once more. */
let again = false;

/**
 * One pass: every chat whose auto-reply is due is judged, and answered when the model says so. Run by
 * the scheduler and, through autoReplySoon, by the webhook. A pass asked for while one is running (a
 * slow model or Meta) does not start a second one: the running pass goes round once more, so a message
 * that arrived meanwhile is not left for the next tick.
 */
export async function autoReplySweep(now?: Date): Promise<AutoReplyOutcome[]> {
  if (sweeping) {
    again = true;
    return [];
  }
  sweeping = true;
  try {
    const outcomes: AutoReplyOutcome[] = [];
    let busy = false;
    do {
      again = false;
      const pass = await onePass(now ?? new Date());
      outcomes.push(...pass);
      // A busy model is not asked again at once: the next pass or tick will.
      busy = pass.includes('ai_busy');
    } while (again && !busy && !now);
    return outcomes;
  } finally {
    sweeping = false;
  }
}

/**
 * Right after the webhook stores a store's message: a pass once the message has settled, without
 * waiting for the next tick. A second store message within the settle starts its own timer; the pass
 * for the first then finds the burst unsettled and the second pass judges it all.
 */
export function autoReplySoon(): void {
  const timer = setTimeout(() => {
    autoReplySweep().catch((err) => logger.error({ err }, 'WACRM: immediate auto-reply pass failed'));
  }, AUTO_REPLY_SETTLE_SECONDS * 1_000 + 500);
  timer.unref?.();
}

async function onePass(now: Date): Promise<AutoReplyOutcome[]> {
  // No model, no auto-reply: the fixed text it replaced is never sent instead (client 2026-12-15).
  if (!marketingSendingReady() || !wacrmAi.configured) return [];
  const settings = await one<{
    auto_reply_enabled: boolean;
    auto_reply_delay_minutes: number;
    reply_target_minutes: number;
  }>('select auto_reply_enabled, auto_reply_delay_minutes, reply_target_minutes from wacrm_settings where id');
  if (!settings?.auto_reply_enabled) return [];
  const rule: AutoReplyRule = { delayMinutes: settings.auto_reply_delay_minutes, gapMinutes: settings.reply_target_minutes };

  const candidates = await many<Candidate>(CANDIDATES_SQL, [
    rule.delayMinutes + AUTO_REPLY_MAX_LATE_MINUTES,
    rule.gapMinutes,
    AUTO_REPLY_PERSON_PAUSE_HOURS,
  ]);
  const outcomes: AutoReplyOutcome[] = [];
  for (const c of candidates) {
    const outcome = await replyTo(c, rule, now).catch((err): AutoReplyOutcome => {
      logger.warn({ err, conversationId: c.id }, 'WACRM: auto-reply failed');
      return 'failed';
    });
    // Only what happened to a store: "not this one" is most chats on most passes. `skipped` and
    // `rejected` log their own line with the kind.
    if (outcome === 'sent' || outcome === 'failed' || outcome === 'ai_failed' || outcome === 'ai_busy') {
      logger.info({ conversationId: c.id, outcome }, 'WACRM auto-reply');
    }
    outcomes.push(outcome);
    // The rest wait for the next pass: asking a rate-limited model again at once only fails again.
    if (outcome === 'ai_busy') break;
  }
  return outcomes;
}

/**
 * Settings → Inbox → "Try a message": what the AI would do with one store message, with nothing sent
 * and nothing stored. 'busy' when the model is rate-limited or down; null when it answered nonsense.
 * No store, so the kind of business is unknown and the reply is the neutral one ("your business");
 * a real chat gets the store's name and category (owner, 2026-12-15: no picker here).
 */
export async function tryAutoReply(text: string): Promise<AutoReplyDecision | 'busy' | null> {
  const thread: ThreadMessage[] = [{ from: 'store', contentType: 'text', text, isNew: true }];
  const answer = await wacrmAi.complete(buildAutoReplyPrompt({ storeName: '', category: null, thread }));
  if (!answer.ok) return answer.busy ? 'busy' : null;
  return parseAutoReplyDecision(answer.text);
}
