-- WACRM's AI auto-reply, shown and acted on (docs/wacrm.md §6a, TSB-23, 2026-12-15). Re-runnable.
--
-- Why: the AI judges every store message (0061), but what it decided was only in the server log, so
-- the team couldn't see why a store got an answer or none. And a store that wrote "send details" was
-- recognised as interested by the AI, yet only the Interested button or the bare word "interested"
-- ticked the store's Interested flag.

-- The AI's judgement, on the newest store message it judged (a burst is judged together). Null on
-- every message it never judged: busy, no words (a voice note), or written before this migration.
--   ai_kind: lib/wacrm-auto-reply-ai.ts AUTO_REPLY_KINDS; null when the model's answer was unusable.
--   ai_outcome: replied (sent), quiet (it chose not to answer), held (it wrote an answer that was not
--   sent: a rule broke, a person replied first, or Meta refused), failed (no usable answer).
alter table wacrm_message add column if not exists ai_kind text;
alter table wacrm_message add column if not exists ai_outcome text;

alter table wacrm_message drop constraint if exists ck_wacrm_message_ai_kind;
alter table wacrm_message add constraint ck_wacrm_message_ai_kind check (
  ai_kind is null
  or ai_kind in ('automated', 'greeting', 'acknowledgement', 'not_interested', 'question', 'interested', 'other')
);

alter table wacrm_message drop constraint if exists ck_wacrm_message_ai_outcome;
alter table wacrm_message add constraint ck_wacrm_message_ai_outcome check (
  ai_outcome is null or ai_outcome in ('replied', 'quiet', 'held', 'failed')
);

-- The owner hears about a store the AI found interested (once: only when the flag flips).
alter table wacrm_notification drop constraint if exists ck_wacrm_notification_type;
alter table wacrm_notification add constraint ck_wacrm_notification_type
  check (type in ('conversation_assigned', 'store_interested'));
