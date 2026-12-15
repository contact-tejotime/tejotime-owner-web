import type { PoolClient } from 'pg';
import { logger } from '../../../config/logger';
import { one, transaction } from '../../../db/pool';
import { emitMailcrmEvent, type MailcrmEvent } from '../events';
import { recordLeadReply } from '../replies';
import { publishUnibox } from './broker';
import { bodySnippet, extractBouncedRecipient, looksLikeBounce } from './parse';
import { leadByEmail, upsertThread } from './store';

/**
 * One received message, end to end (docs/mailcrm.md §Replies and bounces). Port of Quickly's
 * _process_smtp_inbound_message and the thread lookup in _sync_inbox_smtp:
 *
 *  1. Thread: the In-Reply-To/References of a message we hold (a send or an earlier reply), else of
 *     a campaign send's Message-ID, else the message starts its own thread.
 *  2. A bounce report (mailer-daemon/postmaster with a bounce subject): the lead it names is marked
 *     bounced in every campaign (not if unsubscribed; fix), its sends are dropped, and
 *     `email.bounced` / `lead.status_changed` fire with the real old status (fix). A bounce never
 *     counts as a reply.
 *  3. From a lead (by address, else the one lead+campaign the thread belongs to): the thread is
 *     flagged as an unread lead reply, a reply is recorded per campaign (active → contacted, planned
 *     sends dropped), `lead.replied` fires once per campaign with its id (fix), the Unibox updates
 *     live and the reply hooks run (AI classification, Phase 6).
 *  4. Otherwise a message TO a lead still marks the thread as a lead thread.
 */

type Db = PoolClient;

export interface ParsedMail {
  messageKey: string;
  uid: number | null;
  folder: string;
  rfcMessageId: string;
  inReplyTo: string | null;
  references: string[];
  from: string;
  fromName: string;
  to: string[];
  cc: string[];
  subject: string;
  date: Date;
  text: string;
  html: string | null;
  attachments: { filename: string; contentType: string; size: number; partId: string | null }[];
}

export interface LeadReplyDetected {
  leadId: string;
  leadEmail: string;
  leadName: string;
  campaignIds: string[];
  replyText: string;
  threadId: string;
  threadKey: string;
  mailboxId: string;
}

const replyHooks: ((r: LeadReplyDetected) => Promise<void>)[] = [];
/** Runs after a lead's reply is committed (the AI reply classifier subscribes, docs §AI). */
export function onLeadReplyDetected(hook: (r: LeadReplyDetected) => Promise<void>): void {
  replyHooks.push(hook);
}

export async function unreadLeadThreads(): Promise<number> {
  return Number((await one<{ n: string }>('select count(*) as n from mailcrm_thread where unread_lead_reply'))?.n ?? 0);
}

type Emit = [MailcrmEvent, Record<string, unknown>];

/** The thread a message belongs to: by the ids it answers, then by campaign Message-IDs. */
async function threadKeyFor(db: Db, mailboxId: string, p: ParsedMail): Promise<string> {
  const candidates = [p.inReplyTo, ...p.references].filter((c): c is string => !!c);
  if (candidates.length) {
    const known = await db.query<{ thread_key: string }>(
      `select t.thread_key from mailcrm_message m join mailcrm_thread t on t.id = m.thread_id
        where m.mailbox_id = $1 and m.rfc_message_id = any($2::text[])
        order by m.internal_date desc limit 1`,
      [mailboxId, candidates],
    );
    if (known.rows[0]) return known.rows[0].thread_key;
    const logged = await db.query<{ thread_id: string }>(
      `select thread_id from mailcrm_email_log
        where mailbox_id = $1 and message_id = any($2::text[]) and thread_id is not null limit 1`,
      [mailboxId, candidates],
    );
    if (logged.rows[0]) return logged.rows[0].thread_id;
  }
  if (p.rfcMessageId) {
    const echo = await db.query<{ thread_id: string }>(
      'select thread_id from mailcrm_email_log where mailbox_id = $1 and message_id = $2 and thread_id is not null limit 1',
      [mailboxId, p.rfcMessageId],
    );
    return echo.rows[0]?.thread_id ?? p.rfcMessageId;
  }
  return `imap-${mailboxId}-${p.messageKey}`;
}

