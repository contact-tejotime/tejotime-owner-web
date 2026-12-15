import { many, one, transaction } from '../../../db/pool';
import { Errors } from '../../../domain/errors';
import { sendFromMailbox } from '../transport';
import { publishUnibox } from './broker';
import { unreadLeadThreads } from './inbound';
import { referenceIds, stripHtmlTags } from './parse';
import { mirrorSent } from './store';

/**
 * The Unibox (docs/mailcrm.md §5B.3): every mailbox's conversations in one list, the thread view
 * and replying. Port of Quickly's list_unibox_conversations, get_thread_messages, mark_thread_read
 * and POST /api/unibox/send, for Zoho mailboxes (IMAP-synced, `mailcrm_thread`).
 *
 * A thread's lead status is the enrollment of the FIRST campaign email sent in it (Quickly's
 * mapping), so the list can be filtered by enrollment status, interest, or "replied".
 */

const THREAD_LIMIT = 200;

export const LEAD_STATUS_FILTERS = [
  'active',
  'contacted',
  'completed',
  'bounced',
  'unsubscribed',
  'wrong_person',
  'needs_custom_email',
  'replied',
  'interested',
  'not_interested',
  'out_of_office',
  'auto_reply',
] as const;
export type LeadStatusFilter = (typeof LEAD_STATUS_FILTERS)[number];
const INTERESTS = new Set(['interested', 'not_interested', 'out_of_office', 'auto_reply']);

export interface UniboxItem {
  threadId: string;
  mailboxId: string;
  mailboxEmail: string;
  subject: string;
  lastMessageSnippet: string;
  lastFrom: string;
  timestamp: string | null;
  isLeadThread: boolean;
  unreadLeadReply: boolean;
  /** 0063: a lead's reply nobody has answered yet (read or not). */
  needsReply: boolean;
  leadId: string | null;
  leadEmail: string | null;
  leadName: string | null;
  leadStatus: string | null;
  leadInterest: string | null;
  campaignId: string | null;
}

/** First campaign email of the thread → its enrollment (`mp`), joined per thread `t`. */
const MAPPING_JOIN = `
  left join lateral (
    select e.lead_id, e.campaign_id, cl.enrollment_status, cl.interest_status
      from mailcrm_email_log e
      join mailcrm_campaign_lead cl on cl.lead_id = e.lead_id and cl.campaign_id = e.campaign_id
     where e.thread_id = t.thread_key
     order by e.sent_at, e.id limit 1
  ) mp on true`;

function statusCondition(status: LeadStatusFilter | undefined, params: unknown[]): string {
  if (!status) return '';
  if (status === 'replied') {
    return 'and exists (select 1 from mailcrm_lead_reply r where r.lead_id = mp.lead_id and r.campaign_id = mp.campaign_id)';
  }
  params.push(status);
  return INTERESTS.has(status) ? `and mp.interest_status = $${params.length}` : `and mp.enrollment_status = $${params.length}`;
}

/** "Needs reply" (0063): a lead thread whose reply nobody has answered or set aside. */
const NEEDS_REPLY = 't.is_lead_thread and t.needs_reply';

/** How many lead replies wait for an answer: the Inbox's "Needs reply" pill, whatever else is filtered. */
export async function needsReplyCount(): Promise<number> {
  return Number((await one<{ n: string }>(`select count(*) as n from mailcrm_thread t where ${NEEDS_REPLY}`))?.n ?? 0);
}

