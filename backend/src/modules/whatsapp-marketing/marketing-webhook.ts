import { exec, one } from '../../db/pool';
import { MARKETING_STOPPED_CODES } from '../../lib/whatsapp-errors';

/**
 * The WhatsApp Messaging half of Meta's webhook (docs/whatsapp-marketing.md). Called by
 * modules/webhooks/whatsapp.service.ts, AFTER the signature check and next to the customer
 * handling, which it never replaces: there is one webhook for both.
 *
 *   statuses[]  move a `whatsapp_message` row forward by Meta's id (wamid):
 *               queued/sending → sent → delivered → read → replied. `failed` lands on anything not
 *               replied. Meta does not promise order, so each step only ever moves a row forward,
 *               and each timestamp is set once.
 *   messages[]  a store's reply. Stop opts the store out of all future marketing; Interested flags
 *               it; any other text is kept as the reply.
 */

export interface WaStatusLike {
  id?: string;
  status?: string;
  timestamp?: string;
  errors?: { code?: number; title?: string; message?: string; error_data?: { details?: string } }[];
}

export interface WaMessageLike {
  from?: string;
  timestamp?: string;
  type?: string;
  text?: { body?: string };
  button?: { text?: string; payload?: string };
  interactive?: { button_reply?: { id?: string; title?: string } };
  /** Set when the store replied to (or tapped a button on) a particular message of ours. */
  context?: { id?: string };
}

/** Meta's unix-seconds timestamp, or now. */
function at(ts: string | undefined): Date {
  const n = Number(ts);
  return Number.isFinite(n) && n > 0 ? new Date(n * 1000) : new Date();
}

/** Returns the rows the status moved (0 for a wamid that is not a marketing message). */
export async function applyMarketingStatus(s: WaStatusLike): Promise<number> {
  if (!s.id || !s.status) return 0;
  const when = at(s.timestamp);
  if (s.status === 'sent') {
    return exec(
      `update whatsapp_message
          set sent_at = coalesce(sent_at, $2),
              status = case when status in ('queued', 'sending') then 'sent' else status end
        where wamid = $1`,
      [s.id, when],
    );
  } else if (s.status === 'delivered') {
    return exec(
      `update whatsapp_message
          set delivered_at = coalesce(delivered_at, $2),
              status = case when status in ('queued', 'sending', 'sent') then 'delivered' else status end
        where wamid = $1 and status <> 'failed'`,
      [s.id, when],
    );
  } else if (s.status === 'read') {
    // A read message was delivered, even if Meta's "delivered" never arrived.
    return exec(
      `update whatsapp_message
          set read_at = coalesce(read_at, $2), delivered_at = coalesce(delivered_at, $2),
              status = case when status in ('queued', 'sending', 'sent', 'delivered') then 'read' else status end
        where wamid = $1 and status <> 'failed'`,
      [s.id, when],
    );
  } else if (s.status === 'failed') {
    const e = s.errors?.[0];
    const code = e?.code !== undefined ? String(e.code) : 'unknown';
    const message = (e?.error_data?.details || e?.title || e?.message || '').slice(0, 500) || null;
    const moved = await exec(
      `update whatsapp_message
          set status = 'failed', failed_at = coalesce(failed_at, $2), error_code = $3, error_message = $4
        where wamid = $1 and status <> 'replied'`,
      [s.id, when, code, message],
    );
    // Meta telling us the store turned our marketing off is a Stop in all but name. The same for
    // a number typed into a WACRM broadcast (a prospect).
    if (MARKETING_STOPPED_CODES.has(code)) {
      await exec(
        `update business set whatsapp_opted_out = true
          where id = (select business_id from whatsapp_message where wamid = $1) and not whatsapp_opted_out`,
        [s.id],
      );
      await exec(
        `update wacrm_prospect set opted_out = true
          where id = (select prospect_id from whatsapp_message where wamid = $1) and not opted_out`,
        [s.id],
      );
    }
    return moved;
  }
  return 0;
}

