-- =====================================================================
-- TejoTime — 0048_wacrm
--
-- WACRM (docs/wacrm.md): the open-source "CRM Template for WhatsApp" moved into the admin panel,
-- for the PLATFORM OWNER only. Its contacts are TejoTime STORES, so this migration reuses what
-- already exists and adds only what is missing:
--
--   reused, not copied
--     * contacts            → business + its super-owner app_user (read-only, built by a query)
--     * broadcasts and their recipients → whatsapp_batch (source = 'wacrm') + whatsapp_message,
--                             sent by the WhatsApp Messaging background sender with all of its
--                             safety rules (test number, opt-outs, forward-only statuses)
--     * WhatsApp credentials → env (one sender, one token, one webhook)
--     * people              → admins (platform owners)
--
--   new (all prefixed wacrm_, because `notification`, `whatsapp_message` and `customer` already
--   mean something else here)
--     * settings, presence, tags + store tags, custom fields + values, notes
--     * the inbox: conversation (one per store), message, reaction, pending status buffer
--     * notifications for admins, templates synced from Meta, quick replies
--     * pipelines, stages, deals
--
-- There are no triggers: TejoTime keeps behaviour in service code, so `updated_at` is set
-- explicitly by every write — the admin panel polls on it (docs/wacrm.md "Live updates").
-- Deal values are integer minor units like every other amount in this schema.
-- Automations, flows and AI come in later migrations (phases 2 and 3).
--
-- Text plus checks, not enums (see 0042). Nothing existing is dropped or renamed. Re-runnable.
-- =====================================================================

