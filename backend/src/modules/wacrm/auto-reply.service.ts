import { logger } from '../../config/logger';
import { exec, many, one } from '../../db/pool';
import { marketingSendingReady, sendWhatsAppMessage } from '../../integrations/whatsapp';
import { replyIntent } from '../whatsapp-marketing/marketing-webhook';
import { recipientFor } from './inbox.service';
import { applyPendingStatuses } from './wacrm-webhook';

/**
 * WACRM's auto-reply (docs/wacrm.md §6a). When a store writes to the WACRM sender and nobody here has
 * messaged it in the N minutes before (a person's reply, or the auto-reply itself), the fixed text the
 * platform owner wrote in Settings → Inbox goes to it RIGHT AWAY, so a store is never left with
 * silence. N is `wacrm_settings.reply_target_minutes`, the same minutes after which the dashboard calls
 * a chat late. The client's example (2026-12-04), with N = 5:
 *
 *   4:34–4:40  the store says hi, a person answers, they chat   → none (a person wrote < 5 min before)
 *   4:45       the store writes again                           → the auto-reply, at once
 *   4:46       the store writes again                           → none (the auto-reply was 1 min before)
 *   4:50       the store writes again                           → the auto-reply, at once
 *
 * History: on 2026-12-03 it first went straight away, then the same day it waited N minutes for a
 * person; both versions went at most once a day per store. On 2026-12-04 the client wanted it at once,
 * with N minutes between, and no daily limit. So a store message that comes within N minutes of ours
 * never gets one, even if nobody answers it afterwards, and a store that nobody answers and keeps
 * writing gets one every N minutes. Two bots still can't answer each other for ever: the other bot's
 * instant answer to ours always lands within N (≥ 1) minutes of it.
 *
 * Text only: no template is needed, because the store's own message opened WhatsApp's 24-hour window,
 * and Meta does not charge for replies inside it.
 *
 * Nothing is sent from the webhook. A sweep (scheduler.ts, every AUTO_REPLY_SWEEP_SECONDS) finds the
 * chats that are due, so a restart loses nothing. It sends only when ALL of these hold:
 *   - it is switched on, with a text;
 *   - the chat is not closed;
 *   - the store's newest message, by when our webhook stored it (`last_inbound_at`, our clock), came
 *     after our last message and at least N minutes after it. "Our last message" is a person's reply
 *     (`last_reply_at`) or the store message the last auto-reply answered (`last_auto_reply_at`);
 *   - that message is at most AUTO_REPLY_MAX_LATE_MINUTES old by Meta's clock. A message Meta
 *     delivered late, or one that came while the API was down for long, gets no "we'll reply shortly"
 *     long afterwards;
 *   - the newest message is not a Stop, and the store has not opted out or been marked invalid.
 * The claim (one conditional UPDATE) checks all of it again, so a person's reply that lands between
 * the sweep's read and its send stops it, and two sweeps can never both send. It stamps
 * `last_auto_reply_at` with the `last_inbound_at` of the message it answers, NOT with now(). The gap
 * is measured from store message to store message, so the sweep's few seconds can't turn 4:45:00 →
 * 4:50:00 into 4:45:05 → 4:50:00 and refuse the 4:50 message. A claim is never given back: a send
 * Meta refused is not tried again for that message, so a reply can never go out twice.
 *
 * The reply is stored as a `bot` message. It does not touch the conversation's preview, unread count
 * or `last_reply_at`: the store's message stays on top, and the store stays in the dashboard's reply
 * queue and in the response-time figures until a PERSON answers.
 */

/** Well inside WhatsApp's own 24-hour window, past which Meta refuses free-form text anyway. */
export const AUTO_REPLY_MAX_LATE_MINUTES = 60;
/** Often, so "right away" means a few seconds; with it switched off a pass is one settings read. */
export const AUTO_REPLY_SWEEP_SECONDS = 5;

export type AutoReplyTiming = 'due' | 'recent' | 'answered' | 'late';

export interface AutoReplyChat {
  /** When our webhook stored the store's newest message (`last_inbound_at`, our clock). */
  receivedAt: Date;
  /** The store's newest message by Meta's clock (its `created_at`). */
  latestAt: Date;
  /** A person's last reply (`last_reply_at`, our clock). */
  lastReplyAt: Date | null;
  /** The store message the last auto-reply answered (`last_auto_reply_at`, our clock). */
  lastAutoReplyAt: Date | null;
}

/**
 * Whether a chat's auto-reply is due. Pure, so the rule is tested on its own
 * (tests/unit/wacrm-auto-reply.test.ts). `answered`: we wrote at or after the store's newest message
 * (crossed messages, or already auto-replied). `recent`: we wrote less than the gap before it.
 */
