import { whatsappCountryCodes } from '../../config/env';
import { logger } from '../../config/logger';
import { exec, many, one, transaction } from '../../db/pool';
import { AppError, Errors } from '../../domain/errors';
import { marketingTestTo, sendWhatsAppMessage, type OutboundMessage, type WhatsAppSendResult } from '../../integrations/whatsapp';
import { signDownload } from '../../integrations/storage';
import { plainErrorReason } from '../../lib/whatsapp-errors';
import { recipientProblem } from '../../lib/whatsapp-marketing-render';
import {
  interactivePayloadPreviewText,
  toMetaInteractive,
  validateInteractivePayload,
  type InteractiveMessagePayload,
} from '../../lib/wacrm-interactive';
import { buildSendComponents, renderTemplateBody, type SendTimeParams } from '../../lib/wacrm-templates';
import { extensionForMime } from '../../lib/wacrm-inbound';
import { contactsByIds, type ContactDto } from './contacts.service';
import { baseMime, mediaUrlFor, OUTBOUND_MEDIA, WACRM_KEY_PATTERN } from './media.service';
import { WACRM_ACCOUNT_ID } from './session.service';
import { assertContact } from './stores';
import { findTemplateForSend, headerLinkForSend, templateForSend } from './templates.service';
import { applyPendingStatuses } from './wacrm-webhook';

/**
 * The WACRM inbox (docs/wacrm.md): one conversation per store, its messages and reactions, sending
 * from the marketing sender, and assignment with its notification. Rows come back in the CRM's
 * shapes (types/index.ts), so its inbox components render them unchanged.
 *
 * The CRM kept conversation times with triggers; TejoTime uses none, so the same rules live here
 * and in wacrm-webhook.ts:
 *   last_inbound_at  every store message (webhook)
 *   last_reply_at    every agent message that did not fail (send; a later failure recomputes it)
 *   closed_at        set when the status becomes closed, cleared when it reopens
 */

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

// ---------------------------------------------------------------------------------------------
// Shapes
// ---------------------------------------------------------------------------------------------

export interface ConversationRow {
  id: string;
  business_id: string;
  status: 'open' | 'pending' | 'closed';
  assigned_admin_id: string | null;
  last_message_text: string | null;
  last_message_at: Date | null;
  unread_count: number;
  first_inbound_at: Date | null;
  last_inbound_at: Date | null;
  last_reply_at: Date | null;
  closed_at: Date | null;
  wa_profile_name: string | null;
  created_at: Date;
  updated_at: Date;
}

/** The CRM's Conversation. `contact_id` is the store; the AI fields stay off until Phase 3. */
export function conversationDto(r: ConversationRow, contact?: ContactDto) {
  return {
    id: r.id,
    user_id: '',
    account_id: WACRM_ACCOUNT_ID,
    contact_id: r.business_id,
    status: r.status,
    assigned_agent_id: r.assigned_admin_id ?? undefined,
    last_message_text: r.last_message_text ?? undefined,
    last_message_at: iso(r.last_message_at) ?? undefined,
    unread_count: r.unread_count,
    last_inbound_at: iso(r.last_inbound_at),
    last_reply_at: iso(r.last_reply_at),
    closed_at: iso(r.closed_at),
    created_at: r.created_at.toISOString(),
    updated_at: r.updated_at.toISOString(),
    wa_profile_name: r.wa_profile_name,
    ...(contact ? { contact } : {}),
    ai_autoreply_disabled: false,
    ai_reply_count: 0,
    ai_handoff_summary: null,
  };
}