-- ---- Settings (was the CRM's `accounts` row) ------------------------------------------------------

create table if not exists wacrm_settings (
  id                   boolean primary key default true,
  default_currency     text not null default 'INR',
  reply_target_minutes integer not null default 5,
  updated_at           timestamptz not null default now()
);

alter table wacrm_settings drop constraint if exists ck_wacrm_settings_single;
alter table wacrm_settings add constraint ck_wacrm_settings_single check (id);
alter table wacrm_settings drop constraint if exists ck_wacrm_settings_currency;
alter table wacrm_settings add constraint ck_wacrm_settings_currency check (default_currency ~ '^[A-Z]{3}$');
alter table wacrm_settings drop constraint if exists ck_wacrm_settings_reply_target;
alter table wacrm_settings add constraint ck_wacrm_settings_reply_target
  check (reply_target_minutes between 1 and 1440);

insert into wacrm_settings (id) values (true) on conflict (id) do nothing;

-- ---- Presence (which owner admins have WACRM open) ------------------------------------------------

create table if not exists wacrm_presence (
  admin_id     uuid primary key references admins(id) on delete cascade,
  status       text not null default 'online',
  last_seen_at timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);

alter table wacrm_presence drop constraint if exists ck_wacrm_presence_status;
alter table wacrm_presence add constraint ck_wacrm_presence_status check (status in ('online', 'away'));

-- ---- Tags, custom fields and notes about a store -------------------------------------------------

create table if not exists wacrm_tag (
  id         uuid primary key default gen_random_uuid(),
  name       text not null,
  color      text not null default '#6366f1',
  created_by uuid references admins(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create unique index if not exists uq_wacrm_tag_name on wacrm_tag (lower(name));

create table if not exists wacrm_business_tag (
  id          uuid primary key default gen_random_uuid(),
  business_id uuid not null references business(id) on delete cascade,
  tag_id      uuid not null references wacrm_tag(id) on delete cascade,
  created_at  timestamptz not null default now()
);

create unique index if not exists uq_wacrm_business_tag on wacrm_business_tag (business_id, tag_id);
create index if not exists idx_wacrm_business_tag_tag on wacrm_business_tag (tag_id);

create table if not exists wacrm_custom_field (
  id            uuid primary key default gen_random_uuid(),
  field_name    text not null,
  field_type    text not null default 'text',
  field_options jsonb,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);

create unique index if not exists uq_wacrm_custom_field_name on wacrm_custom_field (lower(field_name));

create table if not exists wacrm_custom_value (
  id              uuid primary key default gen_random_uuid(),
  business_id     uuid not null references business(id) on delete cascade,
  custom_field_id uuid not null references wacrm_custom_field(id) on delete cascade,
  value           text,
  updated_at      timestamptz not null default now()
);

create unique index if not exists uq_wacrm_custom_value on wacrm_custom_value (business_id, custom_field_id);
-- The broadcast audience "custom field is / contains" filter.
create index if not exists idx_wacrm_custom_value_field on wacrm_custom_value (custom_field_id, value);

create table if not exists wacrm_note (
  id          uuid primary key default gen_random_uuid(),
  business_id uuid not null references business(id) on delete cascade,
  admin_id    uuid references admins(id) on delete set null,
  note_text   text not null,
  created_at  timestamptz not null default now()
);

create index if not exists idx_wacrm_note_business on wacrm_note (business_id, created_at desc);

-- ---- Inbox ---------------------------------------------------------------------------------------

-- One conversation per store, like the CRM's unique (account, contact).
create table if not exists wacrm_conversation (
  id                uuid primary key default gen_random_uuid(),
  business_id       uuid not null references business(id) on delete cascade,
  status            text not null default 'open',
  assigned_admin_id uuid references admins(id) on delete set null,
  last_message_text text,
  last_message_at   timestamptz,
  unread_count      integer not null default 0,
  first_inbound_at  timestamptz,
  last_inbound_at   timestamptz,
  last_reply_at     timestamptz,
  closed_at         timestamptz,
  -- The name the sender has on WhatsApp (webhook `contacts[].profile.name`). Useful because a
  -- store owner's login name is only ever the "<store> Owner" placeholder.
  wa_profile_name   text,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);

alter table wacrm_conversation drop constraint if exists ck_wacrm_conversation_status;
alter table wacrm_conversation add constraint ck_wacrm_conversation_status
  check (status in ('open', 'pending', 'closed'));

create unique index if not exists uq_wacrm_conversation_business on wacrm_conversation (business_id);
create index if not exists idx_wacrm_conversation_last on wacrm_conversation (last_message_at desc nulls last, id);
-- The admin panel's poll for changes.
create index if not exists idx_wacrm_conversation_updated on wacrm_conversation (updated_at);
-- Dashboard "waiting" / "closing" tiles.
create index if not exists idx_wacrm_conversation_waiting on wacrm_conversation (last_inbound_at)
  where status <> 'closed';
create index if not exists idx_wacrm_conversation_assigned on wacrm_conversation (assigned_admin_id)
  where status <> 'closed';

create table if not exists wacrm_message (
  id                   uuid primary key default gen_random_uuid(),
  conversation_id      uuid not null references wacrm_conversation(id) on delete cascade,
  sender_type          text not null,
  sender_admin_id      uuid references admins(id) on delete set null,
  content_type         text not null default 'text',
  content_text         text,
  -- Media: `media_key` is our S3 copy (wacrm/...); `media_id` is Meta's id for an inbound file,
  -- kept so the file can be fetched from Meta until it has been copied.
  media_key            text,
  media_id             text,
  media_type           text,
  media_filename       text,
  media_attempts       integer not null default 0,
  template_name        text,
  template_language    text,
  wamid                text,
  status               text not null default 'sending',
  reply_to_message_id  uuid references wacrm_message(id) on delete set null,
  interactive_reply_id text,
  interactive_payload  jsonb,
  ai_generated         boolean not null default false,
  error_code           integer,
  error_title          text,
  error_details        text,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now()
);

alter table wacrm_message drop constraint if exists ck_wacrm_message_sender;
alter table wacrm_message add constraint ck_wacrm_message_sender
  check (sender_type in ('customer', 'agent', 'bot'));
alter table wacrm_message drop constraint if exists ck_wacrm_message_content;
alter table wacrm_message add constraint ck_wacrm_message_content
  check (content_type in ('text', 'image', 'document', 'audio', 'video', 'location', 'template', 'interactive'));
alter table wacrm_message drop constraint if exists ck_wacrm_message_status;
alter table wacrm_message add constraint ck_wacrm_message_status
  check (status in ('sending', 'sent', 'delivered', 'read', 'failed'));

-- Meta's ids are unique; this is also what makes a re-delivered inbound message a no-op.
create unique index if not exists uq_wacrm_message_wamid on wacrm_message (wamid) where wamid is not null;
create index if not exists idx_wacrm_message_conversation on wacrm_message (conversation_id, created_at desc, id desc);
create index if not exists idx_wacrm_message_updated on wacrm_message (updated_at);
-- Dashboard "failed" tile.
create index if not exists idx_wacrm_message_failed on wacrm_message (created_at)
  where status = 'failed' and sender_type <> 'customer';
-- Inbound media still to be copied to S3 (the sweep).
create index if not exists idx_wacrm_message_unmirrored on wacrm_message (created_at)
  where media_id is not null and media_key is null;

-- WhatsApp allows one reaction per sender per message, and a conversation has one store and one
-- business sender, so (message, actor type) is the identity. Removing a reaction keeps the row
-- (deleted_at) so the admin panel's poll can see the removal.
create table if not exists wacrm_reaction (
  id              uuid primary key default gen_random_uuid(),
  message_id      uuid not null references wacrm_message(id) on delete cascade,
  conversation_id uuid not null references wacrm_conversation(id) on delete cascade,
  actor_type      text not null,
  actor_admin_id  uuid references admins(id) on delete set null,
  emoji           text not null,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  deleted_at      timestamptz
);

alter table wacrm_reaction drop constraint if exists ck_wacrm_reaction_actor;
alter table wacrm_reaction add constraint ck_wacrm_reaction_actor check (actor_type in ('customer', 'agent'));

create unique index if not exists uq_wacrm_reaction on wacrm_reaction (message_id, actor_type);
create index if not exists idx_wacrm_reaction_conversation on wacrm_reaction (conversation_id, updated_at);

-- A status that arrived before its outbound message row (Meta can be faster than our insert).
-- Only statuses that no handler matched land here; the send path applies and deletes them, and the
-- scheduler purges anything older than an hour.
create table if not exists wacrm_pending_status (
  id         bigserial primary key,
  wamid      text not null,
  payload    jsonb not null,
  created_at timestamptz not null default now()
);

create index if not exists idx_wacrm_pending_status_wamid on wacrm_pending_status (wamid);
create index if not exists idx_wacrm_pending_status_created on wacrm_pending_status (created_at);

-- ---- Notifications for admins (not the customer `notification` table) ---------------------------

create table if not exists wacrm_notification (
  id              uuid primary key default gen_random_uuid(),
  admin_id        uuid not null references admins(id) on delete cascade,
  type            text not null,
  conversation_id uuid references wacrm_conversation(id) on delete cascade,
  business_id     uuid references business(id) on delete set null,
  actor_admin_id  uuid references admins(id) on delete set null,
  title           text not null,
  body            text,
  read_at         timestamptz,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);

alter table wacrm_notification drop constraint if exists ck_wacrm_notification_type;
alter table wacrm_notification add constraint ck_wacrm_notification_type check (type in ('conversation_assigned'));

create index if not exists idx_wacrm_notification_admin on wacrm_notification (admin_id, created_at desc);
create index if not exists idx_wacrm_notification_unread on wacrm_notification (admin_id) where read_at is null;
create index if not exists idx_wacrm_notification_updated on wacrm_notification (updated_at);

-- ---- Templates synced from Meta ------------------------------------------------------------------
-- The CRM's manager, kept as it was (TitleCase category, Meta's raw status values). WhatsApp
-- Messaging keeps its own templates in code (config/whatsapp-templates.ts); names in that list and
-- the customer message templates are refused for edit/delete by the service.

create table if not exists wacrm_template (
  id                uuid primary key default gen_random_uuid(),
  name              text not null,
  language          text not null default 'en_US',
  category          text not null default 'Marketing',
  header_type       text,
  header_content    text,
  header_handle     text,
  header_media_key  text,
  body_text         text not null default '',
  footer_text       text,
  buttons           jsonb,
  sample_values     jsonb,
  status            text not null default 'DRAFT',
  meta_template_id  text,
  rejection_reason  text,
  quality_score     text,
  submission_error  text,
  last_submitted_at timestamptz,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);

alter table wacrm_template drop constraint if exists ck_wacrm_template_category;
alter table wacrm_template add constraint ck_wacrm_template_category
  check (category in ('Marketing', 'Utility', 'Authentication'));
alter table wacrm_template drop constraint if exists ck_wacrm_template_header;
alter table wacrm_template add constraint ck_wacrm_template_header
  check (header_type is null or header_type in ('text', 'image', 'video', 'document'));
alter table wacrm_template drop constraint if exists ck_wacrm_template_status;
alter table wacrm_template add constraint ck_wacrm_template_status
  check (status in ('DRAFT', 'PENDING', 'APPROVED', 'REJECTED', 'PAUSED', 'DISABLED', 'IN_APPEAL', 'PENDING_DELETION'));
alter table wacrm_template drop constraint if exists ck_wacrm_template_quality;
alter table wacrm_template add constraint ck_wacrm_template_quality
  check (quality_score is null or quality_score in ('GREEN', 'YELLOW', 'RED'));
alter table wacrm_template drop constraint if exists ck_wacrm_template_buttons;
alter table wacrm_template add constraint ck_wacrm_template_buttons
  check (buttons is null or (jsonb_typeof(buttons) = 'array' and jsonb_array_length(buttons) <= 10));

create unique index if not exists uq_wacrm_template on wacrm_template (name, language);
create index if not exists idx_wacrm_template_meta on wacrm_template (meta_template_id) where meta_template_id is not null;

-- ---- Quick replies -------------------------------------------------------------------------------

create table if not exists wacrm_quick_reply (
  id                  uuid primary key default gen_random_uuid(),
  title               text not null,
  kind                text not null default 'text',
  content_text        text,
  interactive_payload jsonb,
  created_by          uuid references admins(id) on delete set null,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now()
);

alter table wacrm_quick_reply drop constraint if exists ck_wacrm_quick_reply_kind;
alter table wacrm_quick_reply add constraint ck_wacrm_quick_reply_kind
  check (
    (kind = 'text' and content_text is not null and btrim(content_text) <> '')
    or (kind = 'interactive' and interactive_payload is not null)
  );

-- ---- Pipelines, stages and deals -----------------------------------------------------------------

create table if not exists wacrm_pipeline (
  id         uuid primary key default gen_random_uuid(),
  name       text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists wacrm_stage (
  id          uuid primary key default gen_random_uuid(),
  pipeline_id uuid not null references wacrm_pipeline(id) on delete cascade,
  name        text not null,
  position    integer not null default 0,
  color       text not null default '#6366f1',
  created_at  timestamptz not null default now()
);

create index if not exists idx_wacrm_stage_pipeline on wacrm_stage (pipeline_id, position);

create table if not exists wacrm_deal (
  id                  uuid primary key default gen_random_uuid(),
  pipeline_id         uuid not null references wacrm_pipeline(id) on delete cascade,
  -- No cascade: a stage that still holds deals cannot be deleted (the CRM refuses it too).
  stage_id            uuid not null references wacrm_stage(id),
  business_id         uuid references business(id) on delete set null,
  conversation_id     uuid references wacrm_conversation(id) on delete set null,
  title               text not null,
  value_minor         bigint not null default 0,
  currency            text not null default 'INR',
  notes               text,
  expected_close_date date,
  status              text not null default 'open',
  assigned_admin_id   uuid references admins(id) on delete set null,
  closed_at           timestamptz,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now()
);

alter table wacrm_deal drop constraint if exists ck_wacrm_deal_status;
alter table wacrm_deal add constraint ck_wacrm_deal_status check (status in ('open', 'won', 'lost'));
alter table wacrm_deal drop constraint if exists ck_wacrm_deal_value;
alter table wacrm_deal add constraint ck_wacrm_deal_value check (value_minor >= 0);

create index if not exists idx_wacrm_deal_board on wacrm_deal (pipeline_id, stage_id, status);
create index if not exists idx_wacrm_deal_business on wacrm_deal (business_id);
create index if not exists idx_wacrm_deal_conversation on wacrm_deal (conversation_id);
create index if not exists idx_wacrm_deal_closed on wacrm_deal (closed_at) where closed_at is not null;

-- ---- Existing tables: additive only -------------------------------------------------------------

-- A store's WhatsApp number, as every WhatsApp feature reads it (recipientDigits). Serves the
-- webhook's "which store wrote in" lookup and the WACRM contact search.
create index if not exists idx_business_wa_recipient
  on business ((coalesce(nullif(whatsapp_phone, ''), phone_full)));

-- WACRM broadcasts are WhatsApp Messaging batches with source = 'wacrm', so they ride the same
-- background sender, safety rules and webhook. A draft or scheduled batch has NO message rows:
-- the worker only ever sees a batch once it is 'sending'.
alter table whatsapp_batch add column if not exists source             text not null default 'messaging';
alter table whatsapp_batch add column if not exists name               text;
alter table whatsapp_batch add column if not exists template_language  text;
alter table whatsapp_batch add column if not exists template_id        uuid references wacrm_template(id) on delete set null;
alter table whatsapp_batch add column if not exists template_variables jsonb not null default '{}'::jsonb;
alter table whatsapp_batch add column if not exists header_media_key   text;
alter table whatsapp_batch add column if not exists scheduled_at       timestamptz;

alter table whatsapp_batch drop constraint if exists ck_whatsapp_batch_source;
alter table whatsapp_batch add constraint ck_whatsapp_batch_source check (source in ('messaging', 'wacrm'));

alter table whatsapp_batch drop constraint if exists ck_whatsapp_batch_status;
alter table whatsapp_batch add constraint ck_whatsapp_batch_status
  check (status in ('draft', 'scheduled', 'sending', 'completed', 'cancelled'));

create index if not exists idx_whatsapp_batch_source on whatsapp_batch (source, created_at desc);
create index if not exists idx_whatsapp_batch_scheduled on whatsapp_batch (scheduled_at) where status = 'scheduled';
