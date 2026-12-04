-- WACRM auto-reply: its own delay (docs/wacrm.md §6a). Client 2026-12-04: the reply goes out right
-- after the store's message, not after the dashboard's 5 "late" minutes. The two meanings were one
-- column (reply_target_minutes) since 2026-12-03; they are separate again:
--   auto_reply_delay_minutes  how long to wait for a person before the auto-reply (0 = right away);
--   reply_target_minutes      when the dashboard calls a chat late (unchanged, default 5).
-- Re-runnable.
alter table wacrm_settings add column if not exists auto_reply_delay_minutes integer not null default 0;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'ck_wacrm_settings_auto_reply_delay') then
    alter table wacrm_settings
      add constraint ck_wacrm_settings_auto_reply_delay check (auto_reply_delay_minutes between 0 and 1440);
  end if;
end $$;
