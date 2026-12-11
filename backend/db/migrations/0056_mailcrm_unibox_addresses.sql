-- =====================================================================
-- TejoTime — 0056_mailcrm_unibox_addresses
--
-- MailCRM (docs/mailcrm.md §Leads): a lead's timeline lists the mailbox mail that names its
-- address in To or Cc as well as From (Quickly's _external_mail_events). These indexes keep that
-- lookup (`to_addresses && $1`) off a full scan of mailcrm_message.
--
-- Same conventions as 0053: mailcrm_ prefix, no triggers, nothing existing touched. Re-runnable.
-- =====================================================================

create index if not exists idx_mailcrm_message_to on mailcrm_message using gin (to_addresses);
create index if not exists idx_mailcrm_message_cc on mailcrm_message using gin (cc_addresses);
