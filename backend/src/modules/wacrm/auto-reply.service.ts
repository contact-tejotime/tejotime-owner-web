import { logger } from '../../config/logger';
import { exec, many, one } from '../../db/pool';
import { marketingSendingReady, sendWhatsAppMessage } from '../../integrations/whatsapp';
import { replyIntent } from '../whatsapp-marketing/marketing-webhook';
import { recipientFor } from './inbox.service';
import { applyPendingStatuses } from './wacrm-webhook';

/**
 * WACRM's auto-reply (docs/wacrm.md §6a). When a store writes to the WACRM sender, the fixed text the
 * platform owner wrote in Settings → Inbox goes to it, so a store is never left with silence. Two
 * settings shape it:
 *   - the WAIT, `wacrm_settings.auto_reply_delay_minutes` (0051, default 0): how long to wait for a
 *     person to answer before it goes. 0 = right after the store's message;
 *   - the GAP, `wacrm_settings.reply_target_minutes` (default 5, also the dashboard's "late" line):
 *     no auto-reply for a store message that came within the gap of OUR last message, a person's
 *     reply or the auto-reply itself. This replaced the old "once a day per store".
 * The client's example (2026-12-04), with no wait and a 5-minute gap:
 *
 *   4:34–4:40  the store says hi, a person answers, they chat   → none (a person wrote < 5 min before)
 *   4:45       the store writes again                           → the auto-reply, at once
 *   4:46       the store writes again                           → none (the auto-reply was 1 min before)
 *   4:50       the store writes again                           → the auto-reply, at once
 *
 * History: 2026-12-03 it went straight away, then the same day it waited the dashboard's minutes for a
 * person; both at most once a day per store. 2026-12-04 it got its own wait again, at 0 (0051), and
 * the once-a-day limit became the gap. So a store message within the gap of ours never gets one, and a
 * store nobody answers that keeps writing gets one every gap. Two bots still can't answer each other
 * for ever: the other bot's instant answer to ours always lands within the gap (≥ 1 minute) of it.
 *
 * Text only: no template is needed, because the store's own message opened WhatsApp's 24-hour window,
 * and Meta does not charge for replies inside it.
 *
 * The webhook never sends it itself: it only asks for a pass straight after it stores a store's message
 * (`autoReplySoon`), so with no wait it answers in a second or two. A sweep (scheduler.ts, every
 * AUTO_REPLY_SWEEP_SECONDS) runs the same pass on a timer, so a wait still ends, and a message that
 * arrived during a restart is still answered. Either way the rule is `autoReplyTiming`, and it sends
 * only when ALL of these hold:
 *   - it is switched on, with a text, and the chat is not closed (closing it during the wait is a
 *     person deciding it needs no reply);
 *   - a store message came at least the gap after our last message: the TRIGGER, the first such one;
 *   - the wait has passed since the trigger, and no person has answered since (that would be a newer
 *     "our last message", after the trigger);
 *   - the store's messages are recent: only those from the last wait + AUTO_REPLY_MAX_LATE_MINUTES (by
 *     Meta's clock) count, and the newest is inside WhatsApp's 24 hours. A message Meta delivered hours
 *     late, or one that came while the API was down for long, gets no "we'll reply shortly" long after;
 *   - the newest message is not a Stop, and the store has not opted out or been marked invalid.
 * The claim (one conditional UPDATE) re-checks the gap against the trigger, so a person's reply that
 * lands between the read and the send stops it, and two passes can never both send. It stamps
 * `last_auto_reply_at` with the moment the reply was DUE (trigger + wait), not the moment it went:
 * the gap runs from store message to store message, so a pass a few seconds late can't turn 4:45 →
 * 4:50 into 4:45:05 → 4:50 and refuse the 4:50 message. When it goes much later than due (switched on
 * for a message from half an hour ago, or after an outage), the stamp is the send time less
 * AUTO_REPLY_PROMPT_SECONDS instead, so the gap still runs from about when the store heard from us. A
 * claim is never given back: a send Meta refused is not tried again for that message, so a reply can
 * never go out twice.
 *
 * The reply is stored as a `bot` message. It does not touch the conversation's preview, unread count
 * or `last_reply_at`: the store's message stays on top, and the store stays in the dashboard's reply
 * queue and in the response-time figures until a PERSON answers.
 */

export const AUTO_REPLY_MAX_LATE_MINUTES = 60;
export const AUTO_REPLY_SWEEP_SECONDS = 15;
/** How late after "due" a send may be and still stamp the due time (see the claim). */
export const AUTO_REPLY_PROMPT_SECONDS = 60;
/** WhatsApp's customer-service window: past it Meta refuses free-form text. */
const WHATSAPP_WINDOW_MS = 24 * 3_600_000;