/**
 * Stop, in the languages the templates are sent in. The English words are the customer STOP list
 * (whatsapp.service.ts) — repeated here rather than imported, because that module imports this one.
 */
const STOP_WORDS = new Set([
  'stop',
  'stop all',
  'stopall',
  'unsubscribe',
  'cancel',
  'end',
  'quit',
  'stop promotions',
  'બંધ કરો', // Gujarati
  'बंद करो', // Hindi
]);

const INTERESTED_WORDS = new Set([
  'interested',
  'yes',
  'રસ છે', // Gujarati: "interested"
  'હા', // Gujarati: "yes"
  'रुचि है', // Hindi: "interested"
  'हाँ', // Hindi: "yes"
  'हां',
  // The Hindi Yes / No template's button (client 2026-12-16), with or without the comma.
  'हाँ, रुचि है',
  'हां, रुचि है',
  'हाँ रुचि है',
  'हां रुचि है',
]);

/** The No button of the same template, and its plain-English and Gujarati forms. */
const NOT_INTERESTED_WORDS = new Set([
  'नहीं, धन्यवाद',
  'नहीं धन्यवाद',
  'नहीं',
  'no thanks',
  'no, thanks',
  'no thank you',
  'no, thank you',
  'not interested',
  'ના',
  'ના, આભાર',
  'ના આભાર',
]);

/** Lower case, single spaces, no trailing full stop / exclamation / danda. */
function normalise(text: string | null | undefined): string {
  return (text ?? '').trim().toLowerCase().replace(/\s+/g, ' ').replace(/[.!?।]+$/u, '').trim();
}

export type ReplyIntent = 'stop' | 'interested' | 'not_interested' | 'other';

/**
 * A tapped quick reply is judged by its payload first (any language): INTERESTED / NOT_INTERESTED are
 * what a campaign's two-button Yes / No template sends (lib/wacrm-templates.ts yesNoPayload), the WA_*
 * pair is WhatsApp Messaging's. Any other payload — Meta's own default for a button sent with none
 * included — falls back to the words, as typed text always does.
 */
export function replyIntent(text: string | null | undefined, payload: string | null | undefined): ReplyIntent {
  if (payload === 'WA_STOP') return 'stop';
  if (payload === 'WA_INTERESTED' || payload === 'INTERESTED') return 'interested';
  if (payload === 'NOT_INTERESTED') return 'not_interested';
  const said = normalise(text);
  if (STOP_WORDS.has(said)) return 'stop';
  if (INTERESTED_WORDS.has(said)) return 'interested';
  if (NOT_INTERESTED_WORDS.has(said)) return 'not_interested';
  return 'other';
}

export function replyParts(m: WaMessageLike): { text: string | null; payload: string | null } {
  if (m.type === 'text') return { text: m.text?.body ?? null, payload: null };
  if (m.type === 'button') return { text: m.button?.text ?? null, payload: m.button?.payload ?? null };
  if (m.type === 'interactive') {
    return { text: m.interactive?.button_reply?.title ?? null, payload: m.interactive?.button_reply?.id ?? null };
  }
  return { text: null, payload: null };
}

/**
 * The marketing message this reply answers. A reply that names a message (context.id) answers that
 * one or — when it names a message that isn't marketing, e.g. a customer's booking confirmation —
 * none. Typed text with no context is matched to the latest marketing message to that number in
 * the last 30 days.
 */
/** A message of ours: to a store, or to a typed number (a prospect). Exactly one id is set. */
interface RepliedRow {
  id: string;
  business_id: string | null;
  prospect_id: string | null;
}

async function repliedMessage(contextId: string | undefined, from: string): Promise<RepliedRow | null> {
  if (contextId) {
    return one<RepliedRow>('select id, business_id, prospect_id from whatsapp_message where wamid = $1', [contextId]);
  }
  return one<RepliedRow>(
    `select id, business_id, prospect_id from whatsapp_message
      where phone = $1 and wamid is not null and status in ('sent', 'delivered', 'read', 'replied')
        and coalesce(sent_at, created_at) >= now() - interval '30 days'
      order by created_at desc
      limit 1`,
    [from],
  );
}