export function autoReplyTiming(chat: AutoReplyChat, gapMinutes: number, now: Date): AutoReplyTiming {
  const received = chat.receivedAt.getTime();
  const ours = Math.max(chat.lastReplyAt?.getTime() ?? -Infinity, chat.lastAutoReplyAt?.getTime() ?? -Infinity);
  if (ours >= received) return 'answered';
  if (received - ours < gapMinutes * 60_000) return 'recent';
  if (now.getTime() - chat.latestAt.getTime() > AUTO_REPLY_MAX_LATE_MINUTES * 60_000) return 'late';
  return 'due';
}

export type AutoReplyOutcome = 'sent' | 'failed' | AutoReplyTiming | 'stop' | 'recipient' | 'taken';

interface Candidate {
  id: string;
  business_id: string;
  last_inbound_at: Date;
  last_reply_at: Date | null;
  last_auto_reply_at: Date | null;
  latest_at: Date;
  latest_text: string | null;
  latest_payload: string | null;
}

/*
 * The chats that may be due. The gap is checked here too, not only in autoReplyTiming, so chats that
 * are merely "recent" can never fill the LIMIT and starve a due one. `last_inbound_at` is when OUR
 * webhook stored the newest message, never earlier than Meta's time, so the age filter leaves out
 * nothing that could be due, and idx_wacrm_conversation_waiting answers it. Postgres's greatest()
 * skips nulls: it is the later of our two stamps, or null for neither.
 */
const CANDIDATES_SQL = `
  select c.id, c.business_id, c.last_inbound_at, c.last_reply_at, c.last_auto_reply_at,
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
   where c.status <> 'closed'
     and c.last_inbound_at > now() - make_interval(mins => $1)
     and coalesce(greatest(c.last_reply_at, c.last_auto_reply_at), '-infinity'::timestamptz)
           <= c.last_inbound_at - make_interval(mins => $2)
     and not b.whatsapp_opted_out and not b.whatsapp_invalid
   order by c.last_inbound_at
   limit 100`;

/*
 * The claim: everything above again, atomically. A person's reply since the read (last_reply_at at or
 * after last_inbound_at), another pass that already claimed this message, or a newer store message
 * that is within the gap of ours, all make it match nothing.
 */
const CLAIM_SQL = `
  update wacrm_conversation
     set last_auto_reply_at = last_inbound_at, updated_at = now()
   where id = $1
     and status <> 'closed'
     and last_inbound_at is not null
     and coalesce(greatest(last_reply_at, last_auto_reply_at), '-infinity'::timestamptz)
           <= last_inbound_at - make_interval(mins => $2)
   returning id`;

const asDate = (v: Date | string | null): Date | null => (v ? new Date(v) : null);

async function replyTo(c: Candidate, text: string, gapMinutes: number, now: Date): Promise<AutoReplyOutcome> {
  const timing = autoReplyTiming(
    {
      receivedAt: new Date(c.last_inbound_at),
      latestAt: new Date(c.latest_at),
      lastReplyAt: asDate(c.last_reply_at),
      lastAutoReplyAt: asDate(c.last_auto_reply_at),
    },
    gapMinutes,
    now,
  );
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

  const claimed = await one<{ id: string }>(CLAIM_SQL, [c.id, gapMinutes]);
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

/**
 * One pass: every chat whose store just wrote, and that we had not messaged within the gap, gets the
 * auto-reply. Run by the scheduler; a pass still running when the next is due (a slow Meta) makes the
 * next one a no-op rather than a second sender.
 */
export async function autoReplySweep(now: Date = new Date()): Promise<AutoReplyOutcome[]> {
  if (sweeping) return [];
  sweeping = true;
  try {
    if (!marketingSendingReady()) return [];
    const settings = await one<{ auto_reply_enabled: boolean; auto_reply_text: string; reply_target_minutes: number }>(
      'select auto_reply_enabled, auto_reply_text, reply_target_minutes from wacrm_settings where id',
    );
    const text = settings?.auto_reply_enabled ? settings.auto_reply_text.trim() : '';
    if (!settings || !text) return [];
    const gap = settings.reply_target_minutes;

    const candidates = await many<Candidate>(CANDIDATES_SQL, [AUTO_REPLY_MAX_LATE_MINUTES, gap]);
    const outcomes: AutoReplyOutcome[] = [];
    for (const c of candidates) {
      const outcome = await replyTo(c, text, gap, now).catch((err): AutoReplyOutcome => {
        logger.warn({ err, conversationId: c.id }, 'WACRM: auto-reply failed');
        return 'failed';
      });
      // Only what happened to a store: "not this one" is most chats on most passes.
      if (outcome === 'sent' || outcome === 'failed') logger.info({ conversationId: c.id, outcome }, 'WACRM auto-reply');
      outcomes.push(outcome);
    }
    return outcomes;
  } finally {
    sweeping = false;
  }
}
