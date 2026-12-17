import { logger } from '../../config/logger';
import { exec, many, one, transaction } from '../../db/pool';
import { marketingPhoneNumberId, marketingTestTo } from '../../integrations/whatsapp';
import { inboundPreview, parseInbound, type InboundMessage } from '../../lib/wacrm-inbound';
import { MESSAGE_STATUSES, statusesAdvanceableTo } from '../../lib/wacrm-message-status';
import {
  clearsRejectionReason,
  normalizeQualityScore,
  templateStatusFromWebhookEvent,
} from '../../lib/wacrm-template-status';
import { isDemoStore } from '../whatsapp-marketing/audience';
import { queueMediaMirror } from './media.service';

/**
 * WACRM's half of Meta's webhook (docs/wacrm.md). Called by modules/webhooks/whatsapp.service.ts
 * AFTER the signature check, next to the customer messages and WhatsApp Messaging, which it never
 * replaces: there is ONE webhook for all three, and each consumer runs in its own try.
 *
 *   statuses[]  move a `wacrm_message` (an inbox reply) forward by its wamid. A status that matches
 *               no row anywhere yet is buffered, because Meta can report on a message before our
 *               send has stored its id; the send path applies it.
 *   messages[]  a store's message to the marketing sender becomes an inbox message in that store's
 *               conversation. Only stores: nothing is created for any other sender.
 *   templates   `message_template_status_update` / `_quality_update` keep the template manager's
 *               rows in step with Meta's review.
 *
 * Every write is awaited before the webhook answers 200, so Meta's retry is the safety net, and an
 * inbound message is stored on its unique wamid, so a retried delivery changes nothing.
 */

export interface WaStatusFull {
  id?: string;
  status?: string;
  timestamp?: string;
  recipient_id?: string;
  errors?: { code?: number; title?: string; message?: string; error_data?: { details?: string } }[];
}

export interface WaContactFull {
  wa_id?: string;
  profile?: { name?: string };
}

/** Meta's unix-seconds timestamp, or now. */
function at(ts: string | undefined): Date {
  const n = Number(ts);
  return Number.isFinite(n) && n > 0 ? new Date(n * 1000) : new Date();
}

// ---- statuses -----------------------------------------------------------------------------------

/**
 * Moves a WACRM message's status forward (never back, lib/wacrm-message-status.ts). Returns 1
 * when a WACRM message has this wamid, moved or not, else 0.
 */
export async function applyCrmStatus(s: WaStatusFull): Promise<number> {
  if (!s.id || !s.status || !(MESSAGE_STATUSES as readonly string[]).includes(s.status)) return 0;
  const e = s.status === 'failed' ? s.errors?.[0] : undefined;
  const moved = await exec(
    `update wacrm_message
        set status = $2, updated_at = now(),
            error_code = case when $2 = 'failed' then $3::int else error_code end,
            error_title = case when $2 = 'failed' then $4 else error_title end,
            error_details = case when $2 = 'failed' then $5 else error_details end
      where wamid = $1 and status = any($6::text[])`,
    [
      s.id,
      s.status,
      e?.code ?? null,
      e?.title?.slice(0, 300) ?? null,
      (e?.error_data?.details ?? e?.message)?.slice(0, 1000) ?? null,
      statusesAdvanceableTo(s.status),
    ],
  );
  if (moved > 0) {
    // A reply that failed was never a reply: "last reply" goes back to the latest one that wasn't
    // (the CRM's track_conversation_message_times trigger), so the dashboard counts it as waiting.
    // Only a person's reply counts: the auto-reply (sender 'bot') never sets last_reply_at.
    if (s.status === 'failed') {
      await exec(
        `update wacrm_conversation c
            set last_reply_at = (select max(m.created_at) from wacrm_message m
                                  where m.conversation_id = c.id and m.sender_type = 'agent' and m.status <> 'failed'),
                updated_at = now()
          where c.id = (select conversation_id from wacrm_message where wamid = $1 and sender_type <> 'customer')`,
        [s.id],
      );
    }
    return 1;
  }
  return (await one('select 1 from wacrm_message where wamid = $1', [s.id])) ? 1 : 0;
}

/**
 * Keeps a status no consumer recognised, for the marketing sender only. The WACRM send path applies
 * it right after storing the wamid (applyPendingStatuses); the scheduler drops anything older than
 * an hour.
 */
