import { logger } from '../../config/logger';
import { exec, many, one } from '../../db/pool';
import { marketingSendingReady, sendWhatsAppMessage } from '../../integrations/whatsapp';
import { replyIntent } from '../whatsapp-marketing/marketing-webhook';
import { recipientFor } from './inbox.service';
import { applyPendingStatuses } from './wacrm-webhook';

/**
 * WACRM's auto-reply (docs/wacrm.md §6a). When a store writes to the WACRM sender and NOBODY on the
 * team has answered it within the wait, the fixed text the platform owner wrote in Settings → Inbox
 * goes to it, so a store is never left with silence. The wait is `wacrm_settings.auto_reply_delay_minutes`
 * (0051), default 0: right after the store's message. History: it went straight away (2026-12-03,
 * first version), then waited for the dashboard's "late" minutes (`reply_target_minutes`, same day),
 * and from 2026-12-04 has its own delay again, at 0, because the client wants an immediate reply.
 *
 * Text only: no template is needed, because the store's own message opened WhatsApp's 24-hour window,
 * and Meta does not charge for replies inside it.
 *
 * The webhook never sends it itself: it only asks for a pass straight after it stores a store's message
 * (`autoReplySoon`), so a 0-minute delay answers in a second or two. A sweep (scheduler.ts, every
 * AUTO_REPLY_SWEEP_SECONDS) runs the same pass on a timer, so a longer wait still ends, and a message
 * that arrived during a restart is still answered. Either way it sends only when ALL of these hold:
 *   - it is switched on, with a text;
 *   - the chat is waiting: a store message after the last reply from a PERSON. A closed chat is not
 *     waiting: closing it without a reply is a person deciding it needs none;
 *   - the wait has passed since the store's first unanswered message, the one after the last reply
 *     (a person's or the auto-reply's). That is the dashboard's "waiting since";
 *   - the store's NEWEST message is at most the wait + AUTO_REPLY_MAX_LATE_MINUTES old by Meta's clock,
 *     and inside WhatsApp's 24 hours. A message Meta delivered hours late, or a chat that fell due while
 *     the API was down for long, gets no "we'll reply shortly" hours afterwards;
 *   - the newest message is not a Stop, and the store has not opted out or been marked invalid;
 *   - no auto-reply went to this store in the last AUTO_REPLY_COOLDOWN_HOURS, so two bots can never
 *     answer each other for ever.
 * The claim (one conditional UPDATE) checks "still waiting" and the cooldown again, so a person's reply
 * that lands between the sweep's read and its send stops it, and two sweeps can never both send. A
 * claim is never given back: a send Meta refused is not tried again until the cooldown ends, so a
 * reply can never go out twice.
 *
 * The reply is stored as a `bot` message. It does not touch the conversation's preview, unread count
 * or `last_reply_at`: the store's message stays on top, and the store stays in the dashboard's reply
 * queue and in the response-time figures until a PERSON answers.
 */

export const AUTO_REPLY_COOLDOWN_HOURS = 24;
export const AUTO_REPLY_MAX_LATE_MINUTES = 60;
export const AUTO_REPLY_SWEEP_SECONDS = 15;
/** WhatsApp's customer-service window: past it Meta refuses free-form text. */
const WHATSAPP_WINDOW_MS = 24 * 3_600_000;

export type AutoReplyTiming = 'due' | 'wait' | 'late';

/**
 * When a waiting chat's auto-reply is due. Pure, so the rule is tested on its own
 * (tests/unit/wacrm-auto-reply.test.ts).
 *
 * @param waitingSince the store's first message after the last reply (a person's or the auto-reply's)
 * @param latestAt     the store's newest message
 */
export function autoReplyTiming(waitingSince: Date, latestAt: Date, waitMinutes: number, now: Date): AutoReplyTiming {
  const t = now.getTime();
  if (t < waitingSince.getTime() + waitMinutes * 60_000) return 'wait';
  const age = t - latestAt.getTime();
  if (age > (waitMinutes + AUTO_REPLY_MAX_LATE_MINUTES) * 60_000 || age >= WHATSAPP_WINDOW_MS) return 'late';
  return 'due';
}

export type AutoReplyOutcome =
  | 'sent'
  | 'failed'
  | AutoReplyTiming
  | 'answered'
  | 'stop'
  | 'recipient'
  | 'taken';