export interface MessageRow {
  id: string;
  conversation_id: string;
  sender_type: 'customer' | 'agent' | 'bot';
  sender_admin_id: string | null;
  content_type: string;
  content_text: string | null;
  media_key: string | null;
  media_id: string | null;
  media_type: string | null;
  media_filename: string | null;
  template_name: string | null;
  template_language: string | null;
  wamid: string | null;
  status: 'sending' | 'sent' | 'delivered' | 'read' | 'failed';
  reply_to_message_id: string | null;
  interactive_reply_id: string | null;
  interactive_payload: InteractiveMessagePayload | null;
  ai_generated: boolean;
  /** 0062: the AI auto-reply's judgement of this store message, and what it did (auto-reply.service.ts). */
  ai_kind: string | null;
  ai_outcome: 'replied' | 'quiet' | 'held' | 'failed' | null;
  error_code: number | null;
  error_title: string | null;
  error_details: string | null;
  created_at: Date;
  updated_at: Date;
}

/** The CRM's Message. `message_id` is Meta's id, as in the CRM; `error_reason` is in plain words. */
export function messageDto(r: MessageRow) {
  return {
    id: r.id,
    conversation_id: r.conversation_id,
    sender_type: r.sender_type,
    sender_id: r.sender_admin_id ?? undefined,
    content_type: r.content_type,
    content_text: r.content_text ?? undefined,
    media_url: mediaUrlFor(r) ?? undefined,
    media_type: r.media_type,
    media_filename: r.media_filename,
    template_name: r.template_name ?? undefined,
    template_language: r.template_language,
    message_id: r.wamid ?? undefined,
    status: r.status,
    created_at: r.created_at.toISOString(),
    updated_at: r.updated_at.toISOString(),
    reply_to_message_id: r.reply_to_message_id ?? undefined,
    interactive_reply_id: r.interactive_reply_id ?? undefined,
    interactive_payload: r.interactive_payload ?? undefined,
    ai_generated: r.ai_generated,
    ai_kind: r.ai_kind ?? null,
    ai_outcome: r.ai_outcome ?? null,
    error_code: r.error_code,
    error_title: r.error_title,
    error_details: r.error_details,
    error_reason: r.status === 'failed' ? plainErrorReason(r.error_code === null ? null : String(r.error_code), r.error_details ?? r.error_title) : null,
  };
}

export interface ReactionRow {
  id: string;
  message_id: string;
  conversation_id: string;
  actor_type: 'customer' | 'agent';
  actor_admin_id: string | null;
  emoji: string;
  created_at: Date;
  updated_at: Date;
  deleted_at: Date | null;
}

/** The CRM's MessageReaction, plus `deleted_at` (a removal the poll must deliver). */
export function reactionDto(r: ReactionRow) {
  return {
    id: r.id,
    message_id: r.message_id,
    conversation_id: r.conversation_id,
    actor_type: r.actor_type,
    actor_id: r.actor_admin_id ?? undefined,
    emoji: r.emoji,
    created_at: r.created_at.toISOString(),
    updated_at: r.updated_at.toISOString(),
    deleted_at: iso(r.deleted_at),
  };
}

// ---------------------------------------------------------------------------------------------
// Conversations
// ---------------------------------------------------------------------------------------------

/** Plenty for a platform with a few thousand stores; the CRM loaded the whole list too. */
const CONVERSATION_LIST_CAP = 2000;

/**
 * Every conversation, newest activity first; or, with `contactId`, that store's one conversation
 * (none yet: an empty list). The deal form uses the second to link a deal to its store's thread.
 */
export async function listConversations(contactId?: string) {
  const rows = await many<ConversationRow>(
    contactId
      ? 'select * from wacrm_conversation where business_id = $1'
      : `select * from wacrm_conversation order by last_message_at desc nulls last, id limit ${CONVERSATION_LIST_CAP + 1}`,
    contactId ? [contactId] : [],
  );
  const page = rows.slice(0, CONVERSATION_LIST_CAP);
  const contacts = await contactsByIds(page.map((r) => r.business_id));
  return {
    // A store that became a demo store (or was deleted) has no contact: its thread is not shown.
    conversations: page.filter((r) => contacts.has(r.business_id)).map((r) => conversationDto(r, contacts.get(r.business_id))),
    truncated: rows.length > CONVERSATION_LIST_CAP,
  };
}