export async function bufferPendingStatus(s: WaStatusFull, phoneNumberId: string | undefined): Promise<boolean> {
  if (!s.id || !s.status) return false;
  if (phoneNumberId && phoneNumberId !== marketingPhoneNumberId()) return false;
  const known = await one<{ known: boolean }>(
    `select exists (select 1 from wacrm_message where wamid = $1)
         or exists (select 1 from whatsapp_message where wamid = $1)
         or exists (select 1 from notification where provider_message_id = $1) as known`,
    [s.id],
  );
  if (known?.known) return false;
  await exec('insert into wacrm_pending_status (wamid, payload) values ($1, $2)', [s.id, JSON.stringify(s)]);
  return true;
}

/** Applies (and removes) the statuses that arrived before this wamid was stored, in ladder order. */
export async function applyPendingStatuses(wamid: string): Promise<void> {
  const rows = await many<{ payload: WaStatusFull }>('delete from wacrm_pending_status where wamid = $1 returning payload', [wamid]);
  const order = (s: string | undefined) => (MESSAGE_STATUSES as readonly string[]).indexOf(s ?? '');
  for (const { payload } of rows.sort((a, b) => order(a.payload.status) - order(b.payload.status))) {
    await applyCrmStatus(payload);
  }
}

/** The scheduler's hourly purge: a status nobody claimed in an hour belongs to nothing of ours. */
export async function purgePendingStatuses(): Promise<number> {
  return exec(`delete from wacrm_pending_status where created_at < now() - interval '1 hour'`);
}

// ---- inbound messages ---------------------------------------------------------------------------

type Attribution = { businessId: string; how: 'context' | 'test_mode' | 'number' };

/** The store a message to the marketing sender came from, or null (then it is not stored at all). */
async function resolveStore(m: InboundMessage, from: string): Promise<Attribution | null> {
  // 1. A reply to one of our messages names it: an inbox reply, then a WhatsApp Messaging template.
  const contextId = m.context?.id;
  if (contextId) {
    const viaInbox = await one<{ business_id: string }>(
      `select c.business_id from wacrm_message wm join wacrm_conversation c on c.id = wm.conversation_id
        where wm.wamid = $1`,
      [contextId],
    );
    if (viaInbox) return { businessId: viaInbox.business_id, how: 'context' };
    // A message to a typed number (business_id null, migration 0054) belongs to no store: its
    // replies stay on the broadcast's recipient list (marketing-webhook.ts), never in the inbox.
    const viaBatch = await one<{ business_id: string | null }>('select business_id from whatsapp_message where wamid = $1', [
      contextId,
    ]);
    if (viaBatch?.business_id) return { businessId: viaBatch.business_id, how: 'context' };
    if (viaBatch) return null;
  }

  // 2. In test mode every send went to WHATSAPP_TEST_TO, so a message from that number answers
  // whichever store was last messaged in the past day. Checked before the number lookup, in case
  // the test number also happens to be a store's.
  const testTo = marketingTestTo();
  if (testTo && from === testTo) {
    const last = await one<{ business_id: string }>(
      `select business_id from (
         select c.business_id, wm.created_at as at
           from wacrm_message wm join wacrm_conversation c on c.id = wm.conversation_id
          where wm.sender_type <> 'customer' and wm.created_at > now() - interval '24 hours'
         union all
         select m.business_id, coalesce(m.sent_at, m.created_at)
           from whatsapp_message m join whatsapp_batch b on b.id = m.batch_id
          where b.test_to = $1 and m.wamid is not null and m.business_id is not null
            and coalesce(m.sent_at, m.created_at) > now() - interval '24 hours'
       ) x order by at desc limit 1`,
      [testTo],
    );
    if (last) return { businessId: last.business_id, how: 'test_mode' };
  }

  // 3. The sender's number is a store's WhatsApp number. Several stores can share one owner's
  // number: the one already being talked to wins, then the most recently messaged, then the oldest.
  // Demo stores are never contacts.
  const candidates = await many<{ id: string; phone_full: string | null; slug: string | null }>(
    `select b.id, b.phone_full, b.slug
       from business b left join wacrm_conversation c on c.business_id = b.id
      where coalesce(nullif(b.whatsapp_phone, ''), b.phone_full) = $1
      order by c.last_message_at desc nulls last, b.last_whatsapp_at desc nulls last, b.created_at, b.id`,
    [from],
  );
  const store = candidates.find((r) => !isDemoStore(r));
  return store ? { businessId: store.id, how: 'number' } : null;
}