/**
 * Ticks a store's Interested flag. Only the flip notifies: every active owner admin gets one
 * `store_interested` notification (WACRM's bell), so a store tapping Yes twice never notifies twice.
 * The store's conversation is made here when it does not exist yet (the inbox copy of this message
 * is stored right after, by applyCrmInbound, with the same upsert). The flag is set first and never
 * waits on the notification.
 */
async function markStoreInterested(businessId: string | null): Promise<void> {
  if (!businessId) return;
  const flipped = await one<{ name: string | null }>(
    'update business set whatsapp_interested = true where id = $1 and not whatsapp_interested returning name',
    [businessId],
  );
  if (!flipped) return;
  try {
    await exec('insert into wacrm_conversation (business_id) values ($1) on conflict (business_id) do nothing', [businessId]);
    const conv = await one<{ id: string }>('select id from wacrm_conversation where business_id = $1', [businessId]);
    const name = flipped.name?.trim() || 'A store';
    await exec(
      `insert into wacrm_notification (admin_id, type, conversation_id, business_id, title, body)
       select a.id, 'store_interested', $1, $2, 'Store interested', $3
         from admins a
        where a.role = 'owner' and a.is_active`,
      [conv?.id ?? null, businessId, `${name} is interested. They tapped Yes on our message.`],
    );
  } catch {
    // The flag is the record; a missing bell must never fail the webhook (Meta would retry it).
  }
}

export async function applyMarketingReply(m: WaMessageLike): Promise<void> {
  const from = (m.from ?? '').replace(/\D/g, '');
  if (!from) return;
  const { text, payload } = replyParts(m);
  if (!text && !payload) return;
  const intent = replyIntent(text, payload);
  // "No, thanks" on the Yes / No template is an opt-out too (client 2026-12-16): the store said no,
  // so it is not messaged again. The label stays as the reply text, so it reads differently from Stop.
  const optsOut = intent === 'stop' || intent === 'not_interested';

  // Stop opts out every store messaged on this number, whether or not a message of ours is matched:
  // honouring an opt-out must never depend on finding what it was a reply to.
  if (optsOut) {
    await exec(
      `update business set whatsapp_opted_out = true
        where not whatsapp_opted_out and coalesce(nullif(whatsapp_phone, ''), phone_full) = $1`,
      [from],
    );
    await exec('update wacrm_prospect set opted_out = true where not opted_out and phone = $1', [from]);
  }

  const row = await repliedMessage(m.context?.id, from);
  if (!row) return;

  const said = (text || payload || '').replace(/\s+/g, ' ').trim().slice(0, 500);
  // Appended, so "Interested" then "call me after 5" both show; a re-delivered webhook (same text
  // again) is not appended twice.
  await exec(
    `update whatsapp_message
        set status = 'replied', replied_at = coalesce(replied_at, $2),
            reply_text = case
              when coalesce(reply_text, '') = '' then $3::text
              when right(reply_text, length($3::text)) = $3::text then reply_text
              else left(reply_text || ' · ' || $3::text, 1000)
            end
      where id = $1`,
    [row.id, at(m.timestamp), said],
  );
  if (row.prospect_id) {
    // A typed number: what it said is kept on the message (the broadcast's recipient list) and
    // on its prospect, so a Stop holds for later broadcasts. Its replies are not an inbox chat.
    if (intent === 'interested') {
      await exec('update wacrm_prospect set interested = true where id = $1', [row.prospect_id]);
    } else if (optsOut) {
      // In test mode the reply comes from the test number, not the prospect's: opt out the one messaged.
      await exec('update wacrm_prospect set opted_out = true where id = $1 and not opted_out', [row.prospect_id]);
    }
  } else if (intent === 'interested') {
    await markStoreInterested(row.business_id);
  } else if (optsOut) {
    // The store the message went to, even if its number has since changed.
    await exec('update business set whatsapp_opted_out = true where id = $1 and not whatsapp_opted_out', [row.business_id]);
  }
}