async function conversationRow(id: string): Promise<ConversationRow> {
  const row = await one<ConversationRow>('select * from wacrm_conversation where id = $1', [id]);
  if (!row) throw Errors.notFound('Conversation not found');
  return row;
}

async function withContact(row: ConversationRow) {
  const contacts = await contactsByIds([row.business_id]);
  const contact = contacts.get(row.business_id);
  if (!contact) throw Errors.notFound('Conversation not found');
  return conversationDto(row, contact);
}

export async function getConversation(id: string) {
  return { conversation: await withContact(await conversationRow(id)) };
}

/** A store's conversation, created on first use (one per store, as the webhook makes them). */
export async function openConversation(businessId: string) {
  await assertContact(businessId);
  await exec('insert into wacrm_conversation (business_id) values ($1) on conflict (business_id) do nothing', [businessId]);
  const row = await one<ConversationRow>('select * from wacrm_conversation where business_id = $1', [businessId]);
  return { conversation: await withContact(row!) };
}

/**
 * Status and/or assignee. Assigning someone else notifies them (the CRM's trigger did this);
 * assigning yourself, or un-assigning, notifies nobody.
 */
export async function updateConversation(
  id: string,
  patch: { status?: 'open' | 'pending' | 'closed'; assigned_agent_id?: string | null },
  actorId: string,
) {
  const before = await conversationRow(id);
  const assigning = patch.assigned_agent_id !== undefined;
  const assignee = patch.assigned_agent_id ?? null;
  if (assignee) {
    const ok = await one('select 1 from admins where id = $1 and role = $2 and is_active', [assignee, 'owner']);
    if (!ok) throw Errors.validation('Only an active platform owner can be assigned a conversation');
  }

  const row = await transaction(async (client) => {
    const updated = (
      await client.query<ConversationRow>(
        `update wacrm_conversation set
           status = coalesce($2, status),
           closed_at = case when coalesce($2, status) <> 'closed' then null
                            when status <> 'closed' then now()
                            else coalesce(closed_at, now()) end,
           assigned_admin_id = case when $3 then $4::uuid else assigned_admin_id end,
           updated_at = now()
         where id = $1
         returning *`,
        [id, patch.status ?? null, assigning, assignee],
      )
    ).rows[0];
    if (assigning && assignee && assignee !== before.assigned_admin_id && assignee !== actorId) {
      const names = (
        await client.query<{ actor: string | null }>('select name as actor from admins where id = $1', [actorId])
      ).rows[0];
      const contact = (await contactsByIds([before.business_id])).get(before.business_id);
      await client.query(
        `insert into wacrm_notification (admin_id, type, conversation_id, business_id, actor_admin_id, title, body)
         values ($1, 'conversation_assigned', $2, $3, $4, 'New conversation assigned', $5)`,
        [
          assignee,
          id,
          before.business_id,
          actorId,
          `${names?.actor || 'Someone'} assigned you a conversation with ${contact?.name || contact?.phone || 'a contact'}`,
        ],
      );
    }
    return updated;
  });
  return { conversation: await withContact(row) };
}

export async function markConversationRead(id: string) {
  await conversationRow(id);
  await exec('update wacrm_conversation set unread_count = 0, updated_at = now() where id = $1 and unread_count <> 0', [id]);
  return { success: true };
}

// ---------------------------------------------------------------------------------------------
// Messages and reactions
// ---------------------------------------------------------------------------------------------

/** The CRM's MESSAGE_PAGE_SIZE. */
export const MESSAGE_PAGE_SIZE = 200;

