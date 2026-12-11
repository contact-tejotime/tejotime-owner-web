import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import { transaction } from '../../../db/pool';
import { onCampaignMailSent } from '../send-worker';
import { publishUnibox } from './broker';
import { bodySnippet, stripHtmlTags } from './parse';

/**
 * The Unibox mirror (docs/mailcrm.md §Unibox): `mailcrm_thread` and `mailcrm_message`, one copy of
 * every conversation a mailbox has. Inbound mail arrives through the IMAP sync (unibox/sync.ts);
 * what MailCRM sends (campaign steps, Unibox replies) is written here the moment it is sent, as
 * `local-{sha1}` rows, because the sync reads INBOX only and never sees the Sent folder. Port of
 * Quickly's _upsert_smtp_thread / upsert_sent_smtp_message.
 */

type Db = PoolClient;

export interface ThreadUpsert {
  mailboxId: string;
  threadKey: string;
  subject?: string;
  at: Date;
  leadId?: string | null;
  isLeadThread?: boolean;
  unreadLeadReply?: boolean;
}

/** Create or update a thread; returns its id. Its time only moves forward, its subject only fills in. */
export async function upsertThread(db: Db, t: ThreadUpsert): Promise<string> {
  const r = await db.query<{ id: string }>(
    `insert into mailcrm_thread (mailbox_id, thread_key, subject, lead_id, is_lead_thread, unread_lead_reply, last_message_at)
     values ($1, $2, $3, $4, $5, $6, $7)
     on conflict (mailbox_id, thread_key) do update set
       subject = case when excluded.subject <> '' then excluded.subject else mailcrm_thread.subject end,
       lead_id = coalesce(mailcrm_thread.lead_id, excluded.lead_id),
       is_lead_thread = mailcrm_thread.is_lead_thread or excluded.is_lead_thread,
       unread_lead_reply = mailcrm_thread.unread_lead_reply or excluded.unread_lead_reply,
       last_message_at = greatest(mailcrm_thread.last_message_at, excluded.last_message_at),
       updated_at = now()
     returning id`,
    [t.mailboxId, t.threadKey, t.subject ?? '', t.leadId ?? null, !!t.isLeadThread, !!t.unreadLeadReply, t.at],
  );
  return r.rows[0]!.id;
}

/** The lead with this address, if any (addresses are stored lower-cased). */
export async function leadByEmail(db: Db, email: string): Promise<{ id: string; email: string; name: string } | null> {
  if (!email) return null;
  return (await db.query<{ id: string; email: string; name: string }>('select id, email, name from mailcrm_lead where email = $1', [email.toLowerCase()]))
    .rows[0] ?? null;
}

export interface SentMirror {
  mailboxId: string;
  mailboxEmail: string;
  threadKey: string;
  rfcMessageId: string;
  inReplyTo?: string | null;
  references?: string[];
  subject: string;
  to: string;
  body: string;
  isHtml: boolean;
  at: Date;
}

/** Monotonic per process, so two sends in the same millisecond still sort in send order. */
let lastAt = 0;
function monotonic(at: Date): Date {
  const t = Math.max(at.getTime(), lastAt + 1);
  lastAt = t;
  return new Date(t);
}

/** Store a message MailCRM just sent (Quickly's upsert_sent_smtp_message); returns the thread id. */
export async function mirrorSent(db: Db, m: SentMirror): Promise<{ threadId: string; created: boolean }> {
  const key = `local-${createHash('sha1').update(m.rfcMessageId || `${m.mailboxId}|${m.at.toISOString()}`).digest('hex').slice(0, 24)}`;
  const at = monotonic(m.at);
  const to = m.to.toLowerCase();
  const lead = await leadByEmail(db, to);
  const threadId = await upsertThread(db, {
    mailboxId: m.mailboxId,
    threadKey: m.threadKey,
    subject: m.subject,
    at,
    leadId: lead?.id ?? null,
    isLeadThread: !!lead,
  });
  const bodyHtml = m.isHtml ? m.body : null;
  const bodyText = m.isHtml ? stripHtmlTags(m.body).trim() : m.body;
  const ins = await db.query(
    `insert into mailcrm_message
       (thread_id, mailbox_id, message_key, rfc_message_id, in_reply_to, references_header, direction, from_address,
        to_addresses, subject, snippet, body_text, body_html, body_loaded, folder, internal_date)
     values ($1, $2, $3, $4, $5, $6, 'outbound', $7, $8, $9, $10, $11, $12, true, 'SENT', $13)
     on conflict (mailbox_id, message_key) do nothing`,
    [
      threadId,
      m.mailboxId,
      key,
      m.rfcMessageId || null,
      m.inReplyTo ?? null,
      (m.references ?? []).join(' ') || null,
      m.mailboxEmail.toLowerCase(),
      [to],
      m.subject,
      bodySnippet(bodyText, bodyHtml),
      bodyText,
      bodyHtml,
      at,
    ],
  );
  return { threadId, created: (ins.rowCount ?? 0) > 0 };
}

// Every campaign send appears in the Unibox at once, in its lead's thread.
onCampaignMailSent(async (m) => {
  if (!m.threadId) return;
  const mailbox = await transaction(async (db) => {
    const mb = (await db.query<{ email: string }>('select email from mailcrm_mailbox where id = $1', [m.mailboxId])).rows[0];
    if (!mb) return null;
    const r = await mirrorSent(db, {
      mailboxId: m.mailboxId,
      mailboxEmail: mb.email,
      threadKey: m.threadId!,
      rfcMessageId: m.messageId,
      inReplyTo: m.inReplyTo,
      references: m.references,
      subject: m.subject,
      to: m.leadEmail,
      body: m.body,
      isHtml: m.isHtml,
      at: m.sentAt,
    });
    return r;
  });
  if (mailbox) publishUnibox({ type: 'unibox.thread.updated', threadId: mailbox.threadId, mailboxId: m.mailboxId });
});