export interface InboundResult {
  stored: boolean;
  reason?: 'other_sender' | 'not_a_store' | 'replay' | 'no_sender' | 'reaction_target_missing';
  conversationId?: string;
  messageId?: string;
  attribution?: Attribution['how'];
}

/**
 * Stores one inbound message in its store's conversation. Only messages to the MARKETING sender
 * count: on a shared number (no WHATSAPP_MARKETING_PHONE_NUMBER_ID) the store is still found the same
 * way, and a customer who is not a store is simply not stored.
 */
export async function applyCrmInbound(
  m: InboundMessage,
  contacts: WaContactFull[] | undefined,
  phoneNumberId: string | undefined,
): Promise<InboundResult> {
  if (!phoneNumberId || phoneNumberId !== marketingPhoneNumberId()) return { stored: false, reason: 'other_sender' };
  const from = (m.from ?? '').replace(/\D/g, '');
  if (!from || !m.id) return { stored: false, reason: 'no_sender' };

  const store = await resolveStore(m, from);
  if (!store) return { stored: false, reason: 'not_a_store' };

  const profileName = contacts?.find((c) => (c.wa_id ?? '').replace(/\D/g, '') === from)?.profile?.name?.slice(0, 200) ?? null;
  const receivedAt = at(m.timestamp);

  type TxResult = InboundResult & { hasMedia?: boolean };
  const result = await transaction(async (client): Promise<TxResult> => {
    await client.query('insert into wacrm_conversation (business_id) values ($1) on conflict (business_id) do nothing', [
      store.businessId,
    ]);
    const conv = (
      await client.query<{ id: string }>('select id from wacrm_conversation where business_id = $1 for update', [store.businessId])
    ).rows[0];

    // A reaction is state on a message (one per sender), never a message of its own.
    if (m.type === 'reaction') {
      const targetWamid = m.reaction?.message_id;
      const target = targetWamid
        ? (await client.query<{ id: string }>('select id from wacrm_message where wamid = $1 and conversation_id = $2', [targetWamid, conv.id]))
            .rows[0]
        : undefined;
      if (!target) return { stored: false, reason: 'reaction_target_missing', conversationId: conv.id };
      if (!m.reaction?.emoji) {
        await client.query(
          `update wacrm_reaction set deleted_at = now(), updated_at = now()
            where message_id = $1 and actor_type = 'customer' and deleted_at is null`,
          [target.id],
        );
      } else {
        await client.query(
          `insert into wacrm_reaction (message_id, conversation_id, actor_type, emoji)
           values ($1, $2, 'customer', $3)
           on conflict (message_id, actor_type) do update
             set emoji = excluded.emoji, deleted_at = null, actor_admin_id = null, updated_at = now()`,
          [target.id, conv.id, m.reaction.emoji.slice(0, 32)],
        );
      }
      return { stored: true, conversationId: conv.id };
    }

    const parsed = parseInbound(m);
    const replyTo = m.context?.id
      ? (await client.query<{ id: string }>('select id from wacrm_message where wamid = $1 and conversation_id = $2', [m.context.id, conv.id]))
          .rows[0]?.id ?? null
      : null;

    const inserted = await client.query<{ id: string }>(
      `insert into wacrm_message
         (conversation_id, sender_type, content_type, content_text, media_id, media_type, media_filename,
          wamid, status, reply_to_message_id, interactive_reply_id, error_code, error_title, error_details, created_at)
       values ($1, 'customer', $2, $3, $4, $5, $6, $7, 'delivered', $8, $9, $10, $11, $12, $13)
       on conflict (wamid) where wamid is not null do nothing
       returning id`,
      [
        conv.id,
        parsed.contentType,
        parsed.contentText,
        parsed.media?.id ?? null,
        parsed.media?.mimeType ?? null,
        parsed.media?.filename ?? null,
        m.id,
        replyTo,
        parsed.interactiveReplyId,
        parsed.errorCode,
        parsed.errorTitle,
        parsed.errorDetails,
        receivedAt,
      ],
    );
    const messageId = inserted.rows[0]?.id;
    if (!messageId) return { stored: false, reason: 'replay', conversationId: conv.id };

    // Unread + preview + stamps; a closed conversation the store writes to opens again.
    await client.query(
      `update wacrm_conversation
          set unread_count = unread_count + 1,
              last_message_text = $2,
              last_message_at = now(),
              last_inbound_at = now(),
              first_inbound_at = coalesce(first_inbound_at, now()),
              wa_profile_name = coalesce($3, wa_profile_name),
              closed_at = case when status = 'closed' then null else closed_at end,
              status = case when status = 'closed' then 'open' else status end,
              updated_at = now()
        where id = $1`,
      [conv.id, inboundPreview(parsed, m.type), profileName],
    );
    return { stored: true, conversationId: conv.id, messageId, hasMedia: Boolean(parsed.media) };
  });

  if (result.hasMedia && result.messageId) queueMediaMirror(result.messageId);
  // Ask for an auto-reply pass now, after the commit, so a 0-minute delay answers straight away
  // (client 2026-12-04). The pass itself decides (delay, Stop, cooldown, a person's reply) and claims
  // before it sends, so this can never send twice. Loaded on use: auto-reply.service imports this file.
  if (result.stored && result.messageId) {
    void import('./auto-reply.service').then((m) => m.autoReplySoon()).catch(() => undefined);
  }
  const { hasMedia: _hasMedia, ...out } = result;
  return { ...out, attribution: store.how };
}

