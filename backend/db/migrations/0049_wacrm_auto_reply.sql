-- WACRM auto-reply (docs/wacrm.md §6a, client 2026-12-03): one fixed text, written in
-- Settings → Inbox, sent back when a store writes to the WACRM sender. Re-runnable.

-- Off until the platform owner switches it on; the text is kept when it is switched off again.
alter table wacrm_settings add column if not exists auto_reply_enabled boolean not null default false;
alter table wacrm_settings add column if not exists auto_reply_text text not null default '';

alter table wacrm_settings drop constraint if exists ck_wacrm_settings_auto_reply_text;
alter table wacrm_settings add constraint ck_wacrm_settings_auto_reply_text
  check (char_length(auto_reply_text) <= 1024);
-- Switched on means there are words to send: an empty WhatsApp text is refused by Meta anyway.
alter table wacrm_settings drop constraint if exists ck_wacrm_settings_auto_reply_on;
alter table wacrm_settings add constraint ck_wacrm_settings_auto_reply_on
  check (not auto_reply_enabled or btrim(auto_reply_text) <> '');

-- The claim behind "at most once per store every 24 hours": stamped by one conditional UPDATE, so
-- two messages arriving together (or Meta re-delivering one) can never both win.
alter table wacrm_conversation add column if not exists last_auto_reply_at timestamptz;
