-- =====================================================================
-- TejoTime — 0055_mailcrm_import_file
--
-- MailCRM (docs/mailcrm.md §Leads): a CSV uploaded for a background import is kept here while
-- its `csv_import` job runs. Quickly staged it on local disk; this API's hosts (Railway, Render)
-- wipe the disk on every deploy, which would lose an import mid-way, so the file lives in the
-- database instead and the job resumes from its last committed batch after a restart. The job
-- deletes its file when it finishes; one left behind is swept after 48 hours.
--
-- Same conventions as 0053: mailcrm_ prefix, no triggers, nothing existing touched. Re-runnable.
-- =====================================================================

create table if not exists mailcrm_import_file (
  id          uuid primary key default gen_random_uuid(),
  campaign_id uuid not null references mailcrm_campaign(id) on delete cascade,
  filename    text not null default '',
  size_bytes  integer not null,
  data        bytea not null,
  created_at  timestamptz not null default now()
);

create index if not exists idx_mailcrm_import_file_created on mailcrm_import_file (created_at);
