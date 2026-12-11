-- =====================================================================
-- TejoTime — 0058_wacrm_campaigns
--
-- WACRM Campaigns (docs/wacrm.md "Campaigns", 2026-12-11): one approved template to many stores,
-- split into batches of N and sent a batch at a time, by hand or automatically once a day, so a
-- sender's daily limit (WHATSAPP_DAILY_CAP) is never blown in one go.
--
-- A campaign does NOT have a sending path of its own. Each time a batch (or part of one) is sent,
-- the campaign writes an ordinary `whatsapp_batch` with source = 'wacrm_campaign' and its
-- `whatsapp_message` rows, exactly as a broadcast does. So the same background sender sends it
-- (~1 a second, never twice), the same webhook moves its statuses by wamid, and Stop / Interested
-- replies land on the same rows. A recipient points at its current message (`message_id`); the
-- wamid, the sent / delivered / read / replied / failed times, the error and the reply are read
-- from there, never copied, so the webhook needs no fourth consumer and the two can't drift.
--
-- Broadcasts, the WACRM dashboard and WhatsApp Messaging's Failed list all filter
-- `whatsapp_batch.source` by equality ('wacrm' / 'messaging'), so campaign sends stay out of them.
--
-- A batch's status (Pending / Scheduled / Sending / Done / Paused) and its planned send time are
-- derived when read (lib/wacrm-campaign.ts), not stored: pausing, or changing the send time, can
-- then never leave a stale schedule behind.
--
-- Re-runnable.
-- =====================================================================

create table if not exists wacrm_campaign (
  id                    uuid primary key default gen_random_uuid(),
  name                  text not null,
  -- The template as chosen. The name and language are kept so a campaign still reads after its
  -- template row is deleted; the category is frozen because Meta prices by it and it can change.
  template_id           uuid references wacrm_template(id) on delete set null,
  template_name         text not null,
  template_language     text not null,
  template_category     text,
  variables             jsonb not null default '{}'::jsonb,
  -- What the wizard gave for a media header (our own /api/wacrm/media/ path or a public link);
  -- uploaded to Meta again for each send, because Meta's media ids expire.
  header_media_url      text,
  batch_size            integer not null,
  -- Stores in the campaign when it was created (after exclusions).
  total                 integer not null default 0,
  -- Leave out stores that already got THIS template (sent / delivered / read / replied).
  skip_already_received boolean not null default true,
  -- Stores the selection matched but creation left out, by reason ({"opted_out": 10, ...}).
  excluded              jsonb not null default '{}'::jsonb,
  -- "Auto-send next batch every day at HH:MM <timezone>". The day is claimed by setting
  -- last_auto_send_on (the local date) with a conditional UPDATE, so one day starts one batch.
  auto_send             boolean not null default false,
  send_time             time,
  timezone              text not null default 'Asia/Kolkata',
  last_auto_send_on     date,
  status                text not null default 'draft',
  -- Set when a message fails with 131048 (spam rate limit): the page asks to check quality.
  quality_alert_at      timestamptz,
  request_id            text,
  created_by            uuid references admins(id) on delete set null,
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now(),
  completed_at          timestamptz
);

alter table wacrm_campaign drop constraint if exists ck_wacrm_campaign_status;
alter table wacrm_campaign add constraint ck_wacrm_campaign_status
  check (status in ('draft', 'active', 'paused', 'completed', 'cancelled'));
alter table wacrm_campaign drop constraint if exists ck_wacrm_campaign_batch_size;
alter table wacrm_campaign add constraint ck_wacrm_campaign_batch_size check (batch_size between 1 and 5000);
alter table wacrm_campaign drop constraint if exists ck_wacrm_campaign_auto_send;
alter table wacrm_campaign add constraint ck_wacrm_campaign_auto_send check (not auto_send or send_time is not null);

-- The wizard's "Create campaign" sent twice is one campaign.
create unique index if not exists uq_wacrm_campaign_request on wacrm_campaign (request_id) where request_id is not null;
create index if not exists idx_wacrm_campaign_created on wacrm_campaign (created_at desc);
-- The auto-send sweep's candidates.
create index if not exists idx_wacrm_campaign_auto on wacrm_campaign (id) where auto_send and status in ('draft', 'active');

