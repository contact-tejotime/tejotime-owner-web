import { many } from '../../db/pool';

/**
 * A lead's timeline (docs/mailcrm.md §Leads): what MailCRM sent it, when it replied, and the mailbox
 * mail that names its address (Unibox replies, mail it sent outside a sequence, mail it was cc'd on),
 * oldest first. Port of Quickly's _fetch_lead_interactions(_batch) and _external_mail_events.
 *
 * Every event carries the Unibox thread it lives in (`uniboxThreadId`), so the lead page can open the
 * conversation. Mailbox mail that is the copy of a logged campaign send is skipped by Message-ID.
 */

export interface Interaction {
  direction: 'outbound' | 'inbound';
  /** `sent` (a campaign step), `sent_external` (a mailbox wrote to the lead), `received`, `reply_marker`. */
  kind: 'sent' | 'sent_external' | 'received' | 'reply_marker';
  /** `mailcrm` for campaign sends, `mailbox` for synced or mirrored mailbox mail. */
  channel?: 'mailcrm' | 'mailbox';
  at: string;
  campaignId?: string;
  campaignName?: string;
  campaignPublicId?: string;
  subject?: string;
  snippet?: string;
  stepPosition?: number;
  mailboxId?: string | null;
  messageId?: string | null;
  /** The provider-level thread key (first Message-ID of the conversation). */
  threadId?: string | null;
  /** The Unibox conversation (`mailcrm_thread.id`), when the mailbox has it. */
  uniboxThreadId?: string | null;
}

/** Above this many leads, matching mailbox mail by address is skipped (Quickly's batch limit). */
export const EXTERNAL_MAIL_MAX_LEADS = 200;
const EXTERNAL_MAIL_CHUNK = 40;
const SNIPPET_MAX = 500;

const bareId = (id: string | null | undefined): string => (id ?? '').trim().replace(/^<|>$/g, '').trim().toLowerCase();

export async function leadInteractions(
  leadIds: string[],
  opts: { externalMail?: boolean } = {},
): Promise<Map<string, Interaction[]>> {
  const out = new Map<string, Interaction[]>(leadIds.map((id) => [id, []]));
  if (leadIds.length === 0) return out;
  const [sent, replies] = await Promise.all([
    many<{
      lead_id: string;
      sent_at: Date;
      campaign_id: string;
      name: string;
      public_id: string;
      subject: string;
      step_position: number;
      mailbox_id: string | null;
      message_id: string;
      thread_id: string | null;
      unibox_thread_id: string | null;
    }>(
      `select e.lead_id, e.sent_at, e.campaign_id, c.name, c.public_id, e.subject, e.step_position, e.mailbox_id,
              e.message_id, e.thread_id, t.id as unibox_thread_id
         from mailcrm_email_log e
         join mailcrm_campaign c on c.id = e.campaign_id
         left join mailcrm_thread t on t.mailbox_id = e.mailbox_id and t.thread_key = e.thread_id
        where e.lead_id = any($1::uuid[]) order by e.sent_at`,
      [leadIds],
    ),
    many<{
      lead_id: string;
      replied_at: Date;
      campaign_id: string;
      name: string;
      public_id: string;
      thread_id: string | null;
      unibox_thread_id: string | null;
      mailbox_id: string | null;
    }>(
      `select r.lead_id, r.replied_at, r.campaign_id, c.name, c.public_id, r.thread_id,
              coalesce(m.thread_id, t.id) as unibox_thread_id, coalesce(m.mailbox_id, t.mailbox_id) as mailbox_id
         from mailcrm_lead_reply r
         join mailcrm_campaign c on c.id = r.campaign_id
         left join mailcrm_message m on m.id = r.message_id
         left join lateral (
           select t.id, t.mailbox_id from mailcrm_thread t where r.message_id is null and t.thread_key = r.thread_id limit 1
         ) t on true
        where r.lead_id = any($1::uuid[]) order by r.replied_at`,
      [leadIds],
    ),
  ]);
  const loggedIds = new Map<string, Set<string>>();
  for (const e of sent) {
    if (e.message_id) {
      const s = loggedIds.get(e.lead_id) ?? new Set<string>();
      s.add(bareId(e.message_id));
      loggedIds.set(e.lead_id, s);
    }
    out.get(e.lead_id)?.push({
      direction: 'outbound',
      kind: 'sent',
      channel: 'mailcrm',
      at: e.sent_at.toISOString(),
      campaignId: e.campaign_id,
      campaignName: e.name,
      campaignPublicId: e.public_id,
      subject: e.subject,
      stepPosition: e.step_position,
      mailboxId: e.mailbox_id,
      messageId: e.message_id,
      threadId: e.thread_id,
      uniboxThreadId: e.unibox_thread_id,
    });
  }
  for (const r of replies) {
    out.get(r.lead_id)?.push({
      direction: 'inbound',
      kind: 'reply_marker',
      at: r.replied_at.toISOString(),
      campaignId: r.campaign_id,
      campaignName: r.name,
      campaignPublicId: r.public_id,
      mailboxId: r.mailbox_id,
      threadId: r.thread_id,
      uniboxThreadId: r.unibox_thread_id,
    });
  }
  if (opts.externalMail ?? leadIds.length <= EXTERNAL_MAIL_MAX_LEADS) {
    await addMailboxMail(leadIds, out, loggedIds);
  }
  // Oldest first; at the same instant the send comes before what answers it.
  for (const list of out.values()) list.sort((a, b) => a.at.localeCompare(b.at) || b.direction.localeCompare(a.direction));
  return out;
}