/** Newest first, as the CRM read them; `before` (a message id) pages back. */
export async function listMessages(conversationId: string, before?: string) {
  await conversationRow(conversationId);
  const params: unknown[] = [conversationId];
  let older = '';
  if (before) {
    const cursor = await one<{ created_at: Date; id: string }>(
      'select created_at, id from wacrm_message where id = $1 and conversation_id = $2',
      [before, conversationId],
    );
    if (!cursor) throw Errors.notFound('Message not found');
    params.push(cursor.created_at, cursor.id);
    older = ' and (created_at, id) < ($2, $3)';
  }
  const rows = await many<MessageRow>(
    `select * from wacrm_message where conversation_id = $1${older}
      order by created_at desc, id desc limit ${MESSAGE_PAGE_SIZE + 1}`,
    params,
  );
  return { messages: rows.slice(0, MESSAGE_PAGE_SIZE).map(messageDto), hasMore: rows.length > MESSAGE_PAGE_SIZE };
}

export async function listReactions(conversationId: string) {
  await conversationRow(conversationId);
  const rows = await many<ReactionRow>(
    'select * from wacrm_reaction where conversation_id = $1 and deleted_at is null order by created_at',
    [conversationId],
  );
  return { reactions: rows.map(reactionDto) };
}

// ---------------------------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------------------------

export const MEDIA_KINDS = ['image', 'video', 'document', 'audio'] as const;
type MediaKind = (typeof MEDIA_KINDS)[number];

export interface SendInput {
  conversation_id?: string;
  contact_id?: string;
  message_type: 'text' | 'template' | 'interactive' | MediaKind;
  content_text?: string | null;
  media_url?: string | null;
  media_type?: string | null;
  filename?: string | null;
  template_name?: string | null;
  template_language?: string | null;
  template_params?: string[];
  template_message_params?: SendTimeParams;
  interactive_payload?: InteractiveMessagePayload | null;
  reply_to_message_id?: string | null;
}

/** The CRM's validateSendMessageParams, with its messages. */
function checkSendInput(input: SendInput): void {
  const isMedia = (MEDIA_KINDS as readonly string[]).includes(input.message_type);
  if (input.message_type === 'text' && !input.content_text) throw Errors.validation('content_text is required for text messages');
  if (input.message_type === 'template' && !input.template_name) {
    throw Errors.validation('template_name is required for template messages');
  }
  if (input.message_type === 'interactive') {
    const result = validateInteractivePayload(input.interactive_payload);
    if (!result.ok) throw Errors.validation(result.error);
  }
  if (isMedia && !input.media_url) throw Errors.validation(`media_url is required for ${input.message_type} messages`);
  if (isMedia && input.message_type !== 'audio' && (input.content_text?.length ?? 0) > 1024) {
    throw Errors.validation('Caption exceeds the 1024-character limit');
  }
}

const OWN_MEDIA_PREFIX = '/api/wacrm/media/';

/** The S3 key behind one of our own `/api/wacrm/media/…` URLs; anything else is refused. */
function ownMediaKey(url: string): string {
  const key = url.startsWith(OWN_MEDIA_PREFIX) ? decodeURIComponent(url.slice(OWN_MEDIA_PREFIX.length)) : '';
  if (!WACRM_KEY_PATTERN.test(key) || key.includes('..')) throw Errors.validation('Upload the file first: media_url must be one of ours');
  return key;
}

/** The store's WhatsApp number, refused in plain words when nothing can be sent to it. */
export async function recipientFor(businessId: string): Promise<string> {
  const store = await one<{ phone_full: string | null; whatsapp_phone: string | null }>(
    'select phone_full, whatsapp_phone from business where id = $1',
    [businessId],
  );
  if (!store) throw Errors.notFound('Contact not found');
  const digits = (store.whatsapp_phone || store.phone_full || '').replace(/\D/g, '');
  // In test mode every message goes to WHATSAPP_TEST_TO instead, so the store's own number is moot.
  if (!marketingTestTo()) {
    const problem = recipientProblem(digits, whatsappCountryCodes);
    if (problem === 'invalid') throw new AppError(422, 'RECIPIENT_INVALID', 'This store has no valid WhatsApp number');
    if (problem === 'other_country') {
      throw new AppError(422, 'RECIPIENT_OTHER_COUNTRY', 'This store’s number is outside the countries WhatsApp messages go to');
    }
  }
  return digits;
}

