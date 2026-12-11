-- MailCRM: Beacon tracking relays (docs/mailcrm.md §Tracking domains).
--
-- A Beacon numbers the mailboxes connected to it (Quickly's inbox ids are integers, and the relay's
-- connect, register, disconnect and ingest calls carry that number), while ours are uuids. Each
-- mailbox gets a stable number of its own for those calls. The sequence belongs to the column, so a
-- backup restore moves it past the restored numbers like any other serial column.

create sequence if not exists mailcrm_beacon_inbox_seq;

alter table mailcrm_mailbox
  add column if not exists beacon_inbox_id bigint not null default nextval('mailcrm_beacon_inbox_seq');

alter sequence mailcrm_beacon_inbox_seq owned by mailcrm_mailbox.beacon_inbox_id;

create unique index if not exists uq_mailcrm_mailbox_beacon_inbox on mailcrm_mailbox (beacon_inbox_id);

-- Hostnames being verified are looked up by expiry when the pending list is swept.
create index if not exists idx_mailcrm_tracking_domain_pending_expiry on mailcrm_tracking_domain_pending (expires_at);
