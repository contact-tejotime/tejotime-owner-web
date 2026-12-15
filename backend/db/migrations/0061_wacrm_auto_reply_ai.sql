-- WACRM's auto-reply is written by an AI now (docs/wacrm.md §6a, client 2026-12-15). Re-runnable.
--
-- Why: almost every store runs a WhatsApp Business account, so the first thing it sends back is its own
-- greeting, away message or business card ("Welcome to Kriva Skin & Hair Clinic", "Thank you for
-- contacting…"), and the fixed "Hello, welcome to Tejotime! We got your message and will reply shortly"
-- answered a bot with a bot. The AI stays quiet for those, and answers a store's real questions about
-- TejoTime briefly. With no AI configured nothing is sent: the fixed text is never a fallback.

-- The Meta time of the newest store message the AI has judged, whether it answered or stayed quiet.
-- One conditional UPDATE of it is the claim to judge, so a message is judged once, by one pass, and a
-- chat the AI already left alone never fills the sweep's LIMIT (a campaign batch's 200 greetings).
alter table wacrm_conversation add column if not exists auto_reply_checked_at timestamptz;

-- Switching it on no longer needs a text: the AI writes each reply.
alter table wacrm_settings drop constraint if exists ck_wacrm_settings_auto_reply_on;

-- Kept, not dropped: the image before this one still reads and writes it during the deploy, and
-- PUT /settings still accepts it from a panel tab opened before the deploy.
comment on column wacrm_settings.auto_reply_text is
  'Retired 2026-12-15 (0061): the fixed auto-reply text. The AI auto-reply never reads it.';