/** Synced and mirrored mailbox messages whose From, To or Cc is the lead (Quickly's _external_mail_events). */
async function addMailboxMail(leadIds: string[], out: Map<string, Interaction[]>, loggedIds: Map<string, Set<string>>): Promise<void> {
  const leads = await many<{ id: string; email: string }>('select id, lower(email) as email from mailcrm_lead where id = any($1::uuid[])', [leadIds]);
  const byEmail = new Map<string, string[]>();
  for (const l of leads) if (l.email) byEmail.set(l.email, [...(byEmail.get(l.email) ?? []), l.id]);
  const emails = [...byEmail.keys()];
  if (!emails.length) return;
  const mailboxEmails = new Set(
    (await many<{ email: string }>('select lower(email) as email from mailcrm_mailbox')).map((m) => m.email),
  );
  const seen = new Set<string>();
  for (let i = 0; i < emails.length; i += EXTERNAL_MAIL_CHUNK) {
    const chunk = emails.slice(i, i + EXTERNAL_MAIL_CHUNK);
    const rows = await many<{
      id: string;
      thread_id: string;
      thread_key: string;
      mailbox_id: string;
      rfc_message_id: string | null;
      from_address: string;
      to_addresses: string[];
      cc_addresses: string[];
      subject: string;
      snippet: string;
      internal_date: Date;
    }>(
      `select m.id, m.thread_id, t.thread_key, m.mailbox_id, m.rfc_message_id, lower(m.from_address) as from_address,
              m.to_addresses, m.cc_addresses, m.subject, m.snippet, m.internal_date
         from mailcrm_message m join mailcrm_thread t on t.id = m.thread_id
        where lower(m.from_address) = any($1::text[]) or m.to_addresses && $1::text[] or m.cc_addresses && $1::text[]
        order by m.internal_date`,
      [chunk],
    );
    for (const m of rows) {
      const recipients = new Set([...m.to_addresses, ...m.cc_addresses].map((a) => a.toLowerCase()));
      for (const email of chunk) {
        let direction: Interaction['direction'];
        let kind: Interaction['kind'];
        if (m.from_address === email) {
          direction = 'inbound';
          kind = 'received';
        } else if (recipients.has(email)) {
          // A mailbox writing to the lead is a manual send; a third party with the lead in To/Cc is mail for the lead.
          if (mailboxEmails.has(m.from_address)) {
            direction = 'outbound';
            kind = 'sent_external';
          } else {
            direction = 'inbound';
            kind = 'received';
          }
        } else continue;
        const msgId = bareId(m.rfc_message_id);
        for (const leadId of byEmail.get(email) ?? []) {
          if (msgId && loggedIds.get(leadId)?.has(msgId)) continue;
          const key = `${leadId}|${msgId || m.id}`;
          if (seen.has(key)) continue;
          seen.add(key);
          out.get(leadId)?.push({
            direction,
            kind,
            channel: 'mailbox',
            at: m.internal_date.toISOString(),
            mailboxId: m.mailbox_id,
            messageId: m.rfc_message_id,
            threadId: m.thread_key,
            uniboxThreadId: m.thread_id,
            subject: m.subject,
            snippet: (m.snippet ?? '').slice(0, SNIPPET_MAX),
          });
        }
      }
    }
  }
}