// ---- template events ----------------------------------------------------------------------------

const TEMPLATE_FIELDS = new Set([
  'message_template_status_update',
  'message_template_quality_update',
  'message_template_components_update',
]);

export function isTemplateWebhookField(field: string | undefined): boolean {
  return TEMPLATE_FIELDS.has(field ?? '');
}

interface TemplateEventValue {
  event?: string;
  message_template_id?: string | number;
  message_template_name?: string;
  message_template_language?: string;
  reason?: string;
  new_quality_score?: string;
}

/** Applies one template event to `wacrm_template`. Returns the rows changed. */
export async function applyCrmTemplateEvent(field: string, value: TemplateEventValue): Promise<number> {
  const metaId = value.message_template_id !== undefined ? String(value.message_template_id) : null;
  if (!metaId) return 0;

  if (field === 'message_template_quality_update') {
    return exec('update wacrm_template set quality_score = $2, updated_at = now() where meta_template_id = $1', [
      metaId,
      normalizeQualityScore(value.new_quality_score),
    ]);
  }

  if (field !== 'message_template_status_update') {
    // Components changed on Meta's side (an edit made in WhatsApp Manager): read the new text now.
    fetchTemplateText(metaId);
    return 0;
  }

  const status = templateStatusFromWebhookEvent(value.event);
  if (!status) return 0;
  // REJECTED keeps Meta's reason; an approval or resubmission clears the old one; anything else leaves it.
  const reason = status === 'REJECTED' ? (value.reason || 'Rejected by Meta').slice(0, 1000) : null;
  const touchReason = status === 'REJECTED' || clearsRejectionReason(status);

  const updated = await exec(
    `update wacrm_template
        set status = $2,
            rejection_reason = case when $4 then $3 else rejection_reason end,
            submission_error = case when $4 then null else submission_error end,
            updated_at = now()
      where meta_template_id = $1`,
    [metaId, status, reason, touchReason],
  );
  if (updated > 0 || !value.message_template_name) {
    if (updated > 0) fetchTemplateText(metaId);
    return updated;
  }

  // A template created in WhatsApp Manager, never synced here: keep a row so it shows at once, then
  // read its text from Meta (the event carries none).
  const inserted = await exec(
    `insert into wacrm_template (name, language, status, meta_template_id, rejection_reason)
     values ($1, $2, $3, $4, $5)
     on conflict (name, language) do update
       set meta_template_id = excluded.meta_template_id, status = excluded.status,
           rejection_reason = case when $6 then excluded.rejection_reason else wacrm_template.rejection_reason end,
           updated_at = now()`,
    [value.message_template_name, value.message_template_language || 'en_US', status, metaId, reason, touchReason],
  );
  fetchTemplateText(metaId);
  return inserted;
}

/**
 * Fills a template's text, header, footer and buttons from Meta after one of its events
 * (2026-12-17). Before this, a template made in WhatsApp Manager showed as a card with a name and no
 * text until someone pressed Sync from Meta. It runs after the event's own write and is not
 * awaited: Meta wants the webhook answered quickly, and a failed read only leaves the row for the
 * next sync, as before. Loaded on use, like the auto-reply above.
 */
function fetchTemplateText(metaTemplateId: string): void {
  void import('./templates.service')
    .then((m) => m.refreshTemplateFromMeta(metaTemplateId))
    .catch((err) => logger.warn({ err, metaTemplateId }, 'WACRM: template text refresh failed'));
}