/** A send Meta did not accept, as the inbox's toast shows it. */
function sendError(result: WhatsAppSendResult): AppError {
  switch (result.errorCode) {
    case 'disabled':
      return Errors.conflict('WHATSAPP_NOT_CONFIGURED', 'WhatsApp is not set up on the server (the access token and a phone number id).');
    case 'country_not_allowed':
      return new AppError(422, 'RECIPIENT_OTHER_COUNTRY', 'This store’s number is outside the countries WhatsApp messages go to');
    case 'network':
      return new AppError(502, 'META_UNREACHABLE', 'Could not reach WhatsApp. It may still arrive, so check before sending again.');
    default:
      return new AppError(502, 'META_REFUSED', plainErrorReason(result.errorCode, result.errorMessage));
  }
}

/**
 * One message from the inbox, as the CRM's /api/whatsapp/send took it. Meta first, then the row
 * (status 'sent', Meta's id), so a refused message leaves nothing behind and the composer keeps the
 * text. Opted-out stores CAN be messaged here (client 2026-12-02); broadcasts still skip them.
 */
export async function sendMessage(adminId: string, input: SendInput) {
  checkSendInput(input);

  const conversation = input.conversation_id
    ? await conversationRow(input.conversation_id)
    : input.contact_id
      ? await (async () => {
          await openConversation(input.contact_id!);
          return (await one<ConversationRow>('select * from wacrm_conversation where business_id = $1', [input.contact_id]))!;
        })()
      : null;
  if (!conversation) throw Errors.validation('conversation_id or contact_id is required');
  const to = await recipientFor(conversation.business_id);

  let contextMessageId: string | undefined;
  if (input.reply_to_message_id) {
    const parent = await one<{ wamid: string | null }>('select wamid from wacrm_message where id = $1 and conversation_id = $2', [
      input.reply_to_message_id,
      conversation.id,
    ]);
    if (!parent) throw Errors.validation('reply_to_message_id not found in this conversation');
    // A message that never reached Meta cannot be quoted: it goes without the quote, as in the CRM.
    contextMessageId = parent.wamid ?? undefined;
  }

  let outbound: OutboundMessage;
  let stored: {
    content_text: string | null;
    media_key: string | null;
    media_type: string | null;
    media_filename: string | null;
    template_name: string | null;
    template_language: string | null;
    interactive_payload: InteractiveMessagePayload | null;
  } = {
    content_text: input.content_text ?? null,
    media_key: null,
    media_type: null,
    media_filename: null,
    template_name: null,
    template_language: null,
    interactive_payload: null,
  };
  let preview: string;

  switch (input.message_type) {
    case 'text':
      outbound = { type: 'text', text: input.content_text! };
      preview = input.content_text!;
      break;
    case 'interactive': {
      const payload = input.interactive_payload!;
      outbound = { type: 'interactive', interactive: toMetaInteractive(payload) };
      stored = { ...stored, content_text: payload.body, interactive_payload: payload };
      preview = interactivePayloadPreviewText(payload);
      break;
    }
    case 'template': {
      const row = await findTemplateForSend(input.template_name!, input.template_language);
      const language = input.template_language || row?.language || 'en_US';
      const mp = input.template_message_params ?? {};
      const params: SendTimeParams = {
        body: mp.body ?? input.template_params ?? [],
        headerText: mp.headerText,
        headerMediaUrl: await headerLinkForSend(mp.headerMediaUrl),
        headerMediaId: mp.headerMediaId,
        buttonParams: mp.buttonParams,
      };
      let components: unknown[];
      if (row) {
        try {
          components = buildSendComponents(await templateForSend(row), params);
        } catch (e) {
          throw Errors.validation(e instanceof Error ? e.message : 'Template values are missing');
        }
      } else {
        // No local copy (never synced): body values only, as the CRM's legacy path sent them.
        const body = params.body ?? [];
        components = body.length ? [{ type: 'body', parameters: body.map((text) => ({ type: 'text', text: String(text) })) }] : [];
      }
      outbound = { type: 'template', name: input.template_name!, language, components };
      const headerKey = mp.headerMediaUrl?.startsWith(OWN_MEDIA_PREFIX)
        ? ownMediaKey(mp.headerMediaUrl)
        : row && row.header_type && row.header_type !== 'text' && !mp.headerMediaUrl && !mp.headerMediaId
          ? row.header_media_key
          : null;
      const text = input.content_text || (row ? renderTemplateBody(row.body_text, params.body ?? []) : null);
      stored = { ...stored, content_text: text, media_key: headerKey, template_name: input.template_name!, template_language: language };
      preview = text || `[template]`;
      break;
    }
    default: {
      const kind = input.message_type as MediaKind;
      const key = ownMediaKey(input.media_url!);
      const mime = baseMime(input.media_type) || mimeFromKey(key);
      if (mime && OUTBOUND_MEDIA[mime] && OUTBOUND_MEDIA[mime].kind !== kind) {
        throw Errors.validation(`That file is not ${kind === 'image' ? 'an' : 'a'} ${kind}`);
      }
      // Meta fetches the file while sending; an hour is far more than it needs.
      const link = await signDownload(key, { expiresIn: 3600, filename: input.filename ?? undefined });
      outbound = {
        type: kind,
        link,
        caption: input.content_text || undefined,
        filename: input.filename || undefined,
      };
      stored = { ...stored, media_key: key, media_type: mime || null, media_filename: input.filename ?? null };
      preview = input.content_text || `[${kind}]`;
    }
  }

  const result = await sendWhatsAppMessage(to, outbound, { contextMessageId });
  if (!result.id) {
    logger.warn({ conversationId: conversation.id, metaCode: result.errorCode, type: input.message_type }, 'WACRM: send refused');
    throw sendError(result);
  }
  const wamid = result.id;

  const row = await transaction(async (client) => {
    const inserted = (
      await client.query<MessageRow>(
        `insert into wacrm_message
           (conversation_id, sender_type, sender_admin_id, content_type, content_text, media_key, media_type, media_filename,
            template_name, template_language, wamid, status, reply_to_message_id, interactive_payload)
         values ($1, 'agent', $2, $3, $4, $5, $6, $7, $8, $9, $10, 'sent', $11, $12)
         returning *`,
        [
          conversation.id,
          adminId,
          input.message_type,
          stored.content_text,
          stored.media_key,
          stored.media_type,
          stored.media_filename,
          stored.template_name,
          stored.template_language,
          wamid,
          input.reply_to_message_id ?? null,
          stored.interactive_payload ? JSON.stringify(stored.interactive_payload) : null,
        ],
      )
    ).rows[0];
    await client.query(
      `update wacrm_conversation
          set last_message_text = $2, last_message_at = $3,
              last_reply_at = greatest(coalesce(last_reply_at, $3), $3), updated_at = now()
        where id = $1`,
      [conversation.id, preview.slice(0, 500), inserted.created_at],
    );
    return inserted;
  }).catch((err) => {
    // Meta has it; only our copy is missing. The poll will never show it, so say so.
    logger.error({ err, wamid }, 'WACRM: message sent but not saved');
    throw Errors.internal('Message sent to WhatsApp but failed to save. Refresh before sending it again.');
  });

  // A delivered/read that beat our insert was buffered by the webhook.
  await applyPendingStatuses(wamid).catch((err) => logger.warn({ err, wamid }, 'WACRM: pending statuses not applied'));

  return { success: true, message_id: row.id, whatsapp_message_id: wamid, conversation_id: conversation.id, message: messageDto(row) };
}