export interface AutoReplyRule {
  /** The wait for a person, `auto_reply_delay_minutes`; 0 = at once. */
  delayMinutes: number;
  /** The gap after our last message, `reply_target_minutes`. */
  gapMinutes: number;
}

export interface AutoReplyChat {
  /** Meta's time of the store's messages, oldest first. Older ones may be included; they are ignored. */
  storeMessages: Date[];
  /** A person's last reply (`last_reply_at`). */
  lastReplyAt: Date | null;
  /** When the last auto-reply was due (`last_auto_reply_at`, the claim's stamp). */
  lastAutoReplyAt: Date | null;
}

/**
 * - `due`: send it now; `triggerAt` is the store message it answers.
 * - `wait`: the trigger's wait for a person is not over.
 * - `recent`: no store message came at least the gap after ours (the client's 4:46).
 * - `answered`: we wrote after the store's newest message (crossed messages, or already answered).
 * - `late`: nothing recent enough to answer.
 */
export type AutoReplyTiming = 'due' | 'wait' | 'recent' | 'answered' | 'late';

/**
 * The whole rule, pure, so it is tested on its own (tests/unit/wacrm-auto-reply.test.ts). The sweep's
 * SQL only narrows the chats and hands over each one's store messages.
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

  const ours = Math.max(chat.lastReplyAt?.getTime() ?? -Infinity, chat.lastAutoReplyAt?.getTime() ?? -Infinity);
  if (ours >= newest) return { timing: 'answered', triggerAt: null };
  const trigger = recent.find((m) => m >= ours + rule.gapMinutes * 60_000);
  if (trigger === undefined) return { timing: 'recent', triggerAt: null };
  if (t < trigger + rule.delayMinutes * 60_000) return { timing: 'wait', triggerAt: new Date(trigger) };
  return { timing: 'due', triggerAt: new Date(trigger) };
}

export type AutoReplyOutcome = 'sent' | 'failed' | AutoReplyTiming | 'stop' | 'recipient' | 'taken';

interface Candidate {
  id: string;
  business_id: string;
  last_reply_at: Date | null;
  last_auto_reply_at: Date | null;
  /** The store's messages from the last wait + an hour, oldest first; null when none. */
  store_times: Date[] | null;
  latest_text: string | null;
  latest_payload: string | null;
}

/*
 * The chats that may be due. Looser than the rule (autoReplyTiming has the last word), but it does
 * apply the gap to the newest message, so chats that are merely "recent" can never fill the LIMIT and
 * starve a due one: a trigger needs a store message at least the gap after ours, and `last_inbound_at`
 * (when OUR webhook stored the newest message) is never earlier than Meta's time. The age filter uses
 * idx_wacrm_conversation_waiting. Postgres's greatest() skips nulls: it is the later of our two stamps,
 * or null for neither.
 */
const CANDIDATES_SQL = `
  select c.id, c.business_id, c.last_reply_at, c.last_auto_reply_at, s.store_times,
         l.content_text as latest_text, l.interactive_reply_id as latest_payload
    from wacrm_conversation c
    join business b on b.id = c.business_id
    cross join lateral (
      select m.content_text, m.interactive_reply_id
        from wacrm_message m
       where m.conversation_id = c.id and m.sender_type = 'customer'
       order by m.created_at desc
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
     and coalesce(greatest(c.last_reply_at, c.last_auto_reply_at), '-infinity'::timestamptz)
           <= c.last_inbound_at - make_interval(mins => $2)
     and not b.whatsapp_opted_out and not b.whatsapp_invalid
   order by c.last_inbound_at
   limit 100`;

/*
 * The claim: the gap again, against the trigger ($2), atomically. A person's reply since the read, or
 * another pass that already claimed this trigger, makes "our last message" later than trigger − gap,
 * and the UPDATE matches nothing. The stamp is when the reply was due ($3), or, when it goes much
 * later than that, about now.
 */
const CLAIM_SQL = `
  update wacrm_conversation
     set last_auto_reply_at = greatest($3::timestamptz, now() - make_interval(secs => $5)), updated_at = now()
   where id = $1
     and status <> 'closed'
     and last_inbound_at is not null
     and coalesce(greatest(last_reply_at, last_auto_reply_at), '-infinity'::timestamptz)
           <= $2::timestamptz - make_interval(mins => $4)
   returning id`;

const asDate = (v: Date | string | null): Date | null => (v ? new Date(v) : null);