export async function listConversations(q: {
  page: number;
  pageSize: number;
  leadsOnly: boolean;
  leadStatus?: LeadStatusFilter;
  /** Only the lead replies waiting for an answer (0063). */
  needsReply?: boolean;
}): Promise<{ items: UniboxItem[]; page: number; pageSize: number; total: number; needsReplyCount: number }> {
  const params: unknown[] = [];
  const where = `where true ${q.leadsOnly ? 'and t.is_lead_thread' : ''} ${q.needsReply ? `and ${NEEDS_REPLY}` : ''} ${statusCondition(q.leadStatus, params)}`;
  const total = Number(
    (await one<{ n: string }>(`select count(*) as n from mailcrm_thread t ${MAPPING_JOIN} ${where}`, params))?.n ?? 0,
  );
  const rows = await many<{
    id: string;
    mailbox_id: string;
    mailbox_email: string;
    subject: string;
    is_lead_thread: boolean;
    unread_lead_reply: boolean;
    needs_reply: boolean;
    last_message_at: Date | null;
    lead_id: string | null;
    lead_email: string | null;
    lead_name: string | null;
    enrollment_status: string | null;
    interest_status: string | null;
    campaign_id: string | null;
    snippet: string | null;
    last_from: string | null;
  }>(
    `select t.id, t.mailbox_id, mb.email as mailbox_email, t.subject, t.is_lead_thread, t.unread_lead_reply,
            (${NEEDS_REPLY}) as needs_reply, t.last_message_at,
            l.id as lead_id, l.email as lead_email, l.name as lead_name, mp.enrollment_status, mp.interest_status, mp.campaign_id,
            lm.snippet, lm.from_address as last_from
       from mailcrm_thread t
       join mailcrm_mailbox mb on mb.id = t.mailbox_id
       ${MAPPING_JOIN}
       left join mailcrm_lead l on l.id = coalesce(mp.lead_id, t.lead_id)
       left join lateral (
         select m.snippet, m.from_address from mailcrm_message m where m.thread_id = t.id order by m.internal_date desc limit 1
       ) lm on true
       ${where}
      order by t.unread_lead_reply desc, t.last_message_at desc nulls last, t.id
      limit $${params.length + 1} offset $${params.length + 2}`,
    [...params, q.pageSize, (q.page - 1) * q.pageSize],
  );
  return {
    items: rows.map((r) => ({
      threadId: r.id,
      mailboxId: r.mailbox_id,
      mailboxEmail: r.mailbox_email,
      subject: r.subject || '(no subject)',
      lastMessageSnippet: (r.snippet ?? '').slice(0, 200),
      lastFrom: r.last_from ?? '',
      timestamp: r.last_message_at ? new Date(r.last_message_at).toISOString() : null,
      isLeadThread: r.is_lead_thread,
      unreadLeadReply: r.unread_lead_reply,
      needsReply: r.needs_reply,
      leadId: r.lead_id,
      leadEmail: r.lead_email,
      leadName: r.lead_name,
      leadStatus: r.enrollment_status,
      leadInterest: r.interest_status,
      campaignId: r.campaign_id,
    })),
    page: q.page,
    pageSize: q.pageSize,
    total,
    needsReplyCount: await needsReplyCount(),
  };
}

export interface ThreadMessage {
  id: string;
  direction: 'outbound' | 'inbound';
  from: string;
  fromName: string;
  to: string[];
  cc: string[];
  subject: string;
  snippet: string;
  bodyText: string | null;
  bodyHtml: string | null;
  timestamp: string;
  rfcMessageId: string | null;
  attachments: { filename: string; contentType: string; size: number }[];
}

export interface ThreadView {
  threadId: string;
  mailboxId: string;
  mailboxEmail: string;
  subject: string;
  lastMessageTimestamp: string | null;
  unreadLeadReply: boolean;
  /** 0063: a lead's reply nobody has answered yet. */
  needsReply: boolean;
  lead: { id: string; email: string; name: string; status: string | null; interest: string | null; campaignId: string | null } | null;
  messages: ThreadMessage[];
  hasMore: boolean;
}