create table if not exists wacrm_campaign_batch (
  id           uuid primary key default gen_random_uuid(),
  campaign_id  uuid not null references wacrm_campaign(id) on delete cascade,
  batch_no     integer not null,
  -- The batch's size when it was made; retries moved in or out change who is in it, not this.
  size         integer not null,
  -- "Create retry batch" appends one of these.
  is_retry     boolean not null default false,
  started_at   timestamptz,
  completed_at timestamptz,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);

create unique index if not exists uq_wacrm_campaign_batch_no on wacrm_campaign_batch (campaign_id, batch_no);

-- The batch the day's auto-send claimed. Meta's limit is a ROLLING 24 hours, so at 10:00 today
-- yesterday's 10:00 batch is still inside it: the sweep sends what fits, then tops this batch up
-- each minute as yesterday's numbers fall out of the window, until it is all sent.
alter table wacrm_campaign add column if not exists auto_batch_id uuid references wacrm_campaign_batch(id) on delete set null;

create table if not exists wacrm_campaign_recipient (
  id          uuid primary key default gen_random_uuid(),
  campaign_id uuid not null references wacrm_campaign(id) on delete cascade,
  batch_id    uuid not null references wacrm_campaign_batch(id) on delete cascade,
  business_id uuid not null references business(id) on delete cascade,
  -- The number it was going to when the campaign was made (each send re-reads the store's own).
  phone       text not null,
  -- The order the stores were split in.
  position    integer not null,
  --   pending        waiting for its batch to be sent
  --   sent           handed to the sender: the status is its message's (message_id)
  --   undeliverable  131026 twice: never sent to again in this campaign
  --   skipped        left out when its batch was sent (opted out, invalid, duplicate... since)
  --   cancelled      the campaign was cancelled before it was sent
  state       text not null default 'pending',
  skip_reason text,
  -- Sends queued for this store in this campaign (a pause un-counts one that never left). At most 3.
  attempts    integer not null default 0,
  -- A retry waiting out Meta's 24 hours (131026 / 131049) is held back by a send until then.
  not_before  timestamptz,
  message_id  uuid references whatsapp_message(id) on delete set null,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

alter table wacrm_campaign_recipient drop constraint if exists ck_wacrm_campaign_recipient_state;
alter table wacrm_campaign_recipient add constraint ck_wacrm_campaign_recipient_state
  check (state in ('pending', 'sent', 'undeliverable', 'skipped', 'cancelled'));
alter table wacrm_campaign_recipient drop constraint if exists ck_wacrm_campaign_recipient_attempts;
alter table wacrm_campaign_recipient add constraint ck_wacrm_campaign_recipient_attempts check (attempts between 0 and 3);

-- One row per store per campaign: a store is in exactly one batch, never two.
create unique index if not exists uq_wacrm_campaign_recipient on wacrm_campaign_recipient (campaign_id, business_id);
create index if not exists idx_wacrm_campaign_recipient_state on wacrm_campaign_recipient (campaign_id, state);
create index if not exists idx_wacrm_campaign_recipient_batch on wacrm_campaign_recipient (batch_id, position);
create index if not exists idx_wacrm_campaign_recipient_message on wacrm_campaign_recipient (message_id) where message_id is not null;

-- Each send of a campaign is a WhatsApp Messaging batch of its own kind.
alter table whatsapp_batch drop constraint if exists ck_whatsapp_batch_source;
alter table whatsapp_batch add constraint ck_whatsapp_batch_source check (source in ('messaging', 'wacrm', 'wacrm_campaign'));
alter table whatsapp_batch add column if not exists campaign_id uuid references wacrm_campaign(id) on delete set null;
create index if not exists idx_whatsapp_batch_campaign on whatsapp_batch (campaign_id) where campaign_id is not null;

-- The daily-cap count: unique numbers sent a template in the last 24 hours.
create index if not exists idx_whatsapp_message_sent_at on whatsapp_message (sent_at) where sent_at is not null;

comment on table wacrm_campaign is
  'A WACRM campaign: one template to many stores, sent in batches (docs/wacrm.md "Campaigns").';
comment on table wacrm_campaign_recipient is
  'One store in a campaign. Its delivery status is its current whatsapp_message''s (message_id).';