async function replyTo(c: Candidate, text: string, rule: AutoReplyRule, now: Date): Promise<AutoReplyOutcome> {
  const { timing, triggerAt } = autoReplyTiming(
    {
      storeMessages: (c.store_times ?? []).map((d) => new Date(d)),
      lastReplyAt: asDate(c.last_reply_at),
      lastAutoReplyAt: asDate(c.last_auto_reply_at),
    },
    rule,
    now,
  );
  if (timing !== 'due' || !triggerAt) return timing;
  // A Stop is answered by being honoured (marketing-webhook.ts opts the store out), never by a
  // greeting; the opt-out normally keeps the store out of the candidates already.
  if (replyIntent(c.latest_text, c.latest_payload) === 'stop') return 'stop';

  let to: string;
  try {
    to = await recipientFor(c.business_id);
  } catch {
    return 'recipient';
  }

  const dueAt = new Date(triggerAt.getTime() + rule.delayMinutes * 60_000);
  const claimed = await one<{ id: string }>(CLAIM_SQL, [c.id, triggerAt, dueAt, rule.gapMinutes, AUTO_REPLY_PROMPT_SECONDS]);
  if (!claimed) return 'taken';

  const result = await sendWhatsAppMessage(to, { type: 'text', text });
  if (!result.id) {
    logger.warn({ conversationId: c.id, metaCode: result.errorCode }, 'WACRM: auto-reply refused');
    return 'failed';
  }
  const wamid = result.id;

  try {
    await exec(
      `insert into wacrm_message (conversation_id, sender_type, content_type, content_text, wamid, status)
       values ($1, 'bot', 'text', $2, $3, 'sent')`,
      [c.id, text, wamid],
    );
  } catch (err) {
    // Meta has it; only our copy is missing, and the claim still stops a second one.
    logger.error({ err, wamid }, 'WACRM: auto-reply sent but not saved');
    return 'sent';
  }
  await applyPendingStatuses(wamid).catch((err) => logger.warn({ err, wamid }, 'WACRM: pending statuses not applied'));
  return 'sent';
}

let sweeping = false;
/** A pass was asked for while one was running: the running one goes round once more. */
let again = false;

/**
 * One pass: every chat whose auto-reply is due gets it. Run by the scheduler and, through
 * autoReplySoon, by the webhook. A pass asked for while one is running (a slow Meta) does not start a
 * second sender: the running pass goes round once more, so a message that arrived meanwhile is not
 * left for the next tick.
 */
export async function autoReplySweep(now?: Date): Promise<AutoReplyOutcome[]> {
  if (sweeping) {
    again = true;
    return [];
  }
  sweeping = true;
  try {
    const outcomes: AutoReplyOutcome[] = [];
    do {
      again = false;
      outcomes.push(...(await onePass(now ?? new Date())));
    } while (again && !now);
    return outcomes;
  } finally {
    sweeping = false;
  }
}

/** Right after the webhook stores a store's message: a pass now, without waiting for the next tick. */
export function autoReplySoon(): void {
  autoReplySweep().catch((err) => logger.error({ err }, 'WACRM: immediate auto-reply pass failed'));
}

async function onePass(now: Date): Promise<AutoReplyOutcome[]> {
  if (!marketingSendingReady()) return [];
  const settings = await one<{
    auto_reply_enabled: boolean;
    auto_reply_text: string;
    auto_reply_delay_minutes: number;
    reply_target_minutes: number;
  }>('select auto_reply_enabled, auto_reply_text, auto_reply_delay_minutes, reply_target_minutes from wacrm_settings where id');
  const text = settings?.auto_reply_enabled ? settings.auto_reply_text.trim() : '';
  if (!settings || !text) return [];
  const rule: AutoReplyRule = { delayMinutes: settings.auto_reply_delay_minutes, gapMinutes: settings.reply_target_minutes };

  const candidates = await many<Candidate>(CANDIDATES_SQL, [rule.delayMinutes + AUTO_REPLY_MAX_LATE_MINUTES, rule.gapMinutes]);
  const outcomes: AutoReplyOutcome[] = [];
  for (const c of candidates) {
    const outcome = await replyTo(c, text, rule, now).catch((err): AutoReplyOutcome => {
      logger.warn({ err, conversationId: c.id }, 'WACRM: auto-reply failed');
      return 'failed';
    });
    // Only what happened to a store: "not this one" is most chats on most passes.
    if (outcome === 'sent' || outcome === 'failed') logger.info({ conversationId: c.id, outcome }, 'WACRM auto-reply');
    outcomes.push(outcome);
  }
  return outcomes;
}