export async function getThread(threadId: string): Promise<ThreadView> {
  const t = await one<{
    id: string;
    mailbox_id: string;
    mailbox_email: string;
    subject: string;
    last_message_at: Date | null;
    unread_lead_reply: boolean;
    needs_reply: boolean;
    lead_id: string | null;
    lead_email: string | null;
    lead_name: string | null;
    enrollment_status: string | null;
    interest_status: string | null;
    campaign_id: string | null;
  }>(
    `select t.id, t.mailbox_id, mb.email as mailbox_email, t.subject, t.last_message_at, t.unread_lead_reply,
            (${NEEDS_REPLY}) as needs_reply, l.id as lead_id, l.email as lead_email, l.name as lead_name, mp.enrollment_status, mp.interest_status, mp.campaign_id
       from mailcrm_thread t join mailcrm_mailbox mb on mb.id = t.mailbox_id
       ${MAPPING_JOIN}
       left join mailcrm_lead l on l.id = coalesce(mp.lead_id, t.lead_id)
      where t.id = $1`,
    [threadId],
  );
  if (!t) throw Errors.notFound('Thread not found');
  const rows = await many<{
    id: string;
    direction: 'outbound' | 'inbound';
    from_address: string;
    from_name: string;
    to_addresses: string[];
    cc_addresses: string[];
    subject: string;
    snippet: string;
    body_text: string | null;
    body_html: string | null;
    internal_date: Date;
    rfc_message_id: string | null;
  }>(
    `select id, direction, from_address, from_name, to_addresses, cc_addresses, subject, snippet, body_text, body_html, internal_date, rfc_message_id
       from mailcrm_message where thread_id = $1 order by internal_date desc, created_at desc limit $2`,
    [threadId, THREAD_LIMIT + 1],
  );
  const hasMore = rows.length > THREAD_LIMIT;
  const page = rows.slice(0, THREAD_LIMIT).reverse();
  const attachments = page.length
    ? await many<{ message_id: string; filename: string; content_type: string; size_bytes: number }>(
        'select message_id, filename, content_type, size_bytes from mailcrm_attachment where message_id = any($1::uuid[]) order by created_at',
        [page.map((m) => m.id)],
      )
    : [];
  return {
    threadId: t.id,
    mailboxId: t.mailbox_id,
    mailboxEmail: t.mailbox_email,
    subject: t.subject || page.find((m) => m.subject)?.subject || '(no subject)',
    lastMessageTimestamp: t.last_message_at ? new Date(t.last_message_at).toISOString() : null,
    unreadLeadReply: t.unread_lead_reply,
    needsReply: t.needs_reply,
    lead: t.lead_id
      ? { id: t.lead_id, email: t.lead_email!, name: t.lead_name ?? '', status: t.enrollment_status, interest: t.interest_status, campaignId: t.campaign_id }
      : null,
    messages: page.map((m) => ({
      id: m.id,
      direction: m.direction,
      from: m.from_address,
      fromName: m.from_name,
      to: m.to_addresses,
      cc: m.cc_addresses,
      subject: m.subject,
      snippet: m.snippet,
      bodyText: m.body_text,
      bodyHtml: m.body_html,
      timestamp: new Date(m.internal_date).toISOString(),
      rfcMessageId: m.rfc_message_id,
      attachments: attachments
        .filter((a) => a.message_id === m.id)
        .map((a) => ({ filename: a.filename, contentType: a.content_type, size: a.size_bytes })),
    })),
    hasMore,
  };
}

export async function markThreadRead(threadId: string): Promise<{ ok: true; threadId: string }> {
  const r = await one<{ was_unread: boolean }>(
    `update mailcrm_thread t set unread_lead_reply = false, updated_at = now()
       from (select id, unread_lead_reply as was_unread from mailcrm_thread where id = $1) old
      where t.id = old.id returning old.was_unread`,
    [threadId],
  );
  if (!r) throw Errors.notFound('Thread not found');
  if (r.was_unread) publishUnibox({ type: 'unibox.notification.count', count: await unreadLeadThreads() });
  return { ok: true, threadId };
}

/**
 * "No reply needed" (false) and its Undo (true), docs/mailcrm.md §5B.3. Only a lead's conversation
 * can wait for a reply: other mail never does.
 */
