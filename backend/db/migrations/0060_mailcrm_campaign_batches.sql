-- =====================================================================
-- TejoTime — 0060_mailcrm_campaign_batches
--
-- MailCRM campaigns send in batches, each with its own date and time (owner, 2026-12-14;
-- docs/mailcrm.md §5A.7), like WACRM Campaigns. A 32,824-lead list on one Zoho mailbox made the
-- owner want to choose when each slice of leads opens, instead of every lead being planned the
-- moment the campaign is started.
--
--   mailcrm_campaign.batch_size     leads per batch, 500 by default, editable per campaign.
--   mailcrm_campaign_batch          one row per batch: its number, its time (scheduled_at; null =
--                                   Manual, it waits for "Send now"), and when it was released.
--   mailcrm_campaign_lead.batch_id  the lead's batch. Null = released (rows from before this
--                                   migration, and rows the image before it writes during a deploy).
--   mailcrm_campaign_lead.seq       the order leads were added in (a file's row order). enrolled_at
--                                   ties across a whole import and id is a random uuid, so there
--                                   was nothing to cut batches from. A plain sequence default, not
--                                   an identity column: backups reset `nextval(` columns after a
--                                   restore (backup.ts `serial`), and an identity has no default.
--
-- A batch's leads are planned (get queue slots) only once it is released: by its time, or by
-- "Send now". The planner's one lead query (queue/planner.ts schedulableIn) reads that, so nothing
-- else changes for the sender.
--
-- Every campaign that already has leads gets a Batch 1 holding all of them, already released
-- ('existing'), so it goes on exactly as before.
--
-- Re-runnable: every step checks what is there first.
-- =====================================================================

alter table mailcrm_campaign add column if not exists batch_size integer not null default 500;
alter table mailcrm_campaign drop constraint if exists ck_mailcrm_campaign_batch_size;
alter table mailcrm_campaign add constraint ck_mailcrm_campaign_batch_size check (batch_size between 1 and 10000);

create table if not exists mailcrm_campaign_batch (
  id           uuid primary key default gen_random_uuid(),
  campaign_id  uuid not null references mailcrm_campaign(id) on delete cascade,
  batch_no     integer not null check (batch_no > 0),
  -- null = Manual: never released by the clock, only by "Send now".
  scheduled_at timestamptz,
  released_at  timestamptz,
  released_by  text check (released_by in ('time', 'manual', 'existing')),
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  -- Deferrable so renumbering after an empty batch is removed (2, 4 → 2, 3) is one statement:
  -- checked per row, shifting numbers down would collide with the row not yet moved.
  constraint uq_mailcrm_campaign_batch_no unique (campaign_id, batch_no) deferrable initially immediate
);

-- The release sweep's question each minute: which batches' time has come and aren't released yet.
create index if not exists idx_mailcrm_campaign_batch_due
  on mailcrm_campaign_batch (scheduled_at) where released_at is null and scheduled_at is not null;

alter table mailcrm_campaign_lead
  add column if not exists batch_id uuid references mailcrm_campaign_batch(id) on delete set null;
create index if not exists idx_mailcrm_campaign_lead_batch on mailcrm_campaign_lead (campaign_id, batch_id);

-- seq: added, filled in the order leads were enrolled, then given its sequence. Only on the first
-- run: a re-run must not renumber leads added since in a file's order.
do $$
begin
  if not exists (
    select 1 from information_schema.columns
     where table_schema = current_schema() and table_name = 'mailcrm_campaign_lead' and column_name = 'seq'
  ) then
    alter table mailcrm_campaign_lead add column seq bigint;
    update mailcrm_campaign_lead cl set seq = o.rn
      from (select id, row_number() over (order by enrolled_at, id) as rn from mailcrm_campaign_lead) o
     where o.id = cl.id;
    create sequence if not exists mailcrm_campaign_lead_seq_seq owned by mailcrm_campaign_lead.seq;
    perform setval('mailcrm_campaign_lead_seq_seq', coalesce((select max(seq) from mailcrm_campaign_lead), 0) + 1, false);
    alter table mailcrm_campaign_lead alter column seq set default nextval('mailcrm_campaign_lead_seq_seq');
    alter table mailcrm_campaign_lead alter column seq set not null;
  end if;
end $$;

create index if not exists idx_mailcrm_campaign_lead_seq on mailcrm_campaign_lead (campaign_id, seq);

-- Batch 1, released, for each campaign with leads and no batches yet; then its leads into it.
insert into mailcrm_campaign_batch (campaign_id, batch_no, scheduled_at, released_at, released_by)
select c.id, 1, null, now(), 'existing'
  from mailcrm_campaign c
 where exists (select 1 from mailcrm_campaign_lead cl where cl.campaign_id = c.id)
   and not exists (select 1 from mailcrm_campaign_batch b where b.campaign_id = c.id);

update mailcrm_campaign_lead cl
   set batch_id = b.id
  from mailcrm_campaign_batch b
 where b.campaign_id = cl.campaign_id and b.released_by = 'existing' and b.batch_no = 1
   and cl.batch_id is null;
