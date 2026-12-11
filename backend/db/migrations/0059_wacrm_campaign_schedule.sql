-- =====================================================================
-- TejoTime — 0059_wacrm_campaign_schedule
--
-- WACRM Campaigns: a date and time for each batch (client, 2026-12-11; docs/wacrm.md §8a).
--
-- 0058 had one switch per campaign: "send the next batch automatically every day at HH:MM". The
-- client asked for a time on each batch instead (by default 10:00, Batch 1 today, or tomorrow once
-- 10:00 has passed, and a day apart after that), editable before and after the campaign is made.
--
--   scheduled_at   when the batch goes by itself. Null = "by hand": it waits for "Send now".
--
-- Batches still go in order: the scheduler (campaignSweep) only ever sends the campaign's NEXT
-- batch, once its time has come. A later batch whose time came first waits for the earlier ones,
-- and a batch sent by hand holds back the batches after it until it is sent.
--
-- The 0058 auto-send columns (auto_send, send_time, last_auto_send_on, auto_batch_id) are retired,
-- not dropped: the API image from before this migration still reads them while a deploy rolls
-- over, and a backend must never be behind its schema. Nothing writes them any more.
--
-- Re-runnable: the backfill only fills a batch that has no time yet.
-- =====================================================================

alter table wacrm_campaign_batch add column if not exists scheduled_at timestamptz;

-- Campaigns made with the old daily auto-send keep sending the same way: each batch not yet started
-- gets the next auto-send day (today if the send time is still to come and today wasn't claimed,
-- else tomorrow), then a day apart, at the campaign's send time in its time zone. A batch already
-- started gets its start time, so what the daily limit held back of it is still topped up.
with c as (
  select id, timezone, send_time,
         case
           when last_auto_send_on >= (now() at time zone timezone)::date
             or (now() at time zone timezone)::time >= send_time
           then (now() at time zone timezone)::date + 1
           else (now() at time zone timezone)::date
         end as first_day
    from wacrm_campaign
   where auto_send and send_time is not null and status in ('draft', 'active', 'paused')
), todo as (
  select cb.id, c.timezone, c.send_time, c.first_day,
         (row_number() over (partition by cb.campaign_id order by cb.batch_no) - 1)::int as k
    from wacrm_campaign_batch cb
    join c on c.id = cb.campaign_id
   where cb.started_at is null and cb.scheduled_at is null
)
update wacrm_campaign_batch x
   set scheduled_at = ((todo.first_day + todo.k) + todo.send_time) at time zone todo.timezone,
       updated_at = now()
  from todo
 where todo.id = x.id;

update wacrm_campaign_batch cb
   set scheduled_at = cb.started_at, updated_at = now()
  from wacrm_campaign c
 where c.id = cb.campaign_id and c.auto_send and cb.started_at is not null and cb.scheduled_at is null
   and cb.completed_at is null;

-- The scheduler's question each minute: which batches' time has come and haven't finished.
create index if not exists idx_wacrm_campaign_batch_due
  on wacrm_campaign_batch (scheduled_at) where scheduled_at is not null and completed_at is null;

comment on column wacrm_campaign_batch.scheduled_at is
  'When the batch goes by itself (0059). Null = by hand ("Send now"). Batches still go in order.';
comment on column wacrm_campaign.auto_send is 'Retired by 0059: each batch has its own scheduled_at.';
comment on column wacrm_campaign.send_time is 'Retired by 0059: each batch has its own scheduled_at.';
comment on column wacrm_campaign.last_auto_send_on is 'Retired by 0059: each batch has its own scheduled_at.';
comment on column wacrm_campaign.auto_batch_id is 'Retired by 0059: each batch has its own scheduled_at.';
comment on column wacrm_campaign.timezone is
  'The zone batch times are written and shown in (0059); a change keeps each unsent batch''s wall-clock time.';
