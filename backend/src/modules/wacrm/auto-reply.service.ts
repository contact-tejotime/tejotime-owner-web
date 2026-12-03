import { logger } from '../../config/logger';
import { exec, one } from '../../db/pool';
import { marketingSendingReady, sendWhatsAppMessage } from '../../integrations/whatsapp';
import type { InboundMessage } from '../../lib/wacrm-inbound';
import { replyIntent, replyParts } from '../whatsapp-marketing/marketing-webhook';
import { recipientFor } from './inbox.service';
import { applyPendingStatuses } from './wacrm-webhook';

/**
 * WACRM's auto-reply (docs/wacrm.md §6a, client 2026-12-03). When a store writes to the WACRM
 * sender, the fixed text the platform owner wrote in Settings → Inbox goes back to it, so a store
 * that writes in is never left with silence. Text only: no template is needed, because the store's
 * own message has just opened WhatsApp's 24-hour window, and Meta does not charge for such replies.
 *
 * It is sent only when ALL of these hold:
 *   - it is switched on, with a text (the settings row);
 *   - the store's message is not a Stop, and the store has not opted out or been marked invalid;
 *   - the message reached us within MAX_AGE_MINUTES of being sent: a delivery Meta re-sends after an
 *     outage of ours gets no "we'll reply shortly" hours later (and past 24 hours Meta refuses it);
 *   - no auto-reply went to this store in the last COOLDOWN_HOURS, so two bots can never answer
 *     each other for ever;
 *   - nobody replied to the store by hand in the last COOLDOWN_HOURS: a person is talking to it.
 * The last two are one conditional UPDATE (the claim), so two messages arriving together, or one
 * Meta delivers twice, send one reply. A claim is never given back: a send Meta refused is not tried
 * again until the cooldown ends, so a reply can never go out twice.
 *
 * The reply is stored as a `bot` message. It does not touch the conversation's preview, unread count
 * or `last_reply_at`: the store's message stays on top, and the store stays in the dashboard's reply
 * queue and in the response-time figures until a PERSON answers.
 */

export const AUTO_REPLY_COOLDOWN_HOURS = 24;
export const AUTO_REPLY_MAX_AGE_MINUTES = 60;

export type AutoReplyOutcome =
  | 'sent'
  | 'off'
  | 'not_ready'
  | 'stop'
  | 'stale'
  | 'opted_out'
  | 'recipient'
  | 'recent'
  | 'failed';

export interface AutoReplyInput {
  conversationId: string;
  businessId: string;
  /** Meta's timestamp for the store's message. */
  receivedAt: Date;
  message: InboundMessage;
}

export async function autoReply(input: AutoReplyInput): Promise<AutoReplyOutcome> {
  if (!marketingSendingReady()) return 'not_ready';
  // A Stop is answered by being honoured (marketing-webhook.ts), never by a greeting.
  const { text: said, payload } = replyParts(input.message);
  if (replyIntent(said, payload) === 'stop') return 'stop';
  if (Date.now() - input.receivedAt.getTime() > AUTO_REPLY_MAX_AGE_MINUTES * 60_000) return 'stale';

  const settings = await one<{ auto_reply_enabled: boolean; auto_reply_text: string }>(
    'select auto_reply_enabled, auto_reply_text from wacrm_settings where id',
  );
  const text = settings?.auto_reply_enabled ? settings.auto_reply_text.trim() : '';
  if (!text) return 'off';

  // Read after marketing-webhook.ts has run for this same message, so a Stop in a language the word
  // check above doesn't know (a tapped Stop button) has already set the flag.
  const store = await one<{ whatsapp_opted_out: boolean; whatsapp_invalid: boolean }>(
    'select whatsapp_opted_out, whatsapp_invalid from business where id = $1',
    [input.businessId],
  );
  if (!store || store.whatsapp_opted_out || store.whatsapp_invalid) return 'opted_out';

  let to: string;
  try {
    to = await recipientFor(input.businessId);
  } catch {
    return 'recipient';
  }

  const claimed = await one<{ id: string }>(
    `update wacrm_conversation
        set last_auto_reply_at = now(), updated_at = now()
      where id = $1
        and (last_auto_reply_at is null or last_auto_reply_at <= now() - make_interval(hours => $2))
        and (last_reply_at is null or last_reply_at <= now() - make_interval(hours => $2))
      returning id`,
    [input.conversationId, AUTO_REPLY_COOLDOWN_HOURS],
  );
  if (!claimed) return 'recent';

  const result = await sendWhatsAppMessage(to, { type: 'text', text });
  if (!result.id) {
    logger.warn({ conversationId: input.conversationId, metaCode: result.errorCode }, 'WACRM: auto-reply refused');
    return 'failed';
  }
  const wamid = result.id;

  try {
    await exec(
      `insert into wacrm_message (conversation_id, sender_type, content_type, content_text, wamid, status)
       values ($1, 'bot', 'text', $2, $3, 'sent')`,
      [input.conversationId, text, wamid],
    );
  } catch (err) {
    // Meta has it; only our copy is missing, and the claim still stops a second one.
    logger.error({ err, wamid }, 'WACRM: auto-reply sent but not saved');
    return 'sent';
  }
  await applyPendingStatuses(wamid).catch((err) => logger.warn({ err, wamid }, 'WACRM: pending statuses not applied'));
  return 'sent';
}

/**
 * Called by the webhook once the store's message is committed. Not awaited: Meta wants its 200
 * quickly and the send is a round trip to Meta. The claim, not the webhook's retry, is what keeps it
 * to one reply.
 */
export function queueAutoReply(input: AutoReplyInput): void {
  void autoReply(input)
    .then((outcome) => {
      logger.info({ conversationId: input.conversationId, wamid: input.message.id, outcome }, 'WACRM auto-reply');
    })
    .catch((err) => logger.warn({ err, conversationId: input.conversationId }, 'WACRM: auto-reply failed'));
}
