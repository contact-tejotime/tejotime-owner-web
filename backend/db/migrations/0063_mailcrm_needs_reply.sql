-- MailCRM Inbox: "Needs reply" (docs/mailcrm.md §5B.3, TSB-24, 2026-12-15). Re-runnable.
--
-- Why: opening a lead's reply clears its unread dot (`unread_lead_reply`), so a reply someone read but
-- nobody answered sank among the read threads. `needs_reply` stays on until the reply is answered
-- from the Inbox or someone says no reply is needed.
--
-- Set by a lead's reply (unibox/inbound.ts, never a bounce report or other mail); cleared by a reply
-- sent from the Inbox (sendFromUnibox; a campaign's own sends don't count) and by "No reply needed"
-- (POST /unibox/threads/:id/needs-reply). A reply sent from Zoho's own webmail is not seen (only
-- INBOX is read), so that thread waits for "No reply needed".
alter table mailcrm_thread add column if not exists needs_reply boolean not null default false;

create index if not exists idx_mailcrm_thread_needs_reply on mailcrm_thread (last_message_at desc) where needs_reply;

-- Threads from before: a lead thread whose newest message from the lead's own address has no message
-- of ours after it. Only once, while nothing is flagged yet, so a re-run never undoes "No reply needed".
update mailcrm_thread t
   set needs_reply = true
 where t.is_lead_thread
   and not exists (select 1 from mailcrm_thread x where x.needs_reply)
   and exists (
     select 1
       from mailcrm_message m
       join mailcrm_lead l on l.id = t.lead_id
      where m.thread_id = t.id
        and m.direction = 'inbound'
        and lower(m.from_address) = lower(l.email)
        and not exists (
          select 1 from mailcrm_message o
           where o.thread_id = t.id and o.direction = 'outbound' and o.internal_date > m.internal_date
        )
   );