/** The one lead+campaign a thread was sent to, when exactly one is. */
async function singlePairForThread(db: Db, threadKey: string): Promise<{ lead_id: string; campaign_id: string } | null> {
  const pairs = (
    await db.query<{ lead_id: string; campaign_id: string }>(
      'select distinct lead_id, campaign_id from mailcrm_email_log where thread_id = $1 limit 2',
      [threadKey],
    )
  ).rows;
  return pairs.length === 1 ? pairs[0]! : null;
}

export interface InboundResult {
  created: boolean;
  threadId: string | null;
  kind: 'duplicate' | 'bounce' | 'lead_reply' | 'message';
}

export async function processInbound(mailbox: { id: string; email: string }, p: ParsedMail): Promise<InboundResult> {
  const events: Emit[] = [];
  let reply: LeadReplyDetected | null = null;
  const result = await transaction(async (db): Promise<InboundResult> => {
    const exists = await db.query('select 1 from mailcrm_message where mailbox_id = $1 and message_key = $2', [mailbox.id, p.messageKey]);
    if (exists.rowCount) return { created: false, threadId: null, kind: 'duplicate' };
    if (p.rfcMessageId) {
      const dup = await db.query('select 1 from mailcrm_message where mailbox_id = $1 and rfc_message_id = $2 limit 1', [mailbox.id, p.rfcMessageId]);
      if (dup.rowCount) return { created: false, threadId: null, kind: 'duplicate' };
    }

    const threadKey = await threadKeyFor(db, mailbox.id, p);
    const threadId = await upsertThread(db, { mailboxId: mailbox.id, threadKey, subject: p.subject, at: p.date });
    const snippet = bodySnippet(p.text, p.html);
    const msg = await db.query<{ id: string }>(
      `insert into mailcrm_message
         (thread_id, mailbox_id, message_key, rfc_message_id, in_reply_to, references_header, direction, from_address, from_name,
          to_addresses, cc_addresses, subject, snippet, body_text, body_html, body_loaded, folder, uid, internal_date)
       values ($1, $2, $3, $4, $5, $6, 'inbound', $7, $8, $9, $10, $11, $12, $13, $14, true, $15, $16, $17)
       returning id`,
      [
        threadId,
        mailbox.id,
        p.messageKey,
        p.rfcMessageId || null,
        p.inReplyTo,
        p.references.join(' ') || null,
        p.from,
        p.fromName,
        p.to,
        p.cc,
        p.subject,
        snippet,
        p.text,
        p.html,
        p.folder,
        p.uid,
        p.date,
      ],
    );
    const messageRowId = msg.rows[0]!.id;
    for (const a of p.attachments.slice(0, 50)) {
      await db.query('insert into mailcrm_attachment (message_id, filename, content_type, size_bytes, part_id) values ($1, $2, $3, $4, $5)', [
        messageRowId,
        a.filename.slice(0, 500),
        a.contentType.slice(0, 200),
        a.size,
        a.partId,
      ]);
    }

    // 2. A bounce report.
    if (looksLikeBounce(p.from, p.subject)) {
      const address = extractBouncedRecipient(p.text, p.html ?? '', snippet);
      const lead = address ? await leadByEmail(db, address) : null;
      if (lead) {
        const rows = (
          await db.query<{ id: string; campaign_id: string; enrollment_status: string }>(
            `select id, campaign_id, enrollment_status from mailcrm_campaign_lead
              where lead_id = $1 and enrollment_status not in ('bounced', 'unsubscribed') for update`,
            [lead.id],
          )
        ).rows;
        if (rows.length) {
          await db.query(`update mailcrm_campaign_lead set enrollment_status = 'bounced', updated_at = now() where id = any($1::uuid[])`, [
            rows.map((r) => r.id),
          ]);
          await db.query('delete from mailcrm_queue_slot where campaign_lead_id = any($1::uuid[])', [rows.map((r) => r.id)]);
          for (const r of rows) {
            const base = { lead_id: lead.id, lead_email: lead.email, campaign_id: r.campaign_id };
            events.push(
              ['email.bounced', { ...base, inbox_id: mailbox.id, error_type: 'bounce', error_message: (snippet || p.subject).slice(0, 300) }],
              ['lead.status_changed', { ...base, old_enrollment_status: r.enrollment_status, new_enrollment_status: 'bounced', reason: `NDR from ${p.from}` }],
            );
          }
          logger.info({ leadId: lead.id, mailboxId: mailbox.id }, 'MailCRM bounce report matched a lead');
        }
      }
      return { created: true, threadId, kind: 'bounce' };
    }

    // 3. A lead's reply.
    let lead = await leadByEmail(db, p.from);
    let campaignIds: string[] | null = null;
    if (!lead) {
      const pair = await singlePairForThread(db, threadKey);
      if (pair) {
        lead = (await db.query<{ id: string; email: string; name: string }>('select id, email, name from mailcrm_lead where id = $1', [pair.lead_id])).rows[0] ?? null;
        if (lead) campaignIds = [pair.campaign_id];
      }
    }
    if (lead) {
      await db.query(
        // needs_reply (0063): stays on after the thread is read, until it is answered or someone says
        // no reply is needed. Only here: a bounce report or other mail never asks for a reply.
        `update mailcrm_thread set is_lead_thread = true, unread_lead_reply = true, needs_reply = true, lead_id = coalesce(lead_id, $2), updated_at = now() where id = $1`,
        [threadId, lead.id],
      );
      if (!campaignIds) {
        campaignIds = (
          await db.query<{ campaign_id: string }>('select distinct campaign_id from mailcrm_email_log where thread_id = $1 and lead_id = $2', [
            threadKey,
            lead.id,
          ])
        ).rows.map((r) => r.campaign_id);
        if (!campaignIds.length) {
          campaignIds = (await db.query<{ campaign_id: string }>('select campaign_id from mailcrm_campaign_lead where lead_id = $1', [lead.id])).rows.map(
            (r) => r.campaign_id,
          );
        }
      }
      await recordLeadReply(db, { leadId: lead.id, campaignIds, threadId: threadKey, replyMessageId: messageRowId, at: p.date });
      for (const campaignId of campaignIds) {
        events.push([
          'lead.replied',
          {
            lead_email: p.from || lead.email,
            lead_id: lead.id,
            lead_name: lead.name,
            campaign_id: campaignId,
            thread_id: threadKey,
            inbox_id: mailbox.id,
            inbox_email: mailbox.email,
            message_id: p.rfcMessageId || p.messageKey,
          },
        ]);
      }
      reply = {
        leadId: lead.id,
        leadEmail: p.from || lead.email,
        leadName: lead.name,
        campaignIds,
        replyText: p.text || p.html || snippet,
        threadId,
        threadKey,
        mailboxId: mailbox.id,
      };
      return { created: true, threadId, kind: 'lead_reply' };
    }

    // 4. Mail to a lead (they were cc'd, or wrote from another address we forwarded).
    for (const to of [...p.to, ...p.cc]) {
      const toLead = await leadByEmail(db, to);
      if (toLead) {
        await db.query('update mailcrm_thread set is_lead_thread = true, lead_id = coalesce(lead_id, $2), updated_at = now() where id = $1', [threadId, toLead.id]);
        break;
      }
    }
    return { created: true, threadId, kind: 'message' };
  });

  for (const [event, data] of events) await emitMailcrmEvent(event, data);
  if (result.created && result.threadId) {
    publishUnibox({ type: 'unibox.thread.updated', threadId: result.threadId, mailboxId: mailbox.id });
  }
  if (reply) {
    const r: LeadReplyDetected = reply;
    publishUnibox({ type: 'unibox.notification', reason: 'lead_reply', threadId: r.threadId, mailboxId: mailbox.id, leadId: r.leadId, leadEmail: r.leadEmail });
    publishUnibox({ type: 'unibox.notification.count', count: await unreadLeadThreads() });
    for (const hook of replyHooks) await hook(r).catch((err) => logger.warn({ err }, 'MailCRM reply hook failed'));
  }
  return result;
}
