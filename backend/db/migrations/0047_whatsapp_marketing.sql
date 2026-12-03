-- =====================================================================
-- TejoTime — 0047_whatsapp_marketing
--
-- WhatsApp Messaging (docs/whatsapp-marketing.md): the PLATFORM OWNER sends approved Meta
-- templates to STORES from the admin panel, in background batches, and tracks each message
-- through Meta's webhook. Customers' booking/reminder/review messages are a separate system
-- (`notification`, docs/whatsapp-india.md) and are not touched here.
--
--   * business — five marketing columns, all about the store as a RECIPIENT of our messages:
--       whatsapp_phone       digits; a marketing-only number that overrides phone_full. The store's
--                            own number is its web address and is locked (PHONE_LOCKED), so a wrong
--                            or non-WhatsApp number is corrected here instead.
--       whatsapp_opted_out   the store replied Stop. Never cleared by the code: only the store
--                            asking to hear from us again justifies sending more.
--       whatsapp_invalid     the platform owner marked the number invalid; excluded from sends.
--       whatsapp_interested  the store replied Interested.
--       last_whatsapp_at     when we last sent it a marketing message.
--
--   * whatsapp_batch — one send: a template, who sent it, the filters used, how many recipients.
--     `request_id` makes "Send" idempotent (a double click or a retried request returns the same
--     batch); `test_to` records WHATSAPP_TEST_TO at creation, so a server with a different test
--     number (a laptop pointed at a shared database) never sends another environment's batch.
--
--   * whatsapp_message — one row per store per batch, with the exact template components rendered
--     at creation (the background sender sends what was previewed, even if the config changes),
--     Meta's message id (`wamid`, which the webhook matches on), the status and its timestamps.
--     `resolved_at` closes a failed row once it was retried or its number marked invalid, which
--     is what takes it off the Failed list and the sidebar badge.
--
-- Table names are singular like every other table here. Text plus checks, not enums (see 0042).
-- Re-runnable.
-- =====================================================================

alter table business add column if not exists whatsapp_phone      text;
alter table business add column if not exists whatsapp_opted_out  boolean not null default false;
alter table business add column if not exists whatsapp_invalid    boolean not null default false;
alter table business add column if not exists whatsapp_interested boolean not null default false;
alter table business add column if not exists last_whatsapp_at    timestamptz;

-- Digits with the country code (E.164 without the "+"), like phone_full.
alter table business drop constraint if exists ck_business_whatsapp_phone;
alter table business add constraint ck_business_whatsapp_phone
  check (whatsapp_phone is null or whatsapp_phone ~ '^[0-9]{8,15}$');

create table if not exists whatsapp_batch (
  id            uuid primary key default gen_random_uuid(),
  template_name text not null,
  created_by    uuid references admins(id) on delete set null,
  filters_used  jsonb not null default '{}'::jsonb,
  total         integer not null default 0,
  status        text not null default 'sending',
  retry_of      uuid references whatsapp_batch(id) on delete set null,
  request_id    uuid,
  test_to       text,
  created_at    timestamptz not null default now(),
  finished_at   timestamptz
);

alter table whatsapp_batch drop constraint if exists ck_whatsapp_batch_status;
alter table whatsapp_batch add constraint ck_whatsapp_batch_status
  check (status in ('sending', 'completed', 'cancelled'));

create unique index if not exists uq_whatsapp_batch_request on whatsapp_batch (request_id) where request_id is not null;
create index if not exists idx_whatsapp_batch_created on whatsapp_batch (created_at desc);
create index if not exists idx_whatsapp_batch_sending on whatsapp_batch (created_at) where status = 'sending';

create table if not exists whatsapp_message (
  id            uuid primary key default gen_random_uuid(),
  batch_id      uuid not null references whatsapp_batch(id) on delete cascade,
  business_id   uuid not null references business(id) on delete cascade,
  phone         text not null,
  template_name text not null,
  language      text not null,
  components    jsonb not null default '[]'::jsonb,
  wamid         text,
  status        text not null default 'queued',
  attempts      integer not null default 0,
  error_code    text,
  error_message text,
  reply_text    text,
  sent_at       timestamptz,
  delivered_at  timestamptz,
  read_at       timestamptz,
  failed_at     timestamptz,
  replied_at    timestamptz,
  resolved_at   timestamptz,
  created_at    timestamptz not null default now()
);

alter table whatsapp_message drop constraint if exists ck_whatsapp_message_status;
alter table whatsapp_message add constraint ck_whatsapp_message_status
  check (status in ('queued', 'sending', 'sent', 'delivered', 'read', 'replied', 'failed', 'skipped', 'cancelled'));

-- The webhook names a message only by Meta's id.
create unique index if not exists uq_whatsapp_message_wamid on whatsapp_message (wamid) where wamid is not null;
-- A store's history (store card, "last message" in the store table, the filters).
create index if not exists idx_whatsapp_message_business on whatsapp_message (business_id, created_at desc);
-- A batch's progress and per-store table.
create index if not exists idx_whatsapp_message_batch on whatsapp_message (batch_id, status);
-- The background sender's queue.
create index if not exists idx_whatsapp_message_queued on whatsapp_message (created_at, id) where status = 'queued';
-- The Failed list and the sidebar badge.
create index if not exists idx_whatsapp_message_failed_open on whatsapp_message (failed_at desc)
  where status = 'failed' and resolved_at is null;
-- Matching a typed reply (no context id) to the last message sent to that number.
create index if not exists idx_whatsapp_message_phone on whatsapp_message (phone, created_at desc);
