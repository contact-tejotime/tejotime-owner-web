-- =====================================================================
-- TejoTime — 0054_wacrm_typed_numbers
--
-- WACRM broadcasts to TYPED numbers (docs/wacrm.md §8, client 2026-12-10): first-contact ads to
-- businesses that are not stores yet. The wizard's audience step takes numbers separated by commas
-- or new lines, next to the store tick list.
--
-- A typed number is NOT a store: creating `business` rows would put half-made stores on customer
-- microsites and owner logins. It is a `wacrm_prospect`, kept by number so what we learn about it
-- outlives the broadcast: a Stop reply (or Meta's "stopped marketing") opts it out of every later
-- broadcast, the same as a store's `whatsapp_opted_out`.
--
-- Each message goes to a store OR a prospect, never both and never neither.
-- Replies from a prospect show on the broadcast's recipient list only; the inbox is for stores.
-- Re-runnable.
-- =====================================================================

create table if not exists wacrm_prospect (
  id               uuid primary key default gen_random_uuid(),
  -- Digits with the country code (E.164 without the "+"), like business.phone_full.
  phone            text not null,
  opted_out        boolean not null default false,
  invalid          boolean not null default false,
  interested       boolean not null default false,
  last_whatsapp_at timestamptz,
  created_by       uuid references admins(id) on delete set null,
  created_at       timestamptz not null default now()
);

create unique index if not exists uq_wacrm_prospect_phone on wacrm_prospect (phone);

alter table wacrm_prospect drop constraint if exists ck_wacrm_prospect_phone;
alter table wacrm_prospect add constraint ck_wacrm_prospect_phone check (phone ~ '^[0-9]{8,15}$');

alter table whatsapp_message alter column business_id drop not null;
alter table whatsapp_message add column if not exists prospect_id uuid references wacrm_prospect(id) on delete cascade;

alter table whatsapp_message drop constraint if exists ck_whatsapp_message_recipient;
alter table whatsapp_message add constraint ck_whatsapp_message_recipient
  check (num_nonnulls(business_id, prospect_id) = 1);

-- A prospect's history (the worker's re-check, a reply's Stop / Interested).
create index if not exists idx_whatsapp_message_prospect on whatsapp_message (prospect_id, created_at desc)
  where prospect_id is not null;

comment on table wacrm_prospect is
  'A number typed into a WACRM broadcast that is not a store. Keeps its opt-out between broadcasts.';