export async function setNeedsReply(threadId: string, needsReply: boolean): Promise<{ ok: true; threadId: string; needsReply: boolean; needsReplyCount: number }> {
  const t = await one<{ is_lead_thread: boolean; mailbox_id: string }>('select is_lead_thread, mailbox_id from mailcrm_thread where id = $1', [threadId]);
  if (!t) throw Errors.notFound('Thread not found');
  if (!t.is_lead_thread) throw Errors.validation('Only a lead’s conversation can need a reply');
  await one('update mailcrm_thread set needs_reply = $2, updated_at = now() where id = $1 and needs_reply <> $2 returning id', [threadId, needsReply]);
  publishUnibox({ type: 'unibox.thread.updated', threadId, mailboxId: t.mailbox_id });
  return { ok: true, threadId, needsReply, needsReplyCount: await needsReplyCount() };
}

export interface SendInput {
  mailboxId: string;
  toEmail: string;
  subject: string;
  body: string;
  isHtml: boolean;
  threadId?: string | null;
  inReplyTo?: string | null;
  references?: string | null;
}

/** Reply (or write) from a mailbox; the message goes into the thread at once. */
export async function sendFromUnibox(input: SendInput): Promise<{ ok: true; threadId: string; messageId: string }> {
  const mailbox = await one<{ id: string; email: string; display_name: string }>('select id, email, display_name from mailcrm_mailbox where id = $1', [
    input.mailboxId,
  ]);
  if (!mailbox) throw Errors.notFound('Mailbox not found');
  let threadKey: string | null = null;
  let inReplyTo = input.inReplyTo?.trim() || null;
  let references = referenceIds(input.references ?? '');
  if (input.threadId) {
    const t = await one<{ thread_key: string; mailbox_id: string }>('select thread_key, mailbox_id from mailcrm_thread where id = $1', [input.threadId]);
    if (!t) throw Errors.notFound('Thread not found');
    if (t.mailbox_id !== mailbox.id) throw Errors.validation('This conversation belongs to another mailbox');
    threadKey = t.thread_key;
    if (!inReplyTo) {
      // Answer the newest message we can name, and carry its chain (Quickly kept only its id).
      const latest = await one<{ rfc_message_id: string; references_header: string | null }>(
        `select rfc_message_id, references_header from mailcrm_message
          where thread_id = $1 and rfc_message_id is not null order by internal_date desc limit 1`,
        [input.threadId],
      );
      if (latest) {
        inReplyTo = latest.rfc_message_id;
        if (!references.length) references = [...new Set([...referenceIds(latest.references_header), latest.rfc_message_id])];
      }
    }
  }
  if (inReplyTo && !references.length) references = [inReplyTo];
  const sent = await sendFromMailbox(mailbox, {
    to: input.toEmail.trim(),
    subject: input.subject,
    ...(input.isHtml ? { html: input.body, text: stripHtmlTags(input.body).trim() } : { text: input.body }),
    inReplyTo,
    references,
  });
  const key = threadKey ?? sent.threadId ?? sent.messageId;
  const { threadId } = await transaction((db) =>
    mirrorSent(db, {
      mailboxId: mailbox.id,
      mailboxEmail: mailbox.email,
      threadKey: key,
      rfcMessageId: sent.messageId,
      inReplyTo,
      references,
      subject: input.subject,
      to: input.toEmail.trim(),
      body: input.body,
      isHtml: input.isHtml,
      at: new Date(),
    }),
  );
  // Answered from the Inbox: no longer waiting (0063). mirrorSent itself leaves it, so a campaign's own
  // follow-up in the thread never counts as an answer.
  await one('update mailcrm_thread set needs_reply = false, updated_at = now() where id = $1 and needs_reply returning id', [threadId]);
  publishUnibox({ type: 'unibox.thread.updated', threadId, mailboxId: mailbox.id });
  return { ok: true, threadId, messageId: sent.messageId };
}