/** The MIME type a key's extension stands for (the signer chose the extension from it). */
function mimeFromKey(key: string): string {
  const ext = key.slice(key.lastIndexOf('.') + 1);
  return Object.keys(OUTBOUND_MEDIA).find((mime) => extensionForMime(mime) === ext) ?? '';
}

/**
 * The business's reaction on a message (one per message, as on WhatsApp). An empty emoji removes
 * it; the row is kept with deleted_at so the panel's poll sees the removal.
 */
export async function react(adminId: string, input: { message_id: string; emoji: string }) {
  const target = await one<{ id: string; wamid: string | null; conversation_id: string; business_id: string }>(
    `select m.id, m.wamid, m.conversation_id, c.business_id
       from wacrm_message m join wacrm_conversation c on c.id = m.conversation_id
      where m.id = $1`,
    [input.message_id],
  );
  if (!target) throw Errors.notFound('Message not found');
  if (!target.wamid) throw Errors.validation('This message never reached WhatsApp, so it cannot be reacted to');
  const to = await recipientFor(target.business_id);

  const result = await sendWhatsAppMessage(to, { type: 'reaction', messageId: target.wamid, emoji: input.emoji });
  if (!result.id) throw sendError(result);

  if (input.emoji === '') {
    await exec(
      `update wacrm_reaction set deleted_at = now(), updated_at = now()
        where message_id = $1 and actor_type = 'agent' and deleted_at is null`,
      [target.id],
    );
  } else {
    await exec(
      `insert into wacrm_reaction (message_id, conversation_id, actor_type, actor_admin_id, emoji)
       values ($1, $2, 'agent', $3, $4)
       on conflict (message_id, actor_type) do update
         set emoji = excluded.emoji, actor_admin_id = excluded.actor_admin_id, deleted_at = null, updated_at = now()`,
      [target.id, target.conversation_id, adminId, input.emoji],
    );
  }
  return { success: true };
}