interface Candidate {
  id: string;
  business_id: string;
  /** Null when every store message is older than the last reply: crossed messages count as answered. */
  waiting_since: Date | null;
  latest_at: Date;
  latest_text: string | null;
  latest_payload: string | null;
}

/*
 * The chats that may be due. Deliberately looser than the rule above (autoReplyTiming has the last
 * word): `last_inbound_at` is when OUR webhook stored the newest message, never earlier than Meta's
 * time, so nothing that could be due is left out, and idx_wacrm_conversation_waiting answers it.
 * Postgres's greatest() skips nulls, so it is the later of the two replies, or null for neither.
 */
const CANDIDATES_SQL = `
  select c.id, c.business_id, w.waiting_since,
         l.created_at as latest_at, l.content_text as latest_text, l.interactive_reply_id as latest_payload
    from wacrm_conversation c
    join business b on b.id = c.business_id
    cross join lateral (
      select m.created_at, m.content_text, m.interactive_reply_id
        from wacrm_message m
       where m.conversation_id = c.id and m.sender_type = 'customer'
       order by m.created_at desc
       limit 1
    ) l
    cross join lateral (
      select min(m.created_at) as waiting_since
        from wacrm_message m
       where m.conversation_id = c.id and m.sender_type = 'customer'
         and m.created_at > coalesce(greatest(c.last_reply_at, c.last_auto_reply_at), '-infinity'::timestamptz)
    ) w
   where c.status <> 'closed'
     and c.last_inbound_at > now() - make_interval(mins => $1)
     and (c.last_reply_at is null or c.last_reply_at < c.last_inbound_at)
     and (c.last_auto_reply_at is null or c.last_auto_reply_at <= now() - make_interval(hours => $2))
     and not b.whatsapp_opted_out and not b.whatsapp_invalid
   order by c.last_inbound_at
   limit 100`;

const CLAIM_SQL = `
  update wacrm_conversation
     set last_auto_reply_at = now(), updated_at = now()
   where id = $1
     and status <> 'closed'
     and last_inbound_at is not null
     and (last_reply_at is null or last_reply_at < last_inbound_at)
     and (last_auto_reply_at is null or last_auto_reply_at <= now() - make_interval(hours => $2))
   returning id`;

async function replyTo(c: Candidate, text: string, waitMinutes: number, now: Date): Promise<AutoReplyOutcome> {
  if (!c.waiting_since) return 'answered';
  const timing = autoReplyTiming(new Date(c.waiting_since), new Date(c.latest_at), waitMinutes, now);
  if (timing !== 'due') return timing;
  // A Stop is answered by being honoured (marketing-webhook.ts opts the store out), never by a
  // greeting; the opt-out normally keeps the store out of the candidates already.
  if (replyIntent(c.latest_text, c.latest_payload) === 'stop') return 'stop';

  let to: string;
  try {
    to = await recipientFor(c.business_id);
  } catch {
    return 'recipient';
  }

  const claimed = await one<{ id: string }>(CLAIM_SQL, [c.id, AUTO_REPLY_COOLDOWN_HOURS]);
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
 * One pass: every chat whose wait is over gets its auto-reply. Run by the scheduler and, through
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
  const settings = await one<{ auto_reply_enabled: boolean; auto_reply_text: string; auto_reply_delay_minutes: number }>(
    'select auto_reply_enabled, auto_reply_text, auto_reply_delay_minutes from wacrm_settings where id',
  );
  const text = settings?.auto_reply_enabled ? settings.auto_reply_text.trim() : '';
  if (!settings || !text) return [];
  const wait = settings.auto_reply_delay_minutes;

  const candidates = await many<Candidate>(CANDIDATES_SQL, [wait + AUTO_REPLY_MAX_LATE_MINUTES, AUTO_REPLY_COOLDOWN_HOURS]);
  const outcomes: AutoReplyOutcome[] = [];
  for (const c of candidates) {
    const outcome = await replyTo(c, text, wait, now).catch((err): AutoReplyOutcome => {
      logger.warn({ err, conversationId: c.id }, 'WACRM: auto-reply failed');
      return 'failed';
    });
    // Only what happened to a store: "not yet" is every waiting chat on every pass.
    if (outcome === 'sent' || outcome === 'failed') logger.info({ conversationId: c.id, outcome }, 'WACRM auto-reply');
    outcomes.push(outcome);
  }
  return outcomes;
}