// ---------------------------------------------------------------------------------------------
// Notifications (per admin)
// ---------------------------------------------------------------------------------------------

interface NotificationRow {
  id: string;
  admin_id: string;
  type: string;
  conversation_id: string | null;
  business_id: string | null;
  actor_admin_id: string | null;
  actor_name: string | null;
  title: string;
  body: string | null;
  read_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

/** The CRM's Notification, plus the actor's name and the store, which its page looked up. */
export function notificationDto(r: NotificationRow, contact?: ContactDto) {
  return {
    id: r.id,
    account_id: WACRM_ACCOUNT_ID,
    user_id: r.admin_id,
    type: r.type,
    conversation_id: r.conversation_id ?? undefined,
    contact_id: r.business_id ?? undefined,
    actor_user_id: r.actor_admin_id ?? undefined,
    actor_name: r.actor_name,
    contact: contact ? { id: contact.id, name: contact.name, phone: contact.phone } : null,
    title: r.title,
    body: r.body ?? undefined,
    read_at: iso(r.read_at) ?? undefined,
    created_at: r.created_at.toISOString(),
    updated_at: r.updated_at.toISOString(),
  };
}

export async function listNotifications(adminId: string) {
  const rows = await many<NotificationRow>(
    `select n.*, a.name as actor_name
       from wacrm_notification n left join admins a on a.id = n.actor_admin_id
      where n.admin_id = $1
      order by n.created_at desc
      limit 100`,
    [adminId],
  );
  const contacts = await contactsByIds([...new Set(rows.map((r) => r.business_id).filter((id): id is string => !!id))]);
  const unread = await one<{ n: number }>(
    'select count(*)::int as n from wacrm_notification where admin_id = $1 and read_at is null',
    [adminId],
  );
  return {
    notifications: rows.map((r) => notificationDto(r, r.business_id ? contacts.get(r.business_id) : undefined)),
    unread: unread?.n ?? 0,
  };
}

/** Marks these (or all) of the admin's notifications read. */
export async function markNotificationsRead(adminId: string, ids?: string[]) {
  const updated = ids?.length
    ? await exec(
        `update wacrm_notification set read_at = now(), updated_at = now()
          where admin_id = $1 and read_at is null and id = any($2::uuid[])`,
        [adminId, ids],
      )
    : await exec('update wacrm_notification set read_at = now(), updated_at = now() where admin_id = $1 and read_at is null', [adminId]);
  return { success: true, updated };
}
