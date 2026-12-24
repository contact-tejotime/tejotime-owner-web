# Current work

**Last updated:** 2026-12-21 · branch `paypal`.

This is the living document. Update it when the state of play changes; the other five docs describe
the system as designed, this one describes where it actually is.

---

## 1. What is in flight

### WACRM Personalize: every variable, header, body and buttons (2026-12-24, on `paypal`, uncommitted)

- **Why:** the client's page template carries `{{1}}` in its text header, its body and its "Visit
  website" URL button (`https://www.tejotime.com/{{1}}`). The campaign and broadcast wizards' Personalize
  step listed the body's placeholders only, so the button's variable could not be mapped and every send
  of that template failed at send time ("URL button #1 uses {{1}} — requires a buttonParams[0] value").
- **Built** (docs/wacrm.md §8 "Personalize lists every variable", §8a): one row per slot in both wizards
  (`templateVariableSlots`; keys `header`, the body's own, `button_<i>`), the send filling header text,
  body values and `buttonParams` per store, the new Store Detail **Store number** (`phone_full`, digits
  alone) for a URL button, the whole-message preview (header, footer, buttons), 400s that name the slot.
  No migration.
- **Tests (2026-12-24, local throwaway Postgres `tejotime_smoke_vars`, API on 8097):** `npm test` 95
  files / 1487 tests; `npm run test:wacrm-campaigns` 440; `check:wacrm` clean; admin-panel `tsc` and lint
  clean; `smoke-wacrm-campaigns.mjs` 109/109 with the template carrying a text header and a URL button;
  `smoke-wacrm.mjs` 211/220: its 8 new checks all pass; the 9 misses are all in the AI auto-reply's
  real-clock part and miss the same way on the code before this change (202/212 on the same machine), so
  they are this machine's timing, not a regression.

### MailCRM automatic batches and the sender's day (2026-12-21, on `paypal`, uncommitted)

- **Why:** the owner's "Multi Intro Campaign" (16,509 leads, 5 steps two days apart, one mailbox at 990 a
  day) in batches of 500 a day meant 2,500 emails a day: Batch 4 stalled at 443/500, Batch 5 at 0/500.
  The owner picked all four recommended answers: even daily batches, re-batch the stalled leads, an Auto
  switch on by default, and fix the sender's day.
- **Built** (0064, docs/mailcrm.md §5A.8, §5A.2):
  - `batch-schedule.ts`: pure `planAutoBatches` (capacity − 10% ÷ emails per lead, one a sending day,
    a batch on the first day its whole chain fits, Manual when nothing does), `cutByEligible`,
    `windowSends`.
  - `batches.service.ts`: job `replan_auto_batches` (take-back, load, plan, `recutOpenBatches`),
    `BATCH_AUTO` on a time edit, `auto` on `GET …/batches`. Asked for by `queue/recalc.ts`,
    `afterEnroll`, the release sweep, Auto on, start and hourly.
  - `campaigns.*`: `batchAuto` on create / update / duplicate; Auto off keeps the last automatic size.
  - `send-worker.ts` check 5 on the campaign's local day (`sendDayBounds`, `time.ts`).
  - Panel: the "Plan batches automatically" checkbox (`CampaignForm.tsx`), the Batches tab's automatic
    header, notes and hidden pencil (`CampaignBatches.tsx`), strings in `i18n/en.json`.
- **Tests (2026-12-21, throwaway Docker Postgres `postgres:16-alpine` + API on 8081, all 64 migrations):**
  - backend `npm test`: 94 files / 1475 tests passing; `tsc`: only the 4 known TS2493 errors;
  - panel `tsc`, lint (0 errors; the 33 warnings are in files not touched), `npm run build`;
  - `smoke-mailcrm-send.mjs` `SMOKE_ONLY=sender-day`: 6 passed / 2 failed on the old sender, 8/8 on the
    fix;
  - `smoke-mailcrm-batches.mjs`: 54/54 (the 21 new automatic checks and every manual one).
  - `smoke-mailcrm-campaigns.mjs`: 209/209 (with the new default `batchAuto: true` check);
  - `smoke-mailcrm-send.mjs` full run: 101/101 on a fresh API. A first full run had the new check
    later in the script and failed it (99/2): the run's UTC campaigns' sends from 00:00 UTC tomorrow
    fall on 23:00 today on the check's UTC−1 clock and took its room. It now runs right after SETUP.
  - **Not run:** `smoke-mailcrm-tracking.mjs` and `smoke-mailcrm-ops.mjs` (only `batchAuto: false` added to
    their campaigns); no browser check of the panel's checkbox and Batches header.
- **Deploy:** run 0064 (re-runnable), then the backend, then the admin panel. No env change. 0064 turns
  Auto on for every campaign: the first re-plan re-cuts Multi Intro to 178 a day and takes back the 557
  stalled leads; the first new batch may start a few days out while Batches 1–3's follow-ups drain.

### TSB-23 extras and TSB-24: the AI's decision in the WACRM inbox, interested stores, MailCRM "Needs reply" (2026-12-15, on `paypal`)

- **Jira:** TSB-23 "Enhance WhatsApp CRM – AI auto-reply based on the store's message" (built by the
  entry below; these are extras) and TSB-24 "Enhance Email CRM (MailCRM)". The user picked the extras on
  2026-12-15 and asked for **no commit and no Jira change**: everything is uncommitted on `paypal`.
- **Built, WACRM** (0062, [docs/wacrm.md](../../docs/wacrm.md) §6a):
  - `auto-reply.service.ts`: each judged store message gets `ai_kind` + `ai_outcome` (replied / quiet /
    held / failed; none for busy or no words). A message read as `interested` sets
    `business.whatsapp_interested`, and only that flip notifies each active owner admin once
    (`store_interested`).
  - `inbox.service.ts` returns the two fields. In the panel, a line under the message
    (`message-bubble.tsx`), the notification's text and icon, and strings in `wacrm/messages/en.json`.
- **Built, MailCRM** (0063, docs/mailcrm.md §5B.3):
  - `mailcrm_thread.needs_reply`: on with each lead reply (`inbound.ts`), off when answered from the Inbox
    (`sendFromUnibox`) or by `POST /unibox/threads/:id/needs-reply`.
  - `needsReply` filter and `needsReplyCount` on `GET /unibox`.
  - The panel: a "Needs reply · N" pill, a row chip, and "No reply needed" / "Needs a reply" beside Reply
    (`UniboxView.tsx`).
- **Tests (run 2026-12-15, throwaway Docker Postgres `postgres:18` + API on 8081, all 63 migrations):**
  - backend `npm test`: 94 files / 1448 tests, all passing (WACRM files 207, MailCRM files 279). Backend
    `tsc`: only the 4 known TS2493 errors;
  - `smoke-wacrm.mjs`: 189/189 (fix above);
  - new `smoke-mailcrm-needs-reply.ts`: 31/31; `smoke-mailcrm-notifications.mjs` again: 30/30;
  - admin panel `tsc`, lint (0 errors; the 33 warnings are in files not touched), `npm run build`;
    `check:wacrm` clean.
  - a browser check (headless Chrome over CDP from a scratch script, the production build of the panel
    on 3011 against the same API): the MailCRM pill "Needs reply · 1", the row on that filter, "No reply
    needed" beside Reply and, after a click, "Needs a reply" with the pill at 0; the WACRM chat's lines
    "AI replied · Question" / "AI replied · Interested" with the store's Interested chip; a "Store
    interested" notification.
  - **Not verified:** the 0063 backfill ran only on an empty database; "AI stayed quiet" and "AI's reply
    not sent" were checked through the API (smoke), not seen on screen.
- **Deploy:** run 0062 and 0063 (both re-runnable), then the backend, then the admin panel. No env change.
- **Later the same day (owner): "not salon-specific, answer according to the store".** The prompt and
  `TEJOTIME_PITCH` no longer assume a salon. The store's category is in the prompt ("name and kind of
  business unknown" when absent), with a rule to use that trade's words, never list other kinds, and say
  "your business" when unknown. "Try a message" stays neutral ("your business"): a store-kind picker was added and then removed at the
  owner's request; real chats get the store's own category.
  - Verified: backend 94 files / 1450 tests; tsc (4 known); panel tsc, lint, build, `check:wacrm`.
  - The eval with 6 new per-trade cases: 27/27 on the real model before the last prompt line ("never
    list the other kinds", added because a beauty store's reply listed "stylists and trainers"). With it,
    the 12 skip cases pass, and the 15 reply cases are **not verified**: Groq's free tier allows 100
    requests a day and the two runs used them. Re-run `npx tsx scripts/eval-wacrm-auto-reply.ts` tomorrow.
  - **Risk to raise:** 100 requests a day is shared by the auto-reply, autofill and the MailCRM
    classifier, so a busy day of store replies goes unjudged past it. A paid Groq tier lifts it.

### WACRM: the auto-reply is an AI that stays quiet for stores' own bots (2026-12-15, on `paypal`)

- **Why (client, with screenshots):** the fixed "Hello, welcome to Tejotime! We got your message and will
  reply shortly." answered stores' WhatsApp Business greetings, away messages and address cards: our bot
  answering theirs. The client wants an AI to answer only real questions ("how does this work?") and
  stay quiet otherwise.
- **Client decisions:** answer questions and interest only; never a price (the team explains plans on a
  5-minute call); no link; the AI steps back for 24 hours after a person replies. Mine: the store's
  language and script; Groq with `AUTOFILL_API_KEY`/`AUTOFILL_MODEL`; nothing sent when the AI is
  unavailable; the message box removed.
- **Built** ([docs/wacrm.md](../../docs/wacrm.md) §6a):
  - migration **0061** (`auto_reply_checked_at`; the text check dropped; `auto_reply_text` retired);
  - `lib/wacrm-auto-reply-ai.ts` (prompt, fact sheet, answer checks), `integrations/wacrm-ai.ts`
    (Groq call, busy vs failed);
  - `auto-reply.service.ts` rewritten: settle 10 s, 24-hour person pause, the claim to judge, a busy
    model handed back with a 60 s rest;
  - `PUT /settings` refuses switching on without the key; `auto_reply_ai_ready`; `POST /auto-reply/try`
    (`wacrmAiTry` 20/h);
  - the admin panel's card: "AI auto-reply", no message box, a warning without the key, "Try a message";
  - no new env variable: Groq's address is fixed in code (client, 2026-12-15). The smoke run redirects
    it with a test-only preload, `scripts/smoke-groq-standin.mjs`. `vitest.config.mts` blanks the AI key.
- **Verified:**
  - backend `vitest`: 94 files, 1444 tests pass (the WACRM files: 10 files, 204 tests; new
    `wacrm-auto-reply-ai.test.ts` 11, `wacrm-auto-reply.test.ts` rewritten, 23);
  - backend `tsc --noEmit`: only the 4 known TS2493 errors;
  - admin panel `lint` (0 errors) and `build`; `check:wacrm` clean;
  - **live eval** (`scripts/eval-wacrm-auto-reply.ts`, real Groq): 21 of 21. The first runs found that
    Groq's free tier (8,000 tokens a minute, ~6 judgements) rate-limited most calls, which is why a busy
    model now hands the message back instead of marking it judged; and a Devanagari question answered in
    Latin-letter Hindi, which is why the prompt now names the script.
- **Smoke, run later the same day** (by the TSB-23/24 work below, throwaway Docker Postgres + API on
  8081): `smoke-wacrm.mjs` first gave 176 passed / 1 failed. "the store stays in the reply queue" failed
  because the dashboard's queue shows 6 chats and the run leaves 8 waiting. The script now closes three
  chats it no longer needs before that check; with the 0062 checks added, 189/189.
- **To deploy:** run 0061 first (re-runnable). Set `AUTOFILL_API_KEY` (and `AUTOFILL_MODEL`) on the
  backend. Production has the auto-reply switched on, so the AI takes over at deploy; without the key
  nothing is sent at all. Consider a paid Groq tier if campaign replies arrive in bursts.

### MailCRM: notifications split by type (2026-12-15, on `paypal`)

- **What (owner, 2026-12-15):** a campaign of 1,000 emails made hundreds of "Email opened" notifications,
  and the replies were lost among them. The owner asked for the page to be split by what happened, at
  the top, so nobody has to open them one by one.
- **Owner choices:**
  - one pill per type with its count, in place of Email / Leads / System;
  - per-type bulk actions: Mark these as read, and Delete these (asked first).
- **Built** (docs/mailcrm.md §5C.2):
  - backend: `event` on `GET /notifications`, plus `byEvent` (each type's count and unread count, under
    the tab and search but not the type); `read-all` takes an optional `{ event, q, category }`; the new
    `POST /notifications/bulk-delete` requires `event`. One filter builder (`matchSql`) for all of them;
  - panel: `NotificationsView.tsx` with `FilterPill` pills, the two actions and `McConfirm`;
    `EVENT_FILTER_ORDER` / `orderedEventCounts` in `notification-utils.tsx`; strings in `en.json`.
  - The API still takes `category`, for API keys and n8n. n8n's bodiless "Mark All Read" still marks
    everything.
- **Tests (run 2026-12-15, throwaway Docker Postgres + API on 8081):**
  - backend `npm test`: 94 files / 1444 tests, all passing. That run included the WACRM AI auto-reply
    work being written alongside in the same checkout (its own test file and migration 0061). This
    change adds one case to `mailcrm-routes.test.ts`, for the SQL each route builds and the 400s. The
    401/403 sweep covers `bulk-delete` automatically;
  - new smoke `smoke-mailcrm-notifications.mjs`: 30/30, twice in a row, with nothing left behind;
  - admin panel `tsc`, lint (0 errors) and `npm run build`;
  - a browser check (headless Chrome, production build of the panel): 30/30.
  - **Not run:** the n8n tests (the node is unchanged, and the new field is additive).
- **Deploy:** backend first, then the admin panel. No migration, no env change.

### MailCRM: campaigns send in batches, each with its own time or Manual (2026-12-14, on `paypal`)

- **What (owner, 2026-12-14):** batches for MailCRM like WACRM Campaigns, each batch with its own date
  and time, or **Manual** (Send now); and WACRM's "By hand" renamed **Manual**. The trigger is the
  32,824-lead list on one Zoho mailbox: Start planned every lead at once.
- **Owner choices:** every campaign uses batches (no switch); 500 leads a batch by default, editable per
  campaign; default times are the campaign's window start, one batch per sending day.
- **Built** (docs/mailcrm.md §5A.7):
  - migration 0060;
  - `batch-schedule.ts` (pure rules) and `batches.service.ts` (list, edit time, Send now, resize,
    re-zone, tidy, and the `release_due_batches` sweep);
  - `RELEASED_SQL` in `schedulableIn`, the audit, `scheduleStatus` and `afterEnroll`;
  - routes `GET /campaigns/:id/batches`, `PATCH …/batches/:batchId`, `POST …/batches/:batchId/send`;
  - in the panel: the Batches tab (`CampaignBatches.tsx`), batch size on the form, a Batch column and
    filter on Leads, and a note on Queue;
  - the WACRM wording in `src/wacrm/messages/en.json`.
- **Behaviour change to tell the owner:** a lead added to a running campaign now waits for its batch's
  time (by default the next sending day's window start) instead of being queued at once. Send now
  queues it. Campaigns that already had leads became one batch already released, so they send as before.
- **Tests (run 2026-12-14, throwaway Docker Postgres + API on 8081):**
  - backend `npm test` 93 files / 1421 tests, including `mailcrm-batches.test.ts` (14);
  - smokes: batches 36/36, campaigns 208/208, send 96/96, tracking 29/29, ops 75/75 (now checks the
    batches survive a backup and restore), base 39/39;
  - 0060 on pre-existing data and re-run: correct;
  - admin panel `tsc`, lint (0 errors) and build; `test:wacrm-campaigns` 432/432; `check:wacrm` clean.
  - The send, tracking and campaigns smokes now release batches where they relied on immediate queueing.
  - **Not yet tried in a browser.**
- **Deploy:** run migration 0060 before the new backend image, then the admin panel. No env change.

### MailCRM: the review of a big CSV import answers (2026-12-14, on `paypal`)

- **What (owner, 2026-12-14):** importing a 32,824-lead CSV (6 MB) showed "Could not reach the
  backend API at https://api.tejotime.com/api/v1. Is it running? (fetch failed)". The API was up.
- **Cause:** the review before an import (`previewCsvImport`, also the pasted-list review in `addLeads`)
  counted providers with one MX lookup per domain, one after another. The file has 9,506 domains: about
  37 minutes at the ~230 ms a lookup measured here. The panel's proxy waits 2 minutes, and the
  connection was closed before that ("fetch failed", not the proxy's own timeout message), most likely
  by the reverse proxy in front of the API. The 6 MB size was never the problem: the limit is 25 MB.
- **Fix** (`campaign-leads.service.ts` `providerCounts`): busiest domains first, 20 at a time, at most
  15 seconds. The rest count as "Not checked yet"; the import still queues their lookup.
- **Tests:** `tests/unit/mailcrm-import-review.test.ts`. A 1,000-domain review with 25 ms lookups took
  26 s on the old code and about 1.3 s now. No smoke script: no throwaway database to hand.
- **Deploy:** backend only. No migration, no env change.

### WACRM Campaigns: any batch may go; the daily limit still holds (2026-12-14, on `paypal`)

- **What (owner, 2026-12-14):** with 1 store left in Batch 1, Batch 2's Send now was refused ("Send
  Batch 1 first: batches go in order", 409 `NOT_NEXT_BATCH`). The owner wants any batch sendable, and
  the 250 daily limit kept: 200 from Batch 2 and 1 from Batch 1 today, so Batch 3 sends only 49.
- **Client choices:**
  - **Every batch on its own:** Send now works on any batch with a store ready, and a timed batch goes
    at its time even if an earlier batch still has stores waiting or is by hand. When several are due
    at once, the lower batch number goes first, within the limit.
  - **Over the limit:** the dialog stays as it was ("Only 49 of 200 fit today": Send only 49 now /
    Wait).
- **Built** (docs/wacrm.md §8a, Send now step 1 and "The schedule"):
  - `sendBatch` no longer checks the order. A batch with nothing ready is 409 `NOTHING_TO_SEND`, naming
    the batch.
  - `readyBatches` replaces `nextBatch`. The sweep sends every due batch, lowest number first, each
    within the limit (`TOP_UP_MIN` unchanged).
  - The campaign's next time is the earliest time of a batch with stores left; a by-hand batch no
    longer hides it.
  - Each batch row gains `ready`, and the panel shows Send now wherever it is above 0. `next_batch_id`
    stays in the answer for a panel from before.
  - The wizard and campaign page lose the "waits behind Batch N" notes; only "its time has passed" is
    left. The schedule subtitle says batches go on their own.
- **Tests:**
  - **Unit:** `wacrm-campaigns-routes.test.ts` (Batch 2 held only by the daily limit; `NOTHING_TO_SEND`
    names the batch) and `wacrm-campaign.test.ts` (250 with 201 used: 49 left). Whole suite: 91 files,
    1403 passed.
  - **Panel:** `npm run test:wacrm-campaigns` 432 passed, 0 failed; `check:wacrm` clean.
  - **E2E:** `smoke-wacrm-campaigns.mjs`, extended (Batch 2 while Batch 1 has stores waiting, then
    Batch 3 gets only what is left; Batch 3 goes by itself while the by-hand Batch 2 waits). On a
    throwaway Postgres 16: 106 passed, 0 failed. On the code before the change: 22 failed, among them
    "Batch 2 … 409 Send Batch 1 first: batches go in order". `smoke-wacrm-campaign-header.mjs`: 26
    passed, 0 failed.
- **Deploy:** backend and admin panel. No migration, no env change.

### WACRM Campaigns: Send now no longer fails while Meta refuses uploads (2026-12-14, on `paypal`)

- **What (owner, 2026-12-14):** production, campaign `2cf2a198…`: Batch 1's Send now (1 store left)
  answered "Could not send: WhatsApp refused the header file: Something went wrong".
- **Cause: Meta.** Every send uploaded the campaign's header picture to Meta again, and Meta's
  `POST /<phone id>/media` answered **HTTP 500 #131000 "Something went wrong"** for every file from
  the TejoTime number (+91 79907 17045).
  - Reproduced with preprod's credentials: the real 351 KB JPEG, a 1×1 PNG, plain curl, and API
    v23.0 and v24.0 all failed.
  - The number itself reads CONNECTED, quality GREEN.
  - The picture uploaded on 12-11 (`1688963866197236`) was still on Meta.
  - No Meta incident was published. Trace ids for a Meta ticket: `A9LWdReJ9VKFQnQcTK9fBh7`,
    `AGzIHTRW2PTW7QzDyTY_dGB`.
  - Nothing was queued, so no store lost a try.
- **Fix** (docs/wacrm.md §8a step 4):
  - **Reuse:** a campaign reuses its last upload's media id while it is under 25 days old, the same
    file, and still on Meta (`reusableHeader`, `campaignHeader`). There is no migration: the id is read
    from the campaign's newest `whatsapp_batch` and its messages' `components`, so the production
    campaign picks up Batch 1's 12-11 upload at once.
  - **Logging:** refused uploads are now logged with Meta's code and `fbtrace_id`.
  - **Wording:** the 502 says whose side the problem is on and that nothing was sent
    (`headerUploadError`, broadcasts too).
- **Tests:**
  - **Unit:** `wacrm-campaign.test.ts` (the rule), `whatsapp-wacrm-client.test.ts` (the refusal's
    fields and log) and the new `wacrm-header-upload.test.ts` (the words). Whole suite: 91 files,
    1401 passed.
  - **The new E2E script:** `smoke-wacrm-campaign-header.mjs`. It ran on a throwaway Postgres 16 in
    Docker, with Meta and the bucket played by the script. 26 passed, 0 failed. On the code before the
    fix, 11 failed, Batch 2 with the owner's exact message.
  - **The existing E2E script:** `smoke-wacrm-campaigns.mjs` on the fix: 107 passed, 0 failed.
- **Not changed:** a broadcast's Retry still uploads its header again (`broadcasts.service.ts`
  `retryFailed`), so it fails the same way while Meta is refusing uploads.
- **Deploy:** backend only. No migration, no env change.

### MailCRM: no "Mailbox sync failed" for a short Zoho blip (2026-12-14, on `paypal`)

- **What (owner, 2026-12-14):** production's Notifications showed three "Mailbox sync failed —
  support@tejotime.com" (tag "Mailbox login failed") about 11–12 hours before 09:29 IST.
- **Cause:** not the password or the settings. Preprod logged the same thing in the same window
  (2026-12-13 15:20 and 15:40 UTC): "Failed to establish connection in required time", imapflow's
  15-second connect timeout to `imappro.zoho.in`. Zoho, or the way to it, was out on and off for about an
  hour, with good runs in between, and every run since has worked. Each good run cleared the error, so
  each later failure counted as a new outage and posted a new notice.
- **Fix** (`unibox/sync.ts`, `notifications.service.ts`; docs/mailcrm.md §5B.1):
  - A server out of reach is told once nothing has synced for 30 minutes or three runs, once per outage.
    A refused login, or a mailbox that never synced, is still told at once.
  - The notice gives the minutes and the last error. Its tag is now "Mailbox connection failed".
  - `535` no longer matches the digits of an address.
- **Tests:** `tests/unit/mailcrm-sync-failure.test.ts` runs the real sync against a local server that
  drops the connection, with the database stubbed. It failed on the old code (a notice 5 minutes after a
  good run). No smoke script: the smoke scripts run with IMAP off, and there was no throwaway database
  to hand.
- **Deploy:** backend and admin panel. No migration, no env change.

### WACRM Campaigns' daily limit is 250 (2026-12-12, on `paypal`)

- **What (owner, 2026-12-12):** the daily limit goes from 200 to 250 unique numbers in 24 hours.
- **Code:** `WHATSAPP_DAILY_CAP`'s default in `backend/src/config/env.ts` is now 250, and so is the
  wizard's fallback before its preview loads (`step-batches.tsx`). All four `backend/.env.*.example`
  files say 250. The limit is also a new campaign's default batch size, so new campaigns start at 250.
- **Deploy:** the env var wins over the default. If the server's environment (Coolify) sets
  `WHATSAPP_DAILY_CAP=200`, change it to 250 or delete it, then redeploy the backend. Keep it at or
  below the sender's messaging limit in WhatsApp Manager.
- **Existing campaigns** keep the batch size they were made with.

### Unit tests without stray 404s; the restore message says who can (2026-12-11, on `paypal`)

- **What (owner, 2026-12-11):** "fix it", for two loose ends:
  - the API-key form's Backups text (the entry below);
  - the flaky collision in the backend unit tests ("Flaky unit runs", two entries below).
- **The restore message** (backend `backup.routes.ts`, `api-keys.ts`):
  - On the four restore paths (staging a stored copy, and the three restore steps) an API key gets
    403 `FORBIDDEN` "Only the owner, signed in, can restore a backup; an API key cannot do it".
  - It used to say "Restoring a backup is done from the panel". The panel has had no restore screen
    since the Settings entry two below.
  - The key form's Backups area followed. Its write line is now "Change backup settings, run a
    backup, delete copies (not restore: only the owner, signed in, can restore)". It said
    "restoring needs the panel".
  - Nothing else changes: the same paths are closed to keys, and the owner's own sign-in restores.
- **The stray 404s:**
  - **Cause (macOS):** supertest listens on all interfaces, at a port the OS picks. The OS can hand
    it a port another test file's `127.0.0.1` stand-in holds, and the stand-in then answers.
  - **Fix:** `backend/tests/setup/loopback-servers.ts`, a setup file in `vitest.config.mts`.
    - Every server a test starts without a host listens on `127.0.0.1`. There the OS never hands
      out a port another `127.0.0.1` listener holds.
    - It wraps Node's `net.Server#_listen2`, a bind that happens at once, so supertest still reads
      its port straight after `listen`.
    - It fails the run if a later Node drops `_listen2`.
  - **Regression test:** `backend/tests/unit/test-servers.test.ts`, 3 tests.
- **Tests (run 2026-12-11):**
  - **`test-servers.test.ts`:** without the setup file, 2 of 3 fail (the listen binds `::`, and no
    `EADDRINUSE` comes). With it, 3/3 pass.
  - **Under load:** a helper process held 1,000 ports on `127.0.0.1` and kept listening on more.
    - With the setup file, 3 full runs passed 1384/1384.
    - Without it, 3 runs alternated with those each had 3 or 4 stray answers: 11 in all, in 10 files.
      The regression test's two designed failures are not counted.
  - **`mailcrm-api.test.ts`:** it checks the 403's message on all four paths. It failed on the old
    message, and the file passes 13/13.
  - **E2E:** `smoke-mailcrm-ops.mjs` now checks the same four paths for the exact message. It used to
    check for "panel".
    - On a throwaway Docker Postgres it passed 72/72.
    - Against the code just before (`f6e1b73`, same database and settings): 68 passed, 4 failed, the
      four restore checks.
  - **Whole suite:** 89 files, 1384 tests, both with `backend/.env` and without one (as in CI).
  - **Other checks:** `tsc` shows only the 4 known errors. ESLint on the changed files is clean; it
    ignores `scripts/`.

### MailCRM: AI, email verification and notification emails off the panel (2026-12-11, on `paypal`)

- **What (owner, later on 2026-12-11):** with screenshots of Settings → Features and Notifications →
  Preferences, "remove AI feature, Email verification, Email notifications".
  - Done as screens only, like the entry below. The routes, API-key scopes, n8n operations, jobs and
    data stay.
- **Panel:**
  - **Settings:** the tabs are Mailbox, General, Setup and Integrating.
    - The whole Features tab is gone: the AI reply classifier, the notification-email card and email
      verification.
    - An old `#features` link, or `?section=ai`, `verification` or `notifications`, opens Mailbox.
    - `SettingsAi.tsx` and `SettingsVerification.tsx` are deleted. The settings page no longer fetches
      `settings/ai`, `settings/email-verification` or `notifications/config`.
  - **Notifications:** All and Unread only; an old `?tab=preferences` opens All. A feature error's
    notification opens nothing, because its link went to the Features tab.
  - **Health:** five checks; the AI and email-verification checks are gone. `GET /health` still
    reports both.
  - **Leads screens:** no verification at all: no Verify all, no "Verify emails after adding", no
    Verified filter, no result badge and no polling. The Leads column is now "Enrollments".
  - **Behaviour change:** the panel never asks for an address check.
    - Adding and importing leads send no `verifyEmails`; the API's default there is off.
    - Recovery (one lead, bulk, or a CSV) sends `verifyEmail: false` / `verifyEmails=false`, because
      the API's default there is to check.
  - **Tour and tips:** they no longer point at the removed screens.
  - **CSS:** 19 rules and one selector that only those screens used are gone.
  - **API keys:** the form's Settings area still names AI and email verification. It says what a key
    can reach (backend `api-keys.ts`), and that is unchanged.
- **Backend:** one message. Verify all's 409 `VERIFICATION_OFF` told the caller to switch
  verification on in Settings → Features; it now names `POST /settings/email-verification`. A
  comment in `env.ts` follows. No test pinned the old wording.
- **n8n:** unchanged. Each of the three is now switched on through the API only:
  - AI: `POST /admin/mailcrm/settings/ai/:featureId`;
  - verification: `POST /admin/mailcrm/settings/email-verification` `{"enabled":true}`;
  - notification emails: `PUT /admin/mailcrm/notifications/config`.
- **Preprod** (read-only check, 2026-12-11): nothing is stranded.
  - There are no AI, verification or notification-settings rows, so all three are off.
  - Its 3 leads were never checked.
  - There are no feature-error or interest notifications.
- **Tests (run 2026-12-11):**
  - **Admin panel:** `npx tsc --noEmit`, eslint on the MailCRM files, `npm run build` and
    `npm run check:wacrm` pass.
  - **Browser check:** 62/62 (docs/mailcrm.md §11).
    - **Setup:** headless Chrome and a scratch script, against a throwaway Docker Postgres, the test
      API on its own port and a production build of the panel.
    - **Covers:** each removed screen and its old links, and the requests the panel sends (no
      `verifyEmails`; `verifyEmail: false` on recovery). It also checks that no page shows the removed
      screens' words, and that the API's log has no call to the removed settings.
    - **First run:** 56/62, from two bugs in the check and the API-key area text above.
  - **Backend, for the `VERIFICATION_OFF` wording:**
    - **Unit:** a new `mailcrm-extras.test.ts` test pins both messages. Run against the old wording it
      failed, and it passes now: the file is 41/41 (it was 40).
    - **Whole suite:** 88 files, 1381 tests on the second run. The first run had two stray 404s (the
      port collision in the entry below), in `mailcrm-routes` and `public-chat`; both pass alone.
    - **Other checks:** `tsc` shows only the 4 known errors, and eslint is clean.
    - **E2E:** `smoke-mailcrm-campaigns.mjs` gained the check (Verify all while off → 409 naming the
      route): 202/202, on its own throwaway database and API.
  - **Not run:** the n8n tests. The node is unchanged, and none of its tests reads this message.
- **The API-key form's Backups row** said "restoring needs the panel". That stopped being true when
  the backup screen went (the entry below). It is backend text, in `api-keys.ts`, and was fixed the
  same day (the entry above).

### MailCRM Settings: five sections off the screen; the verification key from env (2026-12-11, on `paypal`)

- **What (owner, 2026-12-11):** "remove unused Webhooks, MCP, Dev, Backups, encryption, Known IPs;
  enable verification".
  - Settings no longer shows **Webhooks, MCP, the Dev tab** (test mode and time offset), **Backups**
    (with the backup encryption card) **or Known IPs**. The owner chose "Settings screens only": the
    backend routes, jobs, tables, API-key scopes and n8n operations all stay.
  - **Email verification** is Mailtester Ninja only, with the key in env as
    `MAILCRM_MAILTESTER_API_KEY`, the same way the AI classifier reads Groq's. The custom
    verification API is gone.
- **Panel:**
  - Settings tabs were Mailbox, General, Setup, Features and Integrating; an old `#dev` link opens
    Mailbox. Features went later that day (the entry above).
  - `SettingsWebhooks.tsx`, `SettingsMcp.tsx`, `SettingsBackup.tsx` and `SettingsKnownIps.tsx` are
    deleted, and the settings page no longer fetches their data.
  - API keys lost the "MCP tools" preset. Their example address now comes from
    `settings/server-info`.
  - The test-mode banner turns test mode off itself, after a confirm, since the Dev tab that did it
    is gone. Health's test-mode issue has no link.
  - `SettingsVerification.tsx` was made to match `SettingsAi.tsx`: the on switch (which runs the
    connection test first), "Set from MAILCRM_MAILTESTER_API_KEY" or a warning, Test connection
    and the last error. Health warned when verification was on with no key, and a campaign's Verify
    showed only when both were there. All of that went later that day (the entry above).
  - Known IPs are still learned and skipped: the heartbeat in `McTabs.tsx` stays.
- **Backend:**
  - `verification.ts`:
    - Save takes `{ enabled }` and Test takes `{}`, both strict.
    - Switching on runs the test unless this key already passed one. That is recorded as
      `testedFp`, a fingerprint, never the key.
    - `/settings/email-verification/test-custom` is gone.
    - A row saved earlier keeps its provider and sealed key until its next save, which drops them.
      Nothing reads them.
  - `env.ts` adds `MAILCRM_MAILTESTER_API_KEY` (default blank) and `MAILCRM_MAILTESTER_URL` (tests
    only). The key is in the four `backend/.env*.example` files.
  - No migration.
- **n8n node:**
  - Update Email Verification is only on/off, and Test Email Verification has no fields.
  - Test Custom Verification is gone; the parity test lists it as excluded, with the reason.
  - README: 101 mapped, 10 left out. It also gained the missing Verify Tracking Domain row.
- **To deploy** (only if verification is to be switched on, which since the entry above is
  API-only):
  1. Put the Mailtester Ninja key in `backend/.env` and in Coolify's backend env as
     `MAILCRM_MAILTESTER_API_KEY`.
  2. Restart the API.
  3. Switch verification on with `POST /admin/mailcrm/settings/email-verification`
     `{"enabled":true}`.

  Without the key, verification stays off and nothing else changes.
- **The time offset** now has no screen. One set earlier (development mode only) still applies, and
  Schedule shows "offset N days". Reset it with `POST /admin/mailcrm/settings/time-offset`
  `{"timeOffsetDays":0}` on a development-mode API. Preprod has none: there is no `time_offset_days`
  row, nor a `test_mode` row (read on 2026-12-11).
- **Tests (run 2026-12-11):**
  - **Unit:**
    - `mailcrm-extras.test.ts`: verification block rewritten, 40 tests.
    - `mailcrm-routes.test.ts`: +1, 18 tests. Its `exec` stub got typed parameters, so the new
      test adds no TS2493; `tsc` is back to the 4 known errors.
    - The MailCRM files are still 14 files / 249 tests. The whole suite,
      `MAILCRM_MODE=production MAILCRM_PANEL_URL= npm test`, passed: 88 files / 1380 tests.
  - **E2E:** `smoke-mailcrm-campaigns.mjs` now runs verification through a Mailtester stand-in.
    - Start the API with `MAILCRM_MAILTESTER_API_KEY=smoke-mailtester-key
      MAILCRM_MAILTESTER_URL=http://127.0.0.1:9197/ninja`.
    - Result: 201 passed, 0 failed, on a throwaway Docker Postgres and a fresh API.
  - **n8n:**
    - Static checks pass: 15 resources, 123 operations; 101 of Quickly's 111 mapped, 10 left out.
    - The live test (`test/live.mjs`), against that API with keys of two scopes and a mail sink:
      64 passed, 0 failed, in 169 API calls.
    - Its first run had 2 failures from the AI change below: two steps still called
      `listAiProviders` and the `getAiProviders` dropdown. They now check the env-based AI settings
      instead.
    - Inbox → Send Email needs a mail sink, because test mode never simulated an Inbox reply.
      Without one it fails with ECONNREFUSED; the test's header says so now.
  - **Admin panel:** `tsc`, eslint on MailCRM and `npm run build` pass. The build passed again
    after the CSS cleanup, and `npm run check:wacrm` passes.
  - **Not covered:** no browser test of the Settings screens.
- **Flaky unit runs (not from this change; fixed the same day, see the first entry):**
  - **What:** 1 of 3 full runs, and 4 of 6 runs of the 14 MailCRM files alone, had a supertest
    request answered 404 on a random route (`login-rate-limit`, `mailcrm-routes`, `mailcrm-api`).
    Every file passes alone.
  - **Cause, shown on this Mac with two node processes:**
    - supertest listens on all interfaces at an OS-chosen port, and several unit files keep
      `127.0.0.1` stand-ins open in other workers.
    - Once the port counter wraps, an all-interfaces listen is handed a port a loopback stand-in
      already holds. It got all 200 such ports in one test run.
    - The loopback socket then answers requests to `127.0.0.1:<port>`.
  - **Fix (done 2026-12-11, the first entry):** every server a test starts listens on `127.0.0.1`
    (`backend/tests/setup/loopback-servers.ts`).
- **CSS:** what only the removed screens used is gone from `admin-panel/src/app/(admin)/globals.css`.
  - That is 36 rules, plus two selectors (`.mc-webhook form > …`) taken out of a rule still in
    use.
  - They held 23 classes (backup, webhook, verification wizard, known-IP, MCP), plus the webhook
    dot's `.mc-dot.is-on` / `.is-off`.
  - Each class was checked for no use anywhere in `admin-panel/src`, including class names built
    at runtime.

### MailCRM: the Unibox is called Inbox (2026-12-11, on `paypal`)

- **What (owner, 2026-12-11):** everything a person reads says "Inbox":
  - the tab and the page, now at `/mailcrm/inbox` (moved from `mailcrm/unibox/`). `next.config.ts`
    redirects the old `/mailcrm/unibox` there with a 307, keeping `?thread=`;
  - every string in `admin-panel/src/i18n/en.json` (values only, the keys stay), the lead page's
    links, and Settings → Setup's "Inbox sync";
  - the API-key area label (`api-keys.ts`), and the n8n node's resource, operation names,
    descriptions and README.
- **Kept as `unibox`, on purpose:** code and file names (`UniboxView`, `unibox/`), the API paths
  (`/admin/mailcrm/unibox/*`, `/mailcrm-api/unibox/*`), the API-key scope `unibox:*`, the n8n values
  (`unibox`, `getUniboxSettings`), the live events and the Settings section id. Keys, workflows and
  MCP clients made before keep working. docs/mailcrm.md §1 has the decision.
- **Checked:**
  - admin panel: tsc, eslint and `npm run build`;
  - backend: MailCRM unit tests 249/249;
  - n8n: `npm test`;
  - a browser check against a throwaway API: 34/34 (docs/mailcrm.md §11).

### MailCRM: mail scanners' opens and clicks are not counted (2026-12-11, on `paypal`)

- **Why (owner's live test):** a "Link clicked" notification arrived for a link nobody clicked.
  - It was Zoho, MailCRM's own mail provider: it follows every link in a message that lands in the
    mailbox, ~20 s after it lands. A lead's reply quotes our email, tracked links included.
  - The fetch came from 103.89.75.x (AS56201) with a made-up Windows Chrome 121, 19–20 s after both
    replies that quoted our link, and never at any other time.
  - Google's delivery-time scanner also made an "Email opened" ~18 s after every send, before anyone
    opened the email. Its user agent is a made-up 2015 Edge followed by a second "Mozilla/5.0".
- **Change:** `backend/src/modules/mailcrm/mail-scanners.ts` (`mailScanner`), used by
  `tracking-events.ts`.
  - Google's scanner (by user agent; opens and clicks) and clicks from Zoho's networks (every
    prefix Zoho announced on 2026-12-11, from RIPEstat) get the GIF or the redirect but no row, no
    event and no notification. Each skip is logged at info.
  - Opens from Zoho's network still count (Zoho Mail may proxy a reader's images), as do Gmail's
    image proxy and everything else. No migration. docs/mailcrm.md §1, §5A.3, §14.
- **Not covered:** other companies' scanners (Microsoft Safe Links, Mimecast …) and Apple Mail
  Privacy Protection's opens.
  - A general fix would be a hidden trap link that only machines follow. It is not built: it adds an
    invisible link to every email.
  - Events recorded before the change (the live test's) stay.
- **Tests:**
  - Unit: `mailcrm-scanners.test.ts`, 12 tests.
  - `smoke-mailcrm-tracking.mjs` gained a scanner section. On the old code it ran 24 passed,
    5 failed; with the fix, 29/29.
  - The whole backend suite: 88 files, 1380 tests passed.

### MailCRM: Start button; tracking links on the app address only (2026-12-11, on `paypal`)

- **Start (owner, 2026-12-11):** adding leads used to queue and send them at once.
  - The panel now creates a campaign paused, shown as "Not started" (`paused && emailsSent === 0`).
    A Start button sits where Pause is.
  - Leads added before Start wait with no queue slot; Start (`PATCH paused:false`) queues them.
    After Start, an added lead is queued at once.
  - A duplicate starts not started too. The API's own default stays unpaused for API-key, MCP and
    n8n clients. No migration was needed. See docs/mailcrm.md §1 and the campaign page.
- **Tracking (owner, 2026-12-11):** the Beacon relay and DNS setup (tracking hostname per mailbox)
  were removed from the backend, the panel, Health, the n8n node and env. Every link uses the
  API's address (docs/mailcrm.md §5E.3).
  - Their columns and `mailcrm_tracking_domain_pending` stay in the database, unread; no migration.
  - `beacon.ts`, `tracking-domains.ts` and `tracking-setup.routes.ts` are deleted. `/settings/server-info`
    moved to `settings.routes.ts`.
  - A `trackingDomain` in a mailbox edit is now a 400.
- **Also fixed:** the open pixel is sent with `Cross-Origin-Resource-Policy: cross-origin`. Helmet's
  same-origin default made webmail refuse the image.
- **Tests:**
  - `smoke-mailcrm-campaigns.mjs` gained a Not started section.
  - `smoke-mailcrm-tracking.mjs` was rewritten to prove the removal through a real send.
  - Unit: `mailcrm-tracking.test.ts` rewritten, `mailcrm-routes.test.ts` +3, and the n8n static
    checks.
- **Tried for real once:** a Gmail open, click and reply through a public tunnel to a local API
  (docs/mailcrm.md §14).

### MailCRM: AI provider from env, no "Email sent" notifications (2026-12-11, on `paypal`)

- **What (owner, 2026-12-11):**
  - Settings → Features → AI takes its provider from the env already in use: Groq, with
    `AUTOFILL_API_KEY` and `AUTOFILL_MODEL`. The provider, model and key inputs are gone. (The
    whole card went later that day: the first entry above.)
  - A sent email no longer makes a notification. 50 scheduled sends made 50 of them.
- **Backend:**
  - `ai/classifier.ts`: `AI_ENV` / `envAiCredentials()`. Save takes `{ enabled }` only. Switching on
    runs the test when the env's settings haven't passed one. Verify takes `{}`. The provider and
    model routes are gone.
  - A feature row saved earlier keeps its old provider and sealed key until its next save, which
    drops them. Nothing reads them.
  - `notifications.service.ts`: `SILENT_EVENTS = ['email.sent']`, checked at enqueue and in the job.
- **Panel:**
  - `SettingsAi.tsx` shows the provider, model and key read-only.
  - Notification preferences no longer offer "Email sent", with a note saying so.
- **n8n node:** Update AI Feature is only on/off; Test AI Feature has no fields. Get AI Providers and
  Get AI Models are gone (listed as excluded in the parity test).
- **Tests:**
  - Unit: `mailcrm-extras.test.ts` (AI block rewritten) and `mailcrm-insight.test.ts` (3 new; 2 of
    them fail on the old code).
  - New `scripts/smoke-mailcrm-ai.mjs`.
  - `smoke-mailcrm-send.mjs` gained a NOTIFICATIONS section.
  - n8n static checks.
- **Not done:** no real Groq call was made (the smoke ran with the key blank on purpose). "Email
  sent" notifications already in the database were left alone.

### WACRM Campaigns: a date and time for each batch (2026-12-11, on `paypal`)

- **What (client, 2026-12-11):** the Batches step lists every batch (its number, store count and, under
  Show stores, exactly which stores), and each batch gets its own date and time, editable after creation
  too. docs/wacrm.md §8a "The schedule".
- **Client choices:**
  - The defaults are 10:00 in the campaign's zone: Batch 1 today if 10:00 is still to come, else
    tomorrow, then a day apart.
  - The daily auto-send switch is gone. A batch with no time goes by hand (Send now), and batches still
    go in order.
  - Editing a time changes that batch only. "Reschedule the rest" sets every later unstarted batch a
    day apart from it.
- **Built:**
  - Migration **0059**: `wacrm_campaign_batch.scheduled_at`, with a backfill for 0058 auto-send campaigns.
  - The sweep sends the next batch once its time has come.
  - `PATCH /campaigns/:id/schedule`; the create takes `schedule`; `withOrder` on the audience.
  - The panel's batch list (`batch-schedule.tsx`), the campaign page's Goes column, the edit dialog and
    the Schedule card.
  - `src/wacrm/lib/campaign-schedule.ts`, the panel's import-free copy of the rules.
- **Deploy:**
  - **0059 must run before the new backend**, on preprod and, with 0058, on production.
  - The old auto-send columns stay, so the image from before 0059 runs on the new schema during a deploy.
  - Backend and admin panel go together: the new panel sends `schedule`, which the old API refuses
    (400), and the old panel sends `autoSend`, which the new API refuses.
- **Verified (run, 2026-12-11, local throwaway Postgres, never the preprod database):**
  - 0059 on a fresh database; its backfill on made-up 0058 campaigns (23:59 Kolkata → today; New York's
    passed 00:00 → tomorrow; a started batch keeps its start; a claimed day → tomorrow; by-hand and
    cancelled stay null); a second run changed 0 rows. Rolled back.
  - `wacrm-campaign.test.ts` 51 + `wacrm-campaigns-routes.test.ts` 19 passed.
  - `npm run test:wacrm-campaigns`: 432 passed. `npm run check:wacrm` passed.
  - `smoke-wacrm-campaigns.mjs`: 107 passed, 0 failed. The first run had 4 failures: the script itself
    went one call over the 30-an-hour batch limiter, so "Send only N" got a 429. The create-with-
    `autoSend` 400 moved to the route unit test, and the script now spends exactly 30.
  - Backend `tsc`: only the 4 old TS2493 errors; eslint clean. admin-panel: `tsc` clean, eslint 0 errors
    (2 old warnings), `npm run build` passed.
  - `smoke-wacrm.mjs` (the Broadcasts regression), on a fresh database: 163 passed, 0 failed, as before.
  - `npm test`: 87 files, 1368 passed on a quiet machine (`MAILCRM_MODE=production MAILCRM_PANEL_URL=`).
    While a smoke test loaded the machine, router-walk tests in `wacrm-routes`, `mailcrm-api`,
    `mailcrm-routes` and `optional-store-data` sometimes failed with a 404. Each passed alone and in the
    quiet run. The cause was not found; none of those four test files changed here.
- **Not verified:** the screens in a browser (there is no browser test), and a real Meta send.
- **Preprod database:** **0059 applied** (2026-12-11, at the client's request); it was the only pending
  file. The one campaign there had the old auto-send off, so the backfill gave it no times: its
  Batches 2–3 are by hand until a time is set. Production was not touched (it needs 0053–0059).

### WACRM Campaigns: one template to many stores, a batch at a time (2026-12-11, on `paypal`)

- **What (client, 2026-12-11):**
  - A new **Campaigns** item right under Broadcasts in WACRM, which leaves Broadcasts unchanged.
  - A campaign is cut into batches of N, each sent with "Send now" (next batch only) or by a daily
    auto-send. The same day the auto-send became a time per batch (0059, the entry above).
  - It has its own store tick list, counts, retries by Meta's error code, Pause / Resume / Cancel /
    Duplicate, and a CSV.
  - Write-up: docs/wacrm.md §8a.
- **Client choices:** search + tick list only; stores only; the existing Interested flag; manual
  retries. The env var is `WHATSAPP_DAILY_CAP` (the spec said `WA_DAILY_CAP`).
- **Deploy:**
  - Migration **0058** sorts after MailCRM's 0053–0057, which production does not have.
  - Add `WHATSAPP_DAILY_CAP` (default 250) at or below the sender's Meta tier.
  - Backend and admin panel go together: the panel reads the new `/admin/wacrm/campaigns` routes and
    History's `campaignId`.
- **WhatsApp Messaging changed a little:**
  - History lists campaign sends under "<campaign> · Batch N" and opens the campaign.
  - `POST /admin/whatsapp/batches/:id/cancel` refuses a campaign send (409 `CAMPAIGN_SEND`).
- **Verified (run, 2026-12-11, local throwaway Postgres, never the preprod database):**
  - `npm test`: 87 files, 1378 passed, run with `MAILCRM_MODE=production MAILCRM_PANEL_URL=`. The local
    `backend/.env`'s MailCRM settings fail some MailCRM tests otherwise. After the History change, the
    17 WhatsApp / WACRM files passed again (323).
  - Backend `tsc`: only the 4 old TS2493 errors. Backend eslint is clean.
  - `smoke-wacrm-campaigns.mjs`: 91 passed, 0 failed.
  - `smoke-wacrm.mjs` (the Broadcasts regression): 163 passed, 0 failed on a fresh database. It was run
    before the History / cancel change.
  - `smoke-whatsapp-marketing.mjs`: 73 passed, 0 failed, after it.
  - `npm run test:wacrm-campaigns`: 80 passed. `npm run check:wacrm` passed.
- **Fixed after the first try on preprod (2026-12-11):**
  - **The symptom:** the Contacts step said "Could not load the stores" and "Could not count the
    stores".
  - **The cause:** the panel sent `templateId`, the strict route wants `template_id`, and both calls
    were a 400. The smoke test posts to the API itself, so it never saw the panel's body.
  - **The fix:** every Campaigns request body is now built in
    `admin-panel/src/wacrm/lib/campaign-requests.ts`. `npm run test:wacrm-campaigns` checks each one
    against the routes' own definitions (`backend/src/modules/wacrm/campaigns.schemas.ts`), and the
    route test pins the server side.
  - **The check:** before the fix, 3 failed with the same "Unrecognized key 'templateId'"; after it,
    80 passed.
  - admin-panel: `tsc` clean, eslint 0 errors (2 warnings in Campaigns, the same load-in-effect pattern as
    Broadcasts), and `npm run build` passed.
- **Not verified:** the screens in a browser (there is no browser test in the repo), and a real Meta
  send.
- **Preprod database (2026-12-11):**
  - **0058 applied** (2026-12-11, at the client's request): the three `wacrm_campaign*` tables and
    `whatsapp_batch.campaign_id` are there. Production was not touched.
  - The two image templates `tejotime_intro` / `tejotime_intro_v2` now have their own header image,
    stored with `scripts/wacrm-template-image.ts` (docs/wacrm.md §9), so neither wizard asks for an
    image URL. Production needs the same command once.
- **Left as is:** the History badge's tooltip still reads "A WACRM broadcast" for a campaign send. Its
  text is in `admin-panel/src/i18n/en.json`, which was being edited for MailCRM at the same time.

### Customer names and phones are encrypted (2026-12-08, on `paypal`)

- **What (client, 2026-12-08):** after a store worried about leaks, names and phones are encrypted in all five
  tables that hold them, and the admin panel and its API show neither. Write-ups:
  docs/customer-data-encryption.md (with the go-live steps) and docs/admin-customer-data.md.
- **Needs a new secret, `ENCRYPTION_DATA_KEY`.** The API does not start without it, so **local backends stop
  starting** until it is in `backend/.env`. Nobody has made a key yet, and preprod and production hold plain
  text until the steps in the doc are followed.
- **Verified (run, 2026-12-08, throwaway local database):**
  - `npm test`: 72 files, 1055 passed. Backend lint is clean; `tsc` shows only the 4 old errors.
  - `smoke-customer-encryption.mjs`: 67 passed, twice running.
  - The existing scripts, with encryption on: rest, socket, selfservice, my-appointments, recurring,
    recurring-edit, booking-guards, book-appointment, due-list, checkin-sms, whatsapp (both modes),
    checkout-addons, commission, card-payments, tips, payment-method, and the database ones (due-list,
    no-overlap, recurring-sweep, wacrm-webhook, seatless, commission). All passed.
  - admin-panel eslint has no errors; `tsc` has none outside the stale generated `.next`.
  - **Not run:** the admin panel in a browser, and `next build`.
- **Left alone:** the server logs still show customers' numbers (docs/customer-data-encryption.md, "Known gaps").

### Admin panel: the Customer tabs are gone (2026-12-08, on `paypal`)

- **What (client, 2026-12-08):** remove the customer lists from the admin panel, after a store worried its
  customers' data could leak. Write-up, and what an admin can still see: docs/admin-customer-data.md.
- **How:** removed the sidebar's Customers page, each store's Customers tab, Reports' Customer tab, and the
  dashboard search box that opened the page. The names left in Visits and Reports, and the backend's
  endpoints, went with the encryption above.
- **Verified (run, 2026-12-08):**
  - `tsc` (without `.next`, whose generated `validator.ts` was corrupt), eslint (0 errors), `check:wacrm`.
  - The panel on `next dev` against a stub API: the removed pages are 404, the rest load, and three
    screens were looked at in headless Chrome.
  - **Not run:** `next build`. No automated test: the admin panel has no test runner.
- **To ship:** deploy the admin panel.

### WACRM broadcasts: cost in rupees, preview follows the theme (2026-12-08, on `paypal`)

- **What (client, 2026-12-08):** show Meta's charges in rupees, and stop the wizard's message preview
  being dark in light mode. Write-up: docs/wacrm.md §8 "Cost" and §11.1.
- **Rupees:** the rates in `backend/src/config/whatsapp-pricing.ts` are now Meta's own INR list rates of
  2026-10-01, read from Meta's download, not converted dollars. Amounts round to the paisa, so the lines
  + GST add up to the total.
  - The cost DTO's fields are renamed `*Usd` → `*Inr`, so **the backend and the admin panel must deploy
    together**. No migration.
- **Preview:** `step3-personalize.tsx` had a hardcoded `#0e1a12`. It now uses theme colours and the
  Inbox's sent bubble.
- **Verified (run, 2026-12-08):**
  - `npm test`: 1019 of 1020. The one failure was `wacrm-routes`' 403 matrix hitting its 60 s timeout
    under load; that file passes on its own.
  - `smoke-wacrm.mjs` on a throwaway database: 152 passed, 0 failed.
  - The real wizard and history in headless Chrome, light and dark.
  - admin-panel `tsc` and eslint (no errors), `check:wacrm`.
- **Still to do:**
  - **By 2026-12-31 (Meta, not code):** Meta's pricing page says businesses whose Sold-To country is
    India must move their WhatsApp accounts to INR billing, or Meta stops delivering from 2027-01-01.
  - **On 2027-01-01:** raise the North America rates (docs/wacrm.md §8).

### WACRM auto-reply goes right away, with a gap instead of 24 hours (2026-12-04, on `paypal`)

- **What (client, 2026-12-04):** replace the 24-hour limit with this scenario, at 5 minutes: chat till
  4:40, then 4:45 → auto-reply at once, 4:46 → none, 4:50 → auto-reply at once.
  - Asked "right away or wait for a person first", the client chose **right away**. So the first
    "hi" gets it at once too.
  - This reverses 2026-12-03's "wait for a person" (below).
  - Write-up: docs/wacrm.md §6a.
- **Rule:** a store's message gets the auto-reply within seconds, unless we wrote to that store in
  the gap before it. "We wrote" is a person's reply, or the auto-reply itself.
  - The gap is the Settings → Inbox minutes (`reply_target_minutes`), still the dashboard's "late"
    line.
  - No daily limit.
  - A message within the gap never gets one, even if nobody answers it afterwards.
- **How:** `auto-reply.service.ts` only (no migration).
  - The sweep runs every 5 s (was 15).
  - `autoReplyTiming` is rewritten: `due` / `recent` / `answered` / `late`. Late means over 60 min
    old by Meta's clock; it was wait + 60.
  - The candidate SQL and the claim both apply the gap. The claim stamps `last_auto_reply_at` with
    the answered message's `last_inbound_at`, not `now()`. Otherwise the sweep's seconds would make
    4:45 → 4:50 read as under 5 minutes.
  - The Settings card's wording and doc comments changed (`messages/en.json`, `auto-reply-card.tsx`);
    its fields and the API did not.
- **Verified (run, 2026-12-04):**
  - backend `vitest`: 69 files, 1005 tests pass. `wacrm-auto-reply.test.ts` was rewritten (11 tests,
    including the client's example); the WACRM files are 9 files, 167 tests.
  - `tsc --noEmit` shows only the 4 known TS2493 errors. eslint is clean on the card.
  - `smoke-wacrm.mjs` 145/145, on a throwaway local DB (`wacrm_autoreply_smoke`, migrated and then
    dropped) with the API on :8081. The auto-reply section was rewritten (21 checks): a first message
    was answered in 2.6 s, then none within the minute, then one each after it.
  - **Not run:** admin-panel `tsc --noEmit` (only JSON strings and comments changed there).
  - Not clicked through in a browser or on a real WhatsApp number.
- **To ship:** deploy the backend and the admin panel. No migration.

### Login limit counts wrong passwords only (2026-12-04, on `paypal`)

- **What (client, 2026-12-04):** the admin panel's sign-in said "Too many requests". The client's
  rule: "only apply on wrong password, 10 attempts per 5 minutes per key". Write-up:
  docs/12-rate-limiting.md §7.
- **Cause:**
  - every attempt counted, successful ones included;
  - admin login posts `mobile` and `loginKey` read only `phone`, so every admin shared
    `<admin-panel server IP>:nophone`, one bucket of 10 for the whole platform.
- **How:** `backend/src/middleware/rate-limit.ts` only.
  - `login` and `loginIp` use `skipSuccessfulRequests` with
    `requestWasSuccessful = status !== 401`, so only a 401 counts.
  - `loginKey` reads `phone ?? mobile`.
  - No client changed: owner-web, the app and the admin panel already show the API's
    "Too many requests".
- **Verified (run, 2026-12-04):**
  - `tests/unit/login-rate-limit.test.ts`: 9/9 pass. Against the old limiter: 6 failed, 3 passed.
  - `scripts/smoke-login-limit.mjs`, on a fresh API (:8090) with a throwaway local DB, migrated,
    seeded and then dropped: 12/12 pass. Against the old limiter: 8 failed.
  - The full backend suite: 69 files, 1003 tests pass. `tsc --noEmit` shows only the 4 known
    TS2493 errors. eslint is clean.
- **Not done:** owner-web and the admin panel still don't pass the browser's IP on, so `loginIp` and
  `global` are shared by every user of a BFF (docs/12-rate-limiting.md §7, "Still open").
- **To ship:** deploy the backend. No migration is needed. Restarting the API also clears any 429
  already showing.

### WACRM wears the admin panel's colours (2026-12-04, on `paypal`)

- **What (client, 2026-12-04):** "match the theme with our admin-panel". WACRM had the CRM's violet
  accent, grey surfaces and a purple "WACRM" chat icon. Now its light mode is the admin panel's slate
  and blue, and its sidebar's title is the text "WhatsApp CRM". The client chose to **keep dark
  mode**, recoloured in the same slate and blue. The TejoTime logo was put in the sidebar too, and the
  client had it removed the same day ("remove the logo dont need to show it"): **no logo**.
  Write-up: docs/wacrm.md §1 ("Look") and §11.1.
- **How:**
  - **Tokens:** `app/(wacrm)/wacrm.css` lost its five accent blocks. Its light block is a
    hand-copy of `app/(admin)/globals.css` `:root`, with each line naming its admin token, and
    the dark block is the same palette one step darker. `lib/themes.ts` has one theme id,
    `"tejotime"`.
  - **Chrome:** a white 264px sidebar with the admin's active item, and a white top bar.
  - **UI kit:** cards with a border and `--shadow-sm`, white inputs, and a real hover on the
    default button.
  - **Charts:** the dashboard chart is blue then teal.
  - Nothing under `app/(admin)` changed.
- **Guard:** `npm run check:wacrm` now also compares 23 light colours with the admin panel's,
  following `var()` chains. So a change to the admin palette fails it until `wacrm.css` follows.
- **Verified (run, 2026-12-04):**
  - `check:wacrm`: 171 files clean, palette matches (23 colours). It was shown to fail on a scratch
    copy, both with two admin colours changed (4 problems listed, exit 1) and with the light block
    missing.
  - eslint on the 13 changed WACRM files: 0 errors and 0 warnings, once the logo was out.
  - The editor's TypeScript server showed no problems.
  - **Not run:** admin-panel `tsc --noEmit` and `next build`, because the machine had 0.7 GB of RAM
    free. No theme id is written out anywhere in the code, so the one-id change carries no type risk;
    run both before merging.
  - **Not looked at in a browser:** a visual change, with no browser test in the repo (CLAUDE.md §12.3).
    Check `/wacrm` in light and dark next to an admin page.

### WACRM auto-reply waits for a person first (2026-12-03, committed in 9f0a955; superseded 2026-12-04, above)

- **What (client, 2026-12-03):** the client expected Settings → Inbox's "Reply time target" (5 min) to
  send the auto-reply when nobody answered in time; it only coloured the dashboard, and the
  auto-reply went straight away. Now the auto-reply waits that many minutes and goes only if nobody
  on the team replied. The "Reply time target" card is gone, and its minutes are the "Send it if
  nobody has replied within" field in the Auto-reply card. The dashboard still calls a chat late after
  the same minutes. Write-up: docs/wacrm.md §6a.
- **How:** the webhook no longer sends it. `autoReplySweep` (`auto-reply.service.ts`, scheduler,
  every 15 s) answers chats whose store's first unanswered message is older than the wait. Its newest
  message must be less than the wait + 1 h old. The claim re-checks "still waiting".
- **Changed rule:** a person's reply earlier in the chat no longer blocks it for 24 hours (that is why
  the client got nothing after five messages). Still once per store per 24 h, and no Stop or
  opted-out stores. A chat a person **closed** without replying gets none.
- **No migration:** the wait is 0048's `reply_target_minutes`.
- **Verified (run, 2026-12-03, throwaway DB `tt_wacrm_autoreply`, API on :8081):**
  - `smoke-wacrm.mjs` 147/147: the auto-reply section was rewritten, with 23 checks on the real
    clock. With a 1-minute wait a store got it after 64 s, and nothing before;
  - backend `vitest` 68 files, 994 tests (`wacrm-auto-reply.test.ts` new, 9);
  - backend and admin-panel `tsc --noEmit` clean, eslint clean on the changed files, `check:wacrm`
    clean.
  - Not clicked through in a browser.

### WACRM: one currency per pipeline, and a calendar for the close date (2026-12-03, committed in a459d53)

- **What (client, 2026-12-03):** the board showed ₹ deals as "US$" totals, because each deal picked
  its currency while every total used the one default currency. Now New Pipeline asks for the
  currency, Manage Pipelines can change it, and the deal form has no currency field: a deal is
  always in its pipeline's currency. The Expected Close Date opens a month calendar. Write-up:
  docs/wacrm.md §9a.
- **Migrations 0049 and 0050 were applied to preprod on 2026-12-03** (the user's go-ahead). A
  read-only check after it found one pipeline ("Sales Pipeline", INR, 2 deals), no deal in another
  currency than its pipeline, and all five new constraints. Preprod's default currency is INR. The
  "US$" in the client's screenshot was the panel's USD fallback while `/me` failed for want of 0049.
  Production still needs both.
- **Verified (run, 2026-12-03, throwaway DB `tt_wacrm_autoreply`, API on :8081):**
  - the backfill on planted pipelines: the majority currency, a tie to the newest deal, the default
    for an empty one, and ¥300 → $300.00; a re-run of the file changes nothing;
  - `smoke-wacrm.mjs` 142/142 (17 new);
  - `wacrm-routes.test.ts` 38/38 (3 new);
  - `npm run test:wacrm-dates` 22/22 (new);
  - backend and admin-panel `tsc --noEmit` clean, eslint clean on the changed files (two "unused
    disable" warnings were already there), `check:wacrm` clean.
  - Not clicked through in a browser.

### WACRM auto-reply (2026-12-03, committed in a459d53; made to wait for a person, above)

- **What:** Settings → Inbox → Auto-reply. One fixed text, sent back when a store writes to the WACRM
  number: once per store every 24 hours, never within 24 hours of a person's reply, never for a Stop,
  an opted-out store or a message delivered over an hour late. Write-up: docs/wacrm.md §6a.
- **Migration 0049 (`0049_wacrm_auto_reply.sql`) was applied to preprod on 2026-12-03.** A backend
  with this code answers 500 on WACRM's `/me` and `/settings` against a database without it (both
  read the new columns), so apply it before deploying this code anywhere else.
- **Verified (run, 2026-12-03, throwaway DB `tt_wacrm_autoreply` on local Postgres 18, API on :8081):**
  `smoke-wacrm.mjs` 125/125 (18 new); `smoke-wacrm-webhook-db.ts` 38/38; backend `vitest` 67 files,
  982 tests; admin-panel `tsc --noEmit` clean, eslint clean on the changed files, `check:wacrm` clean.
  Not clicked through in a browser.

### WACRM: the WhatsApp CRM inside the admin panel, Phase 1 (2026-12-02)

- **What:** the open-source "CRM Template for WhatsApp" (ArnasDon/wacrm, MIT), which the platform
  owner ran as a separate Supabase app (`Desktop\Tejotime\wacrm`), now lives at admin panel →
  **WACRM**. It sits below WhatsApp Messaging and is **platform owner only**. Write-up:
  [docs/wacrm.md](../../docs/wacrm.md).
  - **It runs on:** TejoTime's backend, Postgres, stores and the one WhatsApp webhook. There is no
    Supabase.
  - **Screens:** full screen, with its own sidebar and dark theme.
- **Phase 1 (on `paypal`):**
  - **Dashboard, Inbox, Notifications, Pipelines.**
  - **Contacts:** the stores, read-only. Name = the super owner, Company = the store, Phone = its
    WhatsApp number. No demo stores.
  - **Broadcasts:** `whatsapp_batch` with `source='wacrm'`, through WhatsApp Messaging's sender and
    exclusions.
  - **Settings:** Overview, Meta-synced Templates (with TejoTime's own templates locked), Quick
    replies, Inbox, Fields & tags, Deals & currency, and a read-only Team.
  - **Not started:** Phase 2 (Automations, Flows) and Phase 3 (AI Agents).
- **Client decisions (2026-12-02):**
  - no adding, importing or editing contacts;
  - WhatsApp credentials come from env, with no settings screen;
  - removed: Your profile, Login & security, Appearance, API keys;
  - the inbox may message an opted-out store, but broadcasts skip it.
- **Migration 0048 must run before the new backend image.** It was **applied to the preprod DB on
  2026-12-02**, at the user's request: `npm run migrate` from a laptop, leaving 0001–0048 applied.
  - Before that, a local backend on this branch against preprod answered 500 on
    `/admin/whatsapp/failed/count`, which reads `whatsapp_batch.source`. The admin layout asks for
    it on every owner page, the same failure 0047 had.
  - Checked afterwards, read-only: 0048 recorded, 17 `wacrm_*` tables, and that endpoint's query
    runs.
- **New env:** `WHATSAPP_WABA_ID` (the template manager; blank = read-only), and `WHATSAPP_APP_ID`
  (optional; media template headers).
- **Meta and bucket setup for go-live:**
  - the token needs `whatsapp_business_management`;
  - subscribe the webhook fields `message_template_status_update` and
    `message_template_quality_update`;
  - the bucket's CORS must allow PUT and GET from the admin origin;
  - a separate `WHATSAPP_MARKETING_PHONE_NUMBER_ID` is recommended.
- **Verified (run, 2026-12-02, throwaway DB `tt_wacrm_test` on local Postgres 18, API on :8081):**
  - **Backend tests:** `npm test` 66 files, 960 pass. 7 of them are new WACRM files, with 131 tests.
  - **Smokes:**
    - `smoke-wacrm.mjs` 83/83;
    - `smoke-wacrm-webhook-db.ts` 38/38;
    - regression: `smoke-whatsapp-marketing.mjs` 73/73 and `smoke-whatsapp.mjs` 36/36 (old template
      names set).
  - **Replay tool:** `wacrm-webhook-replay.mjs` filed a signed text from a store to the marketing
    sender, and filed nothing for the same text to the customer sender.
  - **Repo-root guards:** `npm run test:wacrm-events` 17/17; `npm run check:wacrm` 173 files clean.
  - **admin-panel:** `tsc` clean, `eslint` 0 errors (32 warnings), `next build` OK.
  - **The production build, fetched as owner / employee / no session (34 checks):**
    - every WACRM page 200, employee 403, `/wacrm` → 307 `/wacrm/dashboard`;
    - the admin pages' CSS byte-identical to before WACRM;
    - BFF CSRF refusals and the CRM error shape.

    Plus 9 checks on History's WACRM badge and links.
- **NOT verified:**
  - **No click-through of any WACRM screen in a browser.** There is no browser E2E here: dialogs,
    drag-and-drop, voice notes and live updates in a real tab are unproven.
  - **No real Meta call:** template sync/create, sends and media uploads ran against a stand-in only.
  - **The inbound media copy into S3,** because S3 pointed nowhere in the smokes. The stream from
    "Meta" was proven.
  - **No data import** from the old Supabase app: it was not written, so WACRM starts empty apart
    from the stores.
- **Found on the way:**
  - **A latent `retryFailed` defect:** it closed rows of any template not in code as "template
    removed". It is now confined to `source='messaging'`.
  - **Shared rate-limit buckets:** admin routes that use the owner limiters (`ownerRead` /
    `ownerWrite`) were keyed by IP, because an admin has no `principal`. So every admin on one
    network shared a bucket. `userKey` now falls back to the admin's id.
  - **A pre-existing problem:** backend `tsc --noEmit` reports 4 TS2493 errors in two test files
    nobody touched (`message-routing`, `store-drafts`). vitest doesn't type-check, so tests and CI
    pass.

### WhatsApp Messaging: the platform owner's templates to stores (2026-12-01)

- **What:** admin panel → Platform → **WhatsApp Messaging**, below Team, **platform owner only**:
  - the API's `requireOwner` gives 403;
  - the `/whatsapp` pages get a real 403 from `proxy.ts`;
  - the sidebar item and the store card are hidden from employees.

  Write-up: [docs/whatsapp-marketing.md](../../docs/whatsapp-marketing.md).
- **Tabs:**
  - **Send**: template → filtered store table with "select all matching" and automatic exclusions
    → review with cost, a test to my number and the 7-day warning → a background batch with live
    progress;
  - **Templates**;
  - **History**, with a per-store view;
  - **Failed**: retry, mark invalid, edit the WhatsApp number, CSV.

  A red badge counts open failures, and each store's Overview gets a WhatsApp card.
- **How:** templates live in code (`backend/src/config/whatsapp-templates.ts`).
  - Since 2026-12-01 it holds **the approved CUSTOMER booking confirmation, `booking_cofirm`, for
    testing only**, at the client's request while no marketing template is approved. It is `en`,
    has five body values (`store.name`, `store.name`, the new `send.date` / `send.time`,
    `store.pageUrl`) and no buttons; Meta accepted that shape on preprod from 2026-11-19.
  - To a store it reads as a fake appointment confirmation: **never send it to real stores**.
    Replace it once a marketing template is approved. The `tejotime_store_intro` shape (buttons and
    quick replies) is kept in a comment to copy.
  - Batches are drained by an in-process sender (`marketing-worker.ts`, ~1/s), which never resends
    a message that may have gone out.
  - It reuses the WhatsApp client and webhook. Customer messages are unchanged.
- **Migration 0047 must run before the new backend image.** **Applied to the preprod DB on
  2026-12-01**: `npm run migrate` from a laptop, which leaves 0001–0047 applied with nothing pending.
  Before that, a local backend on the new code against preprod answered 500 on
  `/admin/whatsapp/failed/count` (no `whatsapp_message` table). The layout asks for that count on
  every owner page, so Next's dev overlay showed it everywhere.
- **New env:** `WHATSAPP_MARKETING_PHONE_NUMBER_ID` (optional), `WHATSAPP_MARKETING_SEND_INTERVAL_MS`.
- **Verified (run, 2026-12-01, a throwaway DB on local Postgres 18):**
  - `npm test`: 59 files, 824 pass;
  - `smoke-whatsapp-marketing.mjs`: 70/70, three runs;
  - `smoke-whatsapp.mjs`: 36/36, with the old template names set;
  - restart recovery and test-number scoping, against real SQL;
  - admin-panel `tsc`, eslint and `next build`;
  - the pages fetched from the production build as owner and as employee (31 checks).
- **NOT verified:**
  - no real Meta send, since there is no approved marketing template yet;
  - the interactive bits of the admin UI were not clicked through in a browser (ticking, dialogs,
    polling, CSV);
  - cancel ("Stop sending") has no end-to-end test.
- **Found on the way:** `smoke-whatsapp.mjs` checks the old template names (`booking_confirmed`,
  `review_request`) while the env defaults are now the client's (`booking_cofirm`, `review`), so it
  fails two checks unless `WHATSAPP_TEMPLATE_*` is set. Noted in docs/whatsapp-india.md, not changed.

### Checkout tips (2026-10-30)

- **What:** the checkout sheet gets a separate **Tip** (`No tip | 10% | 15%` + a typed amount),
  always there: **no Settings switch, no permission** (client 2026-10-30; the switch built first was removed).
  Every store, own currency.
  On owner-web and the app (iOS + Android). Full write-up: [docs/checkout-tips.md](../../docs/checkout-tips.md).
- **Rule:** a tip is **not** part of the bill. `visit.tip_paise` sits beside `visit.amount_paise`, so
  revenue, commission, customer spend and admin analytics are untouched. It goes to the visit's chair
  and shows **above Commission** in the Staff breakdown (client 2026-10-30), and in a staff login's My
  earnings and the visits sheet (under the figure there).
- **Card:** the reader charges bill + tip; `card_payment_complete` splits it; a refund takes the tip
  out too.
- **Migration 0046 must run before the new backend image.** Applied to the preprod DB on 2026-10-30;
  `business.tip_enabled` was added by it and is now unused.
- **Verified (run):** `npm test` in `backend/` (677 pass, incl. the new `checkout-tips.test.ts`),
  `npm run test:checkout` (272 checks) and `npm run test:commission` (119), `tsc --noEmit` for the app
  and owner-web, eslint on the owner-web files touched.
- **NOT verified:** `backend/scripts/smoke-tips.mjs` was never run: it needs a throwaway DB, and
  `backend/.env` points at preprod. Run it (migrate, seed, `npm run dev`, then `node scripts/smoke-tips.mjs`)
  before shipping. The sheets and reports were also
  not looked at on a device, a simulator or in a browser (iOS and Android both still to check).

### Appointments "+" books an appointment (2026-10-28)

- **What:** on owner-web and the app (iOS + Android), the Appointments header "+" opens **Book
  appointment** instead of Add walk-in; walk-ins stay on Home. Write-up:
  [docs/owner-book-appointment.md](../../docs/owner-book-appointment.md).
  - Form: name, phone (required, store's country first), MR/Patient for Hospital, services, then
    day / stylist / free time.
  - Gated on `appointments: manage`.
- **Files:**
  - owner-web: `AppointmentsBook.tsx` + `components/NewAppointmentSheet.tsx`;
    `AppointmentsWalkIn.tsx` is deleted.
  - app: `feedback/BookAppointmentSheet.tsx`, store `openBook` / `bookAppointment`.
  - API: a missing or invalid phone is a 400 without `customerId`; `visitorType` is accepted.
  - Also fixed: the duplicate `.rs-hint` (the Due "check the services" warning rendered grey; it is
    now `.rs-warn`).
- **Checks run:**
  - `owner-booking.test` 24/24; backend suite 667;
  - `smoke-book-appointment.mjs` 20/20, `smoke-rest` 138/138, `smoke-due-list` 33/33,
    `smoke-no-overlap-db` 24/24;
  - owner-web `tsc` + `eslint` and app `tsc` + `expo lint` clean.
- **Not run:** a browser or device check.

### "Due to come back" — a call list of regulars on Customers (2026-10-28)

- **What:** Customers gets an `All | Due · N` switch. Due lists regulars who usually come back
  about now, so the salon phones them and books a time on the call.
  - Rhythm: ≥ 3 visit days; median gap ± max(3 days, 25%), so 20 → 15–25; at least 7 days.
  - Sections: Overdue, Due soon (from expected − 2 days), Not back for a while.
  - Call outcomes: no answer / call back on a day / not interested, each with Undo.
  - Book: the shared slot picker pre-filled with their last services and stylist.
  - Write-up: [docs/customer-due-list.md](../../docs/customer-due-list.md).
- **Changed on the way:**
  - The owner's `POST /appointments` (no screen used it) is now guarded like public booking.
  - New `GET /appointments/slots`; `resolveServices` moved to `booking.repo.ts`.
  - **Bug fixed:** the owner's Cancel and No-show answered 500 on every booking since 2026-10-05.
    `setStatus` reused `$1` as both enum and text.
  - **Bug fixed:** a checked-in visit stopped holding its stylist, so the rest of its booked time
    could be double-booked. `slotInputFor` now counts `checked_in`. New
    `scripts/smoke-no-overlap-db.ts` covers every path: owner/customer booking and moves, four at
    once, "any", and check-in. It was 22/24 before the fix and is 24/24 after.
  - Toasts on both surfaces can carry an action (Undo).
  - Migration **0045** (`customer_followup` + a visit index).
- **Surfaces:** backend, owner-web, app (iOS + Android, one codebase). No Home card (the 2026-09-22
  Home decision).
- **Checks run:**
  - backend `vitest` 51 files / 664 tests;
  - `smoke-due-list-db.ts` 44/44 on a migrated throwaway DB;
  - `smoke-due-list.mjs` 33/33 and `smoke-rest.mjs` 138/138 against a running API + seeded
    throwaway DB;
  - owner-web `tsc` + `eslint` clean; app `tsc` + `expo lint` clean.
- **Not run:** a browser or device check of the new screens (owner-web `next build` too — a dev
  server held `.next`). Preprod/production need migration 0045 before this backend is deployed.

### "Sign out of PayPal" disconnects the store, so it can switch accounts (2026-10-28)

- **What:** the app's Sign out of PayPal now also turns card payments off and clears the saved
  PayPal account, through the new `POST /card-payments/disconnect`. It is refused while a charge is
  unconfirmed. Before this, a store could never move to another PayPal account ("wrong account"
  for good).
- **Write-up:** "Signing out of PayPal" in
  [docs/card-payments-paypal.md](../../docs/card-payments-paypal.md).
- **owner-web:** deliberately unchanged (read-only page).
- **Checks:**
  - `smoke-card-payments.mjs` 94/94 on a throwaway local DB (18 new checks);
  - backend `vitest` 598/598;
  - app `tsc` clean;
  - backend `tsc`: the same 6 errors in `tests/unit/` as before, none in `src/`.
- **Not run:** a device build (iOS/Android), so the confirm sheet and the real PayPal SDK sign-out
  are unchecked (checklist items 12–13).

### Customer list: no plan limit, "Upgrade to Premium" removed (2026-10-28)

- **What:** every plan now sees the whole customer list. Free used to see the latest 2 plus an
  "N more clients locked · Upgrade to Premium" card on owner-web.
- **Removed:**
  - the card;
  - owner-web's Settings → Subscription page, with its row, tile, BFF route and the Team grid's
    billing row;
  - the `FREE_PLAN_CUSTOMER_LIMIT` env var.
- **Unchanged:** the 100-per-load page size (client's choice), plus `plan` / `lockedCount` (0) in
  the payload for shipped app builds.
- **Write-up:** [docs/customer-list-no-limit.md](../../docs/customer-list-no-limit.md).
- **Checks:**
  - `smoke-rest.mjs` 136/138 before the fix (the 2 new assertions failed), 138/138 after.
  - backend `vitest` 598/598.
  - owner-web `tsc` + `eslint` clean; app `tsc` clean.
- **Not run:** `owner-web` `next build` (a dev server held `.next`), and no browser check.
- **Deploy note:** `FREE_PLAN_CUSTOMER_LIMIT` can be deleted from Coolify. Leaving it is harmless.

### "Paid by" + card payments on the PayPal reader (2026-10-15)

- **2026-10-16 change:** "Paid by" is asked only while a US store has Card payments switched
  on. Off, it's the old checkout. Checks: `test:checkout` 190 checks; backend `vitest` 558/558;
  `smoke-payment-method.mjs` 53/53 on the local throwaway DB.
- **What:** checkout asks "Paid by" on all three owner surfaces. US stores charge cards on the
  PayPal POS Card Reader from the app, main owner only, with refunds that leave revenue and
  commission. Migrations 0042 and 0043, a new `/card-payments` API, and a local native module
  `app/modules/paypal-reader`. Full write-up:
  [docs/card-payments-paypal.md](../../docs/card-payments-paypal.md).
- **Checks run:**
  - backend `vitest`: 553/553 (19 new)
  - backend lint
  - `npm run test:checkout`: 138 checks
  - owner-web and app: `tsc` + `eslint` on the changed files
  - `expo config --type introspect`: the plugin applies and the module autolinks
- **Run 2026-10-15 on a throwaway local DB:** all migrations, including re-running 0042/0043; then
  the smoke scripts:
  - `smoke-payment-method` 35/35
  - `smoke-card-payments` 67/67
  - seatless 20/20, commission-db 31/31, checkout-addons 84/84, commission 60/60 (its `/auth/me`
    path fixed)
- **Preprod DB migrated through 0043 on 2026-10-15** (migrate only, no seed). The preprod API code
  is still the old build until `feat-jay` is merged to `preprod`; 0042/0043 are backward-compatible
  with it. Never seed preprod.
- **Not yet run:**
  - **any native build**: the Swift/Kotlin module is uncompiled. It needs PayPal client ids, a
    GitHub `read:packages` token for Android, and a Mac for iOS. Then the device checklist in the
    doc.

### WhatsApp for Indian (+91) customers (2026-10-23)

- **What:** the three customer messages (confirmation, 15-minute reminder, review request) go to a
  +91 number as the client's three approved Meta templates, through the WhatsApp Cloud API. Every
  other number stays on Twilio SMS.
  - `WHATSAPP_ENABLED` works like `SMS_ENABLED` and defaults to false. Off, a +91 message is a
    deferred `whatsapp` row and never an SMS.
  - The signed webhook `/webhooks/whatsapp` records delivered/failed and STOP. Nothing set
    `sms_opt_out_at` before this.
  - Migration 0044 adds an index for the webhook's lookups.
  - Full doc: [docs/whatsapp-india.md](../../docs/whatsapp-india.md).
- **Customer page:**
  - the consent box and the chat's messages step say WhatsApp for a +91 number;
  - the phone picker now starts on the store's own country, where it used to always start on +1;
  - Privacy §5 and Terms §18 got one paragraph each.
- **Owner surfaces:** wording only. "won't get a text" became "won't get a message", and the review
  link hint and notifications note mention WhatsApp. Changed identically in owner-web and the app;
  nothing native.
- **Checks run:**
  - backend `npm test`: 46 files, 574 tests;
  - `npm run test:chat-flow`: 178;
  - frontend lint and build pass;
  - `smoke-whatsapp.mjs`, run 2026-10-23 against a migrated, seeded throwaway database on local
    Postgres 18 (since dropped): `--expect-disabled` 8/8, then the full run 36/36.
  - Not yet verified: a real send through Meta, the live webhook, and a manual look at the store
    page.
- **Open:**
  - the client still has to enter Meta's token, phone number ID, app secret and verify token, and
    point Meta's webhook at the API (the doc has the steps);
  - the US-only statements in Privacy §4/§12 and Terms §1/§3 are left for the client to decide;
  - `review_request` is probably a Marketing template, so Meta may hold some back (131049).

### Store page: open a pop-up from a link (2026-10-09)

- **What:** the client's Instagram ads link to `/<phone>?instagram`, and the store page now opens
  Check in on arrival. `?open=checkin` and `?open=book` are the general form, for every other
  channel.
  - The pop-up opens through `openQueue`/`openBook`, so a closed store gets Book.
  - It waits for the held-ticket restore (the new `restored` flag), so someone already in line sees
    that.
- **Scope:** customer page only. There is no owner "copy link" button: owner-web and the app are
  unchanged on purpose, and we hand the client the link format.
- **Checks:**
  - `npm run test:open-intent`: 38 checks of how a link is read and stripped.
  - `frontend` lint and build pass.
- **Not yet verified:** the browser behaviour has had no manual QA yet:
  - the timing (waiting for a held place)
  - closed store → Book
  - Instagram's in-app browser on Android and iOS
  - the query surviving the `/salon` rewrite
- See "Open a pop-up from a link" in
  [docs/customer-booking-page-copy-2026-09-06.md](../../docs/customer-booking-page-copy-2026-09-06.md).

### Store setup review rows 26 + 27 (2026-10-08)

- **Row 27, closed page:** a closed store says "Closed" once, in the hero card. The banner, the
  phone bar and the team note turn to booking, and idle staff no longer read "Available".
  - All the status wording now comes from `frontend/src/components/microsite/status-copy.ts`.
  - It is checked by `npm run test:status-copy`, which failed on the old wording.
- **Row 26, gallery tips:** a photo tip per store type (`galleryTips.<family>`) above the gallery
  hint on all three setup screens. The gallery limit went from 7 to 12 photos the same day:
  `MAX_GALLERY_PHOTOS` in the backend, plus the three uploaders and their hint strings.
- **Row 12** (Google review button on the page) is deliberately left for later.
- See [docs/store-setup-review-2026-10-05.md](../../docs/store-setup-review-2026-10-05.md) §26
  and §27.

### Store setup review rows 36 + 39 (2026-10-08)

- **About heading and text are optional.** Backend admin schema; blank is stored as NULL on the
  admin and owner paths.
- **Starter text by store type.** `aboutStarters.<family>` is hand-copied byte-identical into the
  `en.json` of admin-panel, owner-web and app.
  - Admin Create pre-fills it the way it pre-fills the headline.
  - Every surface offers "Use suggested text" for a blank field.
- **"Established year" is now "Year opened (optional)".** It is shown on the page only when entered.
  The owner-web and app year bound is 1900 (the API's), not 1800.
- See [docs/store-setup-review-2026-10-05.md](../../docs/store-setup-review-2026-10-05.md) §36 and
  §39.

### Checkout: amount to charge + add-on chips (2026-10-06)

Two bugs the client reported on the Customer sheet, fixed on owner-web, the app and the backend
([docs/checkout-add-ons.md](../../docs/checkout-add-ons.md)):
- **No total for an unpriced service.** "Amount to charge" is the whole bill and starts at the
  add-ons' total. The owner adds the service's price, and each chip's price goes into the box.
  - A first cut used a "Hair cut price" box plus a "Total to charge" row.
  - The client rejected it on preprod the same day (round 2: the old single box).
- **Add-on chips.**
  - A plain chip asks for its price in a popup (always empty).
  - A highlighted chip comes off (`POST /queue/:id/remove-extra`).
  - The same add-on can't go on twice (migration **0039**, 409 `ALREADY_ADDED`).
- **Round 3: a no-price service must be priced.**
  - Its bill row becomes a required field, and what is typed goes into the box.
  - Complete stays disabled until it is filled; a line above it says why, and tapping it focuses
    the field.
  - This applies even when the service was picked second (migration **0040**,
    `queue_entry_extra.price_type`; `queue_checkout` refuses to derive). Range is not prompted.
  - The bill ends with "Total to charge".
  - The whole sheet scrolls, with only the buttons pinned.
  - The web top bar no longer shows both the chevron and the ×.

Shared arithmetic: `lib/checkout-amount.ts` in owner-web and the app.

- **Deploy:** 0039 and 0040 before the backend. Old app builds keep working:
  - no price means the catalog price;
  - a second tap gets a 409 toast instead of a second charge;
  - a visit with a no-price service picked second now needs a typed amount (their box starts
    empty).
- **Verified here:**
  - Backend: `npm test` 41 files / 522 tests (`queue-addons.test.ts`, 11).
  - Root: `npm run test:checkout` 114/114 (round 3).
  - Local throwaway DB (`tejotime_smoke_addons`, 0040 applied, and re-applied to prove it
    idempotent): `smoke-checkout-addons.mjs` 84/84.
    - Against the pre-0040 backend: 66/84. All 18 failures are the new cases, including the empty
      checkout banking ₹100 for wash + haircut.
    - Rounds 1–2 had their own failing-first runs.
  - Static checks: owner-web tsc + lint + `next build` clean; app tsc + lint clean.
  - owner-web in headless Chrome against that API (round 3), 30/30 at 390px (Hair cut picked
    first) and 30/30 at 1280px (picked second):
    - Complete is disabled with the helper; the helper focuses the field.
    - ₹300 → ₹500 on typing; cleared → ₹300, disabled, red after blur.
    - A hand-edited ₹450, then a chip off → ₹250.
    - The total line equals the box throughout.
    - The header is not squashed; the footer edge appears and goes with scrolling; the buttons stay
      pinned.
    - Complete banked ₹250.
    - No console errors.
- **Not verified:** the app on an iOS or Android device or simulator. There is none on this
  Windows machine, and both platforms still need a look (§11.1), especially:
  - the keyboard over the required field;
  - the footer's raised edge (iOS shadow vs Android elevation);
  - the popup, which is an overlay inside `DetailPanel`'s Modal so that iOS shows it.

### Store setup review — client points 14, 23, 29, 30, 34, 35 (2026-10-05)

The client's spreadsheet review, six rows, on the admin panel, owner web, the app and the customer
page ([docs/store-setup-review-2026-10-05.md](../../docs/store-setup-review-2026-10-05.md)):
- **14:** "About section photo" label and hint.
- **23:** an owner-chosen gallery heading (migration **0038** `business.gallery_heading`).
- **29:** admin Create store defaults the currency from the phone's country (US → USD), and
  /demo-store is a US store with sample-labelled reviews.
- **30:** Neighborhood optional, with the city as fallback.
- **34:** "Headline on your page", still required, with Ideas chips and a pre-fill in admin
  Create store.
- **35:** highlight fields removed; the API still accepts and ignores them.

The store-type matcher `familyFor` is now shared (`npm run sync:family`).

- **Deploy:** 0038 before the backend. Re-seed `demo-store` on each live site **only with
  approval**: `npm run seed:demo` replaces that one store and changes its owner login to
  `12395550110`.
- **Verified here:**
  - Backend: `npx vitest run` 39 files / 495 tests (new `store-setup-review.test.ts`, plus cases in
    `optional-store-data.test.ts`).
  - Local throwaway DB: 0038 applied, `seed:demo` produced the US store,
    `smoke-store-setup.mjs` 16/16.
  - Static checks: frontend, admin-panel and owner-web tsc + lint + build clean; app tsc + lint
    clean.
  - Root checks: `check:family` in sync, `test:family` 18/18, `test:import-diff` 12/12,
    `test:draft` 13/13, `test:chat-flow` 171/171, `check:demo-stores` ok,
    `test:responsive` 1262/1262.
  - `check:theme` flags admin-panel's and app's `theme/engine/index.ts`. Last changed 2026-08-10,
    not touched here.
- **Not verified here:** the app on an iOS or Android device. Check the wrapping chip rows at 1.15×
  text, the keyboard on the Custom heading field, and the screen-reader roles on the chips.

### My Appointments — manage a booking with the phone number (2026-10-05)

**Client decision:** the phone number alone now views, moves and cancels a customer's appointments,
and fully manages their repeating booking, from any device. This reverses "a phone alone never
cancels". Customers weren't keeping the manage link. Decision record, accepted risk and what was
kept: [docs/customer-my-appointments.md](../../docs/customer-my-appointments.md).

- **Backend:** the phone lookup returns each changeable booking's `appointmentKey` and the open
  series' `manageToken`, and takes only a `+<cc>` number (400 otherwise). New endpoints
  `GET /public/appointments/:id/slots` and `POST …/reschedule` move a booking up to today+20.
  The chat bot's cancel/reschedule answer points at My Appointments (action `appts`). No migration.
- **Customer site:** a My Appointments button in the header and the mobile menu opens a new pop-up
  (`components/microsite/MyAppointments.tsx`). Repeating bookings open the manage view inline
  (`SeriesPanel`). The store chat cancels bookings made on other devices.
  **Lookup results stay in page memory, never in localStorage** (shared browsers).
- **Owner surfaces:** no change. Owner web and the app already show every booking and receive
  `appointment:updated` / `series:updated`.
- **Verified here:**
  - Backend: `npx vitest run` 38 files / 482 tests; tsc and eslint clean (`tsc` still reports the
    2 old errors in `tests/unit/store-drafts.test.ts`).
  - Frontend: tsc, `npm run lint` and `npm run build` clean; `test:chat-flow` 167/167.
  - Smokes, local throwaway DB re-seeded, each script on a freshly started API:
    `smoke-my-appointments.mjs` 23/23 (new), `smoke-selfservice.mjs` 25/25 (flipped: the lookup now
    returns the key), `smoke-recurring.mjs` 39/39, `smoke-recurring-edit.mjs` 32/32,
    `smoke-rest.mjs` 149/149, `smoke-booking-guards.mjs` 14/14, `smoke-recurring-sweep.ts` 50/50.
  - Headless-Chrome walk-through, 29/29 steps, at 390 px and 1280 px:
    - device A books;
    - device B, holding only the phone number, reschedules and cancels the one-off, skips a series
      visit inline, and cancels from the chat;
    - after a reload no key or token is in storage;
    - device A lists without typing.
- **Test harness fix:** `smoke-recurring-edit.mjs` now looks up free times with John instead of
  assuming "slot + n days". A throwaway DB that keeps earlier runs' bookings had made those 409 and
  then crash.
- **Same day, two follow-ups (client):**
  - the repeating-booking success screen no longer shows the manage link;
  - My Appointments and the chat start from the phone number, like Check Waitlist Status, and show
    only that number's bookings. The earlier "booked on this device" list showed every number booked
    from one browser. The page now saves no bookings, keys or tokens, and clears old saved records
    on load. Verified: frontend tsc, lint and build clean; `test:chat-flow` 171/171; headless-Chrome
    walk-through 20/20. In that run one browser books with two numbers; each number lists only its
    own bookings; the chat asks for the number first; nothing is saved; an old record is cleared.
    The walk-through also caught a gap, now fixed: switching back to a number already looked up
    didn't make it the "last number", so the chat offered the wrong one.
- **Not done:** no device pass is needed (no app change). The owner-typed bare 10-digit phone
  stored as `+1…` stays a known limit; such bookings aren't found by `+91…`.

### Recurring appointments — Phase 2 (2026-10-03)

Reschedule one visit (owners: any booking up to today+60; customers: their own series visits up to
today+20), change all future visits (time and/or stylist; a date the new time doesn't fit needs
"another time" or "skip" before anything is written — 409 `CHANGE_CONFLICTS`), "Book another time" on
Needs attention, and the Phase 1 leftovers (open the series sheet from a row, calendar repeat marker,
store-clock times in the app). Migration **0037**. Owner-created bookings/series are out of scope.
Design + decisions: [docs/recurring-appointments.md](../../docs/recurring-appointments.md) §0b.

- **Deploy:** 0037 before the backend.
- **Verified here (backend):** `npx vitest run` 38 files / 470 tests (new `series-edit.test.ts` 11,
  Phase 2 additions to `recurrence.test.ts` and `auth-session-currency.test.ts`); tsc + eslint clean.
  Local throwaway Postgres: 0037 applied and re-applied; `smoke-recurring-sweep.ts` 50/50 (Phase 2
  half: skip survives a change, moved visit kept, taken date needs a choice with nothing written,
  count still ends at its total, Book another time, two race checks); fresh API on :8090:
  `smoke-recurring-edit.mjs` 31/31, `smoke-recurring.mjs` 39/39, `smoke-rest.mjs` 149/149,
  `smoke-booking-guards.mjs` 14/14, `smoke-selfservice.mjs` 25/25.
- **Verified here (clients):** frontend and owner-web tsc + lint + build clean; app tsc + lint
  clean; `test:chat-flow` 158/158. Headless-Chrome walk-throughs on the throwaway API: customer
  (move a visit, change with two taken dates — one re-timed, one skipped — a 409 and a re-pick) and
  owner-web (row Reschedule, series-sheet Reschedule, Change future visits with conflicts and a 409,
  Book another time, open-sheet-from-row, calendar marker, 1280px). Bugs found and fixed: the customer
  rhythm line took its weekday from a moved first visit; owner-web Escape closed two sheets, a stale
  slot list after a 409, an off-screen preview, a squeezed date column; backend preview called a
  booked date past the horizon "later" (regression test added, failed first).
- **Not done:** iOS + Android device pass (Hermes `Intl` with `timeZone` especially), dark mode, the
  owner-web Needs-attention wrap fix (CSS, not re-checked), staff-login flows in a browser.

### Recurring appointments — Phase 1 (2026-10-03)

The client's requirement: a customer books once and the visit repeats (every week / 2 / 3 / 4 weeks
/ every N days; until cancelled, after X visits, or until a date). Migration **0036**; the series
stores the rule, a job books each next visit about three weeks ahead (today+20, 7 days before the
public window can show the date). Customer: repeat option + preview on the booking page, a manage
page from a token link (skip one visit, cancel the series). Owner (web + app): repeat icon,
Regulars, series sheet (pause / resume / cancel / skip), Needs attention, store switch. Check-in
now honours the booked stylist. Plan, decisions and what changed from it:
[docs/recurring-appointments.md](../../docs/recurring-appointments.md).

- **Deploy:** 0036 before the backend (the pipeline runs migrations first). The job starts on boot.
- **Verified here (backend):** `npx tsc --noEmit` (only the 2 pre-existing `store-drafts.test.ts`
  errors), eslint on every changed file, `npx vitest run` — 37 files / 451 tests, including the
  new `recurrence.test.ts` (18) and `public-series.test.ts` (13). On a **local throwaway Postgres
  18** (`tejotime_smoke` on localhost — not preprod): all migrations incl. 0036 applied, 0036
  re-applied cleanly (idempotent), `smoke-recurring-sweep.ts` 23/23, and against a fresh API on
  :8090 `smoke-recurring.mjs` 39/39, `smoke-rest.mjs` 149/149, `smoke-booking-guards.mjs` 14/14,
  `smoke-selfservice.mjs` 25/25.
- **Bug the real-DB smoke caught (fixed, with a regression unit test that failed first):** a
  series was marked `ended` the moment its last visit was *booked*. "Weekly × 3" books all three at
  once, so it vanished from Regulars, could not be paused, and the same phone could open a second
  series. It now ends the day after its last visit.
- **Verified here (clients):** `frontend`, `owner-web` — `tsc --noEmit`, lint and `next build`
  clean; `app` — `tsc --noEmit` and `expo lint` clean; `npm run test:chat-flow` 158/158. Driven in
  headless Chrome against the throwaway API (390px, plus 1280px for owner-web): the booking
  modal's repeat section → Confirm → success screen + Copy link → second series on the same phone
  refused → manage page Skip / Cancel / wrong token; owner-web login → Needs attention (Mark
  handled) → Regulars → series sheet Skip / Pause / Resume / Cancel → Calendar repeat icon →
  Settings switch round-trip. Two layout bugs found and fixed (manage-page button overflow at
  390px; owner-web repeat icon wrapping series rows onto an extra line).
- **Not done:** no device pass on iOS / Android (the app was type-checked and linted only); dark
  mode not checked on any surface.
- **Phase 2 (not built):** reschedule one visit, change all future visits, owner-created series
  (needs an owner "New appointment" screen, which does not exist).

### Staff commission % (2026-10-02)

A dated commission rate per stylist (migration **0034**: `staff_commission_rate` + the
`visit_commission` view — the schema's first view), on owner-web, the app and (read-only) the admin
panel. Every visit is paid at the rate of its own store-local day: "20% from 02/10, 30% from 16/10"
pays 2–15 Oct at 20% for ever. Rates start today or later; earlier days are locked. New
`commission` module, **role-only** (not in the Team grid): every staff login sees its own earnings,
owners set rates. It shipped as a Hidden / View only grant and was made role-only the same day at
the owner's request — stale `commission` override rows on preprod are ignored. Reports
gained This week and Custom dates; `/dashboard/by-staff` now keeps a stylist removed mid-period.
Rules, API, screens and tests: [docs/staff-commission.md](../../docs/staff-commission.md).

- **Deploy:** 0034 must be applied before the backend that reads it (the Coolify pipeline runs
  migrations first). Until then `/commission/*` and the admin Visits page 500; Reports' revenue does
  not depend on the view.
- **Verified here:** backend `npm test` (35 files / 412 tests), `npm run test:commission`, owner-web
  and admin-panel lint + type-check + build, app `tsc` (only the pre-existing missing
  `expo-screen-orientation` module) and lint on every changed file.
- **Verified here (instant rates, 0035):** `npm test` on the four commission unit files (35 tests)
  and `npm run test:commission` (119 checks). The smoke scripts were updated for the 1pm split and
  were not run — they need a throwaway Postgres, and `backend/.env` is preprod.
- **Not run yet:** `smoke-commission-db.mjs` and `smoke-commission.mjs`; no device pass on iOS /
  Android yet.
- **Open:** no tips field (a tip typed into the total earns commission); no payouts / "mark as
  paid"; one rate per stylist (no per-service %).

### A USD store no longer shows ₹ (2026-10-02)

A store set to USD in the admin panel still showed ₹ on price inputs and the checkout box in
owner-web and the app (literal symbols / an i18n `pricePrefix`), owner-web grouped USD in lakhs
(`$12,34,567`), and the admin autofill preview hardcoded ₹. `/auth/me` + login now carry
`business.currency` for every role; owner-web gained the mirrored `lib/currencies.ts`; all three
surfaces format alike (INR-only lakh grouping, 0 or 2 decimals). Rules and what is deliberately
still INR: [docs/store-currency.md](../../docs/store-currency.md). Regression test:
`backend/tests/unit/auth-session-currency.test.ts`; `smoke-rest.mjs` extended (not run — no
throwaway DB here). Still open: the `DEFAULT_CURRENCY=INR` default itself (§2).

### Homepage industry cards open live US stores (2026-10-01)

The nine industry pages are **removed**. Each homepage card now opens (in a new tab) a real, fully
working US store at a short word — `/salon /barber /nail /spa /medspa /massage /physio /tattoo
/pet` — so sales can show a US shop owner the product running for a business like theirs. They are
ordinary tenants (admin-editable, bookable, owner login on web/iOS/Android), never labelled demo in
the UI. Runbook and rules: [docs/demo-stores.md](../../docs/demo-stores.md).

- **Frontend.** `frontend/src/lib/industryStores.ts` (dependency-free, imported by
  `next.config.ts`) drives the cards, footer links, word → phone rewrites, direct 308s from
  `/<old-slug>` and `/industries/<old-slug>`, and an invisible `noindex` on those nine phones'
  `/[phone]` and `/[phone]/card` pages. `app/industries/` and its i18n are deleted. `/demo-store`
  untouched.
- **Stores** are created by `backend/scripts/provision-demo-stores.mjs` through the admin API (never
  the DB) from `backend/scripts/demo-stores.json`. **One run does everything**: create missing
  stores, bring every owner password back to the sheet's (admin "Reset owner password"), upgrade to
  premium, then run `smoke-demo-stores.mjs` (API + admin + website with `PROVISION_WEB_URL`).
  Production = merge to main, then that one command (docs/demo-stores.md → "Production: one
  command"). Never overwrites store content. All "Salon & Barber", USD, 7 AM–11 PM daily, 555-01xx
  phones, owner logins `+1 111111111` (salon), `222222222` … `999999999`, **password = the login
  number** (settled 2026-10-01 after two interim schemes on preprod). The salon's `111111111`
  collided on preprod with the "preprod" test store's owner (+91 1111111111) — ambiguous logins
  are refused — so it ran as `101010101` for a day. On 2026-10-01 the user chose to move that test
  owner to +91 1010120100 and the salon back to `111111111` on preprod **and** production. The API
  can't change a login phone, so this is the one-off SQL in docs/demo-stores.md → "Changing an
  owner login", run by hand, followed by a provisioning re-run that resets the password.
- **Tests.** `backend/scripts/smoke-demo-stores.mjs` (E2E against a provisioned environment) and
  `npm run check:demo-stores` (frontend map ≡ data sheet ≡ backend list). API + web sections pass
  on preprod via the local API (202/203 — the salon login, pending the SQL below).
- **Parity:** owner-web and `app/` unchanged — no new DTOs, endpoints, strings or permissions; both
  login forms already default to +1 and send `1` + the 9 digits.
- **Admin panel (same day):** the nine are listed apart as **Demo stores** (sidebar group, a table
  under the Stores table, a hub badge) and left out of Stores, Dashboard, Customers, Reports,
  Billing and Team figures. They can't be disabled: `PUT /admin/businesses/:id` with
  `isActive:false` → 409 `DEMO_STORE_ALWAYS_ON`, checked before body validation. Recognised by
  phone in `backend/src/domain/demo-stores.ts` (a constant, not a column — no migration, because
  the local API runs against the shared preprod DB). Covered by
  `backend/tests/unit/demo-stores-admin.test.ts` and the ADMIN section of `smoke-demo-stores.mjs`
  (needs an owner-role admin login; **not yet run** — no admin credentials were used).
- **Provisioned on preprod and production 2026-10-01.** Open item: the salon login SQL above
  (production and preprod), then a provisioning re-run per environment to reset the salon password
  to `111111111` and re-verify.

### Store chat: check in, book, status, leave, cancel (2026-09-30)

The microsite help chat can now **act**: check in, book an appointment, show waitlist status,
leave the waitlist, use a different number, and list or cancel "my appointments". It asks one
question at a time with option buttons. Full design, scenario matrix and server rules:
[docs/customer-chatbot-booking.md](../../docs/customer-chatbot-booking.md).

- **How it acts.** A page-side state machine (`frontend/src/components/chat/flow/engine.ts`)
  runs through the **pop-up's own** `submitJoin` / `submitBook` / `trackPhone` / `leaveHeld`. The
  answer bot (`/chat`) is still read-only.
- **Backend.** Booking returns `appointmentKey`; three public endpoints for lookup by phone,
  read with key and cancel with key.
- **Manual QA (30 Sep 2026, browser + API on the preprod demo store):** 113 checks passed, 25 failed.
  The 6 P1s are fixed (below); the P2/P3 list is still open — notably: a question typed at the
  name step is saved as the name; a mistyped 9-digit number is accepted as a foreign (+98) number;
  "check me in" is not recognised; two same-second check-ins of one phone make two tickets; typed
  "yes" sent several times in one instant can double-submit; after "didn't catch that" no option is
  tappable; the removed-stylist message says "Stylist" not the name; booking errors say "help
  assistant"; the walk-in block never expires; owner check-in has no time window.
- **P1 fixes (same day):**
  - **Server is the judge of bookability.** `lib/booking-slots.ts` `computeSlots` serves `/slots`
    and is re-run by `POST /appointments` inside a per-store advisory lock: taken / overlapping /
    past / closed / out-of-hours / off-grid / beyond `BOOKING_WINDOW_DAYS` → 409
    `SLOT_UNAVAILABLE`; foreign or malformed stylist → 400; no orphan customer on rejection.
    Overlap-aware capacity also fixes "No preference hides a time when one stylist is booked".
  - **Leaving needs the ticket key** (`X-Ticket-Key`); `/track` and duplicate joins no longer return
    the key or the customer's name.
  - **Chat:** "yes" to "Shall we carry on?" re-shows the step, never confirms; a blocked number can
    book (block = walk-in line only; pop-up too); 409 `SLOT_UNAVAILABLE` → fresh times.
- **Website changes.** A held walk-in ticket and the walk-in block no longer stop the pop-up's Book;
  the pop-up hides Leave for a place found by phone lookup.
- **A2P.** Chat is a second opt-in path with the identical disclosure. Update `message_flow` and
  the screenshot before resubmitting the campaign.
- **Verified (after the fixes):**
  - backend `npm test`: 27 files, 356/356 (new: `booking-slots` 14, `public-booking-guards` 14).
  - `npm run test:chat-flow`: 158/158. Frontend `tsc` + lint clean.
  - E2E against the local API on the preprod demo store (test rows deleted afterwards):
    `smoke-booking-guards.mjs` 14/14, `smoke-selfservice.mjs` 25/25.
  - Browser re-run of the P1 cases (same-second double booking, "yes" after a topic change,
    stranger leaving a place, blocked number booking) + spot checks: 10/10.
- **Not run:** `next build` after the fixes (the frontend dev server was running in the same folder);
  `smoke-rest.mjs` (needs the seeded `sharp-cuts` tenant — its two leave calls now send the key).
- **Owner surfaces:** nothing needed (customer-only feature); owner apps already handle
  `appointment:updated`.

### App Store / Google Play badges (2026-09-29)

`AppStoreBadges` — one component, **hand-mirrored** in `frontend/src/components/` and
`owner-web/src/components/` (no sync script; change both). Shown in the marketing footer (homepage
`page.tsx` + `MarketingChrome.tsx` for inner pages), owner-web's login page, and owner-web's signed-in
desktop footer (`AppShell` `.main-support`, which is hidden on phone/tablet). Not on store
microsites: the app is for owners, not their customers. The App Store URL is region-less
(`apps.apple.com/app/...`) so each visitor lands in their own storefront; the Play URL drops the
`pcampaignid=web_share` share-sheet tag. Strings under `appBadges` in both `en.json` files.

### Customer SMS: the client's three templates + separate review consent (2026-09-28)

Replaces the four waitlist texts with exactly three: booking confirmation, 15-minute reminder,
post-checkout Google review request. Full write-up and the Twilio campaign paste:
[docs/sms-opt-in-a2p.md](../../docs/sms-opt-in-a2p.md). Uncommitted on `feat-jay`.

- **New:** migration `0032_review_sms_opt_in.sql` (review flags + reminder partial index);
  `modules/notifications/sms-dispatch.ts` (send gate + 3 senders + reminder sweep, wired into the
  scheduler); `googleReviewUrl` (https only) on owner-web, app and admin-panel.
- **Consent UI:** **one** unticked box on Book and Check in, client-approved wording ("…including booking
  confirmations, reminders, and a review request after my visit. Up to 3 messages per visit…"). It sets
  both backend flags (`smsOptIn`, `reviewSmsOptIn`), kept separate so the review consent can be split
  back into its own box (UI-only) if the Twilio reviewer objects to bundling a marketing text.
- **Review short link:** the review SMS texts `www.tejotime.com/<phone>/r` (new frontend route
  `app/[phone]/r/route.ts`, 302 to the live Google link, falls back to the store page) instead of the
  raw Google URL, because carriers filter bit.ly-style shorteners. Backed by the new
  `GET /public/businesses/by-phone/:phone/review-link`. Unit-tested (`public-review-link.test.ts`); the
  route itself and the smoke block additions were **not run** end to end.
- **Applied to preprod (`preprod-tejotime`) on 2026-09-28; not to production.** Run `0032` on production before promoting the backend — `bookSlot` writes
  `review_sms_opt_in`, so a backend ahead of this schema fails every website booking.
- **Verified (executed):** backend `tsc` clean on `src`; `vitest` **303/303** (22 files; rewritten
  `sms-copy.test.ts`, new `public-sms-consent.test.ts`); `tsc --noEmit` clean in frontend, owner-web,
  admin-panel; `app` has two pre-existing errors in untouched files (`index.tsx` typed route,
  `orientation.ts` missing module); eslint clean on the touched files.
- **NOT verified:** the new `smoke-rest.mjs` block was **never run** (`node --check` only — needs a running
  API and a seeded throwaway DB); no real Twilio send; not looked at on iOS / Android simulators.
- **Open:** "Manage your booking" links to the store page — no manage/cancel page exists. Twilio campaign
  must be **edited** to Mixed with the new samples, then resubmitted. Privacy §5 / Terms §18 were rewritten
  to match — have them reviewed.

### Save as draft — admin panel Create store (2026-09-28)

A **Save as draft** button, a **Drafts (N)** sidebar group above Stores, and autosave for open drafts.
A draft is created **only** by clicking the button (a fresh form stores nothing). Full write-up:
[docs/admin-store-drafts.md](../../docs/admin-store-drafts.md). Uncommitted on `feat-jay`.

- **New:** migration `0031_store_draft.sql`; 5 endpoints under `/admin/store-drafts` (endpoints 96–100);
  BFF routes; `StoreForm` autosave + banner; `Sidebar` Drafts group. Admin-panel only, so the
  owner-web / iOS / Android parity rule does not apply.
- **Migration `0031_store_draft.sql` — applied to preprod (`preprod-tejotime`) on 2026-09-28**, that file
  only (table + index confirmed). **Not applied to production.** Run it there before promoting the backend.
  Preprod is now fully migrated through `0032` (`0030` and `0032` were applied in a second run the same day).
  (The review-SMS migration was briefly named `0031_review_sms_opt_in`; it was renumbered to `0032`
  before it was applied, so there is no duplicate `0031` in the migrations table.)
- **Owner password is never stored** in a draft (stripped in the panel and again in the service).
- **Verified (executed):** backend `tsc` clean; `vitest` **290/290** (21 files; new `store-drafts.test.ts`,
  10 tests); admin-panel `tsc` + `eslint` clean on the touched files; `npm run test:draft` 10/10.
- **NOT verified:** `smoke-store-drafts.mjs` was **never run** (`node --check` only), so the real
  draft SQL and the cross-admin privacy check are unproven; the migration itself did apply cleanly on
  preprod. The UI (debounce,
  tab-hide flush, sidebar refresh, remount after the first save) was **never opened in a browser**.
- **Known gaps:** discarded/abandoned drafts leave their uploaded images in the bucket; the sidebar
  draft's name/time only refresh on navigation, not on each autosave.

### Autofill a store from a link — admin panel (2026-09-28)

Paste a business website into Create/Edit Store and review-then-apply the extracted values. Full
write-up: [docs/store-autofill-from-link.md](../../docs/store-autofill-from-link.md). Uncommitted on `feat-jay`.

- **New:** `POST /admin/store-import` (95th endpoint) → SSRF-guarded fetch (`lib/safe-fetch.ts`) →
  JSON-LD/meta extraction (`lib/html-extract.ts`) → Groq (`integrations/store-extract.ts`) →
  sanitiser (`store-import.service.ts`). Admin panel: card in `StoreForm` + `StoreImportReview` dialog.
- **Scope:** admin panel only. **owner-web and the mobile app were deliberately skipped** (edit-only
  profile editors); images, theme, ratings/reviews and the owner login are not extracted.
- **Config:** `AUTOFILL_ENABLED` (default false) + `AUTOFILL_API_KEY` (Groq) — the key is in the local
  `backend/.env` only; **it still has to be added to the Coolify env** and the flag turned on there. The
  key was pasted in chat, so rotate it.
- **Groq model drift:** the first default (`llama-3.3-70b-versatile`) 404'd on this key; default is now
  `openai/gpt-oss-120b`. Change `AUTOFILL_MODEL` if it is retired too.
- **Verified (executed):** backend `tsc` + `eslint` clean; `vitest` 278/278 (3 new files, 113 tests);
  admin-panel `tsc` + `eslint` clean; a real fetch + real Groq call against three public sites
  (script since deleted).
- **NOT verified:** the review dialog was never opened in a browser (no browser runner); the full
  route over real HTTP with a real admin login; `smoke-store-import.mjs` was written but not run.

### Admin autofill: first fetch applies without the dialog; unknown durations stay blank (2026-09-28)

- **First fetch into an empty create form** applies every found item with no "Review what we found"
  dialog (`StoreForm.runImport` + `isPristineCreate`); the notice and the warnings show inline. An edit,
  a form with typed data or a second fetch still opens the dialog (its "Replaces" rows protect typed
  data). Details: [docs/store-autofill-from-link.md](../../docs/store-autofill-from-link.md).
- **No more invented 20 minutes:** a scraped service with no stated duration is `null` from
  `store-import.service.ts`, shows a blank duration box, and **Save is blocked** with a per-service
  message until it is filled. Duration stays required by the DB/API — no migration. No price is
  `priceType: 'unset'` ("No price"), as before.
- **The first-fetch fill is silent** (no "Filled in N items" banner, no warnings box) — only "nothing found" is said.
- **Re-fetch of the same link offers only what the PAGE changed** since the previous fetch
  (`admin-panel/src/lib/import-diff.ts` → `diffImportedFields`), so editing the address on the page and
  re-fetching lists just the address. Recorded on apply; a cancelled dialog does not count. Checked by
  `npm run test:import-diff` — **12/12 passed** (run once before the module existed: it failed).
- **Verified (executed):** backend `store-import.test.ts` updated and run against the OLD code first (it
  failed there), now 34/34; backend `tsc` + `eslint` clean; admin-panel `tsc` + `eslint` clean.
- **NOT verified:** the form behaviour itself (no dialog on the first fetch, blank duration, Save
  blocked, a re-fetch listing only the changed field) was **not exercised in a browser** — it needs
  `AUTOFILL_ENABLED` + a Groq key, and admin-panel has no test runner.

### Optional store data: pictures, stylists, prices, services (2026-09-28)

Client request: customers hesitate when asked for a lot, so ask for as little as possible. Full write-up
in [docs/optional-store-data.md](../../docs/optional-store-data.md). Uncommitted on `feat-jay`.

- **Changed:** all four are optional for every store/category (the Hospital/Restaurant-only
  `OPTIONAL_SERVICES_STAFF_CATEGORIES` is deleted). A service may be `unset` ("No price" — the
  microsite shows none). The hero without a photo puts the wait card in the photo's column instead of
  an empty "Hero photo" box. Owner-web, iOS/Android and the admin panel got a "No price" mode.
- **Migration `0030_optional_seats.sql` — applied to preprod on 2026-09-28; NOT yet on production.** Run it there before promoting the
  backend (`DEPLOY.md`). It makes the queue functions safe for a NULL seat and refuses a derived
  ₹0 checkout for a service-less entry.
- **Also fixed:** `about` images 404'd at `/media/*` (key prefix missing from the route's allow-list).
- **Verified (executed):** backend `tsc` + `eslint` clean, `vitest` **165/165** (17 files; the new
  `optional-store-data.test.ts` was run against the OLD backend first — 7 of its 11 fail there);
  `tsc` clean on `frontend`, `admin-panel`, `owner-web`; `eslint` clean on the files touched.
- **NOT verified — needs a database / running app:** migration 0030 and both smoke scripts
  (`smoke-rest.mjs` new section, `smoke-seatless.mjs`) were syntax-checked only, **never run**
  (no Postgres available; Docker Desktop's engine was not running). The microsite layout, and the
  owner queue with no stylists on owner-web / iOS / Android, were **not looked at in a browser or
  simulator**. `app` `tsc` has 2 pre-existing errors in files this work did not touch
  (`src/app/index.tsx` typed route, `expo-screen-orientation` not installed).
- **Known gaps left:** the server-rendered `/{phone}/card` logo has no broken-URL fallback; dragging
  a card into the "Any" group on owner-web sends a reassign the API rejects (pre-existing); wait times
  for a shared lane overstate when several are served in parallel.

### Mobile: customer detail sheet + live-card figures (2026-09-24)

- **Detail sheet** (`components/feedback/DetailPanel.tsx`): a waiting entry now shows a details card
  (position, seat, service, price, est. wait, source, visitor type) in the space that was blank, laid
  out **two per row** — six stacked full-width rows ran under the footer on a phone with a larger
  system text size and cut "Source" in half. Checked at font scale 1.0 and 1.3: no scroll either way. And
  the status badge is centred under the name (`StatusBadge` pins itself `alignSelf: flex-start`, so
  centring it needs a ROW with `justifyContent`, not a parent's `alignItems`). The middle scrolls;
  the actions stay pinned. An **in-service** entry keeps its one muted line: its footer (amount,
  add-ons, breakdown, two buttons) owns the screen, which is why the details grid was removed from
  here in the first place.
- **Home live card:** the figures dropped two steps (h2 → h4) and the unit rides beside the number
  ("**20** min"), because "60 min" as one h2 string filled its column and crowded the divider. The
  card is also **half as tall**: "Add walk-in" is now a pill in the top row beside the QR button
  instead of a full-width button under the figures. At ~210dp it pushed the seat boards off the
  first screen, and the seats are what an owner works from. `QueueBoard`'s section heading tightened
  to match. Verified on Android: the card, the seat chips and a full seat board now fit above the
  fold.

### Mobile: seat sub-line was cut on narrow phones (2026-09-24)

`"Serving Darshil · ~30 min"` truncated on a 393pt iPhone. The sub-line shares its row with the
avatar and the waiting badge (~26 characters at 411dp), so at 25 characters it fitted on the
Android emulator and cut on the phone.

- **The string is the BACKEND's.** `GET /queue` ships a built `subLine` and `mapSeat` passes it
  through; `app/src/lib/queue.ts::buildSeatGroups` is a parallel, **unimported** implementation, so
  editing the app's `t.format.servingEta` changes nothing on screen. Now noted in that function.
- `backend/src/lib/queue-engine.ts`: `~{n} min` → **`~{n}m`** (the walk-in sheet's existing form),
  and `"Available · ready for walk-in"` → **`"Ready for walk-ins"`**. Two unit tests assert these
  exactly; updated, **150 backend tests pass**.
- Shortening alone is not robust, so the sub-line is now `numberOfLines={2}`. Verified at font
  scale 1.15 with `"Serving Darshil · ~266m"`: wraps, keeps the figure, nothing cut.
- Noticed, not changed: a seat with people queued but nobody started reads "Ready for walk-ins"
  beside a "3 waiting" badge. The chair is genuinely free; the pair still reads oddly.

### Mobile: Settings correctness + density (2026-09-24)

Four **mobile-only** drifts from owner-web, found by reading the two settings screens side by side.
See [docs/mobile-settings-screen.md](../../docs/mobile-settings-screen.md).

- The footer showed a hand-written `"v2.4"` while the app shipped **1.0.3** — now read from
  `expo-constants`, and the key is out of `en.json` (a version is a build fact, not copy).
- "Signed in as **sharpcuts**" — the demo tenant's handle was the fallback when a session had no
  name. The clause is now dropped instead of guessed (`settings.footerNoUser`).
- "Notifications — N of M on" was computed from a hard-coded mock; the Notifications screen has no
  API behind its toggles. Now a static sub, matching owner-web. **Open gap: notification
  preferences still do not persist.**
- Email support used the `bell` icon; a `mail` icon was added to the set.

`TSettingsRow` tightened (14/58 → 11/52) so more than five rows fit on a phone.

Then all eight settings **sub-screens** were walked on a device:

- **Working hours** — every weekday truncated to `Mo…`/`Tu…`/`We…`/`Th…`; the day column had ~38dp.
  Abbreviating to `Mon`–`Sun` looked fixed on a 411dp emulator but still clipped `Mon`/`Wed` on a
  393pt iPhone — the row had ~2pt of slack, so there was nothing to widen it with. The row is now
  **two lines** (full day + switch, times below), which removes the constraint instead of tuning a
  number, and `TimeSelect` chips flex so every row's separator aligns.
- **Team logins** — the super owner was labelled "Co-owner" (the sub-line branched on two roles,
  not three); "Add co-owner" was a filled teal competing with the filled blue primary, now
  `outline`; the phone is formatted.
- **`db/seed.ts` never set `is_super_owner`** — the admin portal does, so only the fixture was
  wrong, but it is the repo's only fixture: `requireSuperOwner` would 403 in any local test.
  **Re-seed after pulling.**
- Appearance had "Brand color" beside "Button colour"; the app is now `color` throughout.
  **owner-web is still mixed and was left alone** — a two-surface copy decision.

### owner-web: live queue without a reload (2026-09-24)

Microsite check-ins showed up on the mobile app immediately but on the web dashboard only after a
hard refresh. The cause: owner-web never had a socket client.

It now uses a 60-second `typ: 'socket'` ticket (`POST /auth/socket-ticket`), which keeps the
access cookie httpOnly. `LiveRefresh` listens on `/owner` and calls `router.refresh()` on
Dashboard, Appointments and Calendar. Staff logins, and any case where the socket can't connect,
poll every 15s instead.

Deploy needs two settings:
- `NEXT_PUBLIC_SOCKET_URL` on owner-web, followed by a redeploy;
- the owner-web origin added to the backend's `CORS_ALLOWED_ORIGINS`.

Also fixed the same day: the **mobile** socket stopped for good about 15 minutes after sign-in.
- Cause: it reconnected with the expired access token captured at login, the server refused it,
  and Socket.IO does not retry a refusal.
- Fix: the socket now uses a token getter; a refused or kicked connection refreshes the session
  and re-dials; and it re-dials when the app returns to the foreground.
- owner-web re-dials the same way.

See [docs/owner-web-live-queue.md](../../docs/owner-web-live-queue.md). The smoke-socket E2E
section is written but has **not been run** yet: it needs a local API and a seeded throwaway DB.

### Theme parity: app vs owner-web (2026-09-22)

Same store, different colours on phone and laptop. The engine copies and the configs matched. The
cause was owner-web CSS ignoring the theme:

- hardcoded white labels on brand fills;
- white cards in dark mode;
- brand-coloured chairs always blue;
- an invisible seat-picker initial;
- blue "In service" chips.

Both surfaces now use one white-first ink rule on brand fills (3:1), and owner-web's surfaces follow
the theme. Details and the full table are in
[docs/18-theming-architecture.md](../../docs/18-theming-architecture.md) ("Why owner-web and the
app looked different").

### Mobile: Home redesign (2026-09-22)

Home is now a greeting header, then one scroll holding:

- a brand-coloured **live queue card**: Waiting · In service · Walk-in wait, plus one Add walk-in
  button and the QR shortcut;
- the **seat boards**, where tapping an empty seat opens the walk-in sheet with that seat chosen.

A Today (appointments) card was added and then removed at the owner's request. The Home and Settings
headers show the store's logo, or its initials on a solid brand tile (`ui/StoreMark.tsx`): the old
pale avatar vanished on warm themes. The duplicate Walk-in actions and the "0 waiting" pill are gone. `withAlpha` (`theme/ink.ts`)
keeps everything on the brand fill legible in dark mode. Home's tab icon is now a house on both
app and owner-web: the known Home/Calendar icon drift is resolved. owner-web's Home layout itself
is unchanged. See [docs/mobile-home-screen.md](../../docs/mobile-home-screen.md).

### Mobile: first-run onboarding tour (2026-09-22)

A four-page tour shown once per install, before sign-in: live queue, bookings, customers and
reports, and the shareable booking page. Each page shows a theme-drawn miniature of the real
screen. The `onboarded` flag (`tt_onboarded_v1` in SecureStore) is read with the session, so the
splash covers it. `app/` only; owner-web deliberately has no equivalent (reason in the doc). See
[docs/mobile-onboarding.md](../../docs/mobile-onboarding.md).

### Mobile: animated launch splash (2026-09-22)

The native splash now shows the calendar-and-clock mark alone (`splash-mark.png`, 150pt/dp, both
platforms). `TAnimatedSplash` starts on that identical frame: the mark glides into the TejoTime
lockup as the wordmark wipes in, then the whole thing lifts and dissolves onto the first screen once
the session is restored. It hides the native splash itself, on the mark's `onDisplay`, so the root
layout no longer does. `splash-logo-android.png` is gone. See
[docs/mobile-splash-and-branding.md](../../docs/mobile-splash-and-branding.md). It needs a native
build.

### Mobile: new app icon (2026-09-22)

The calendar-and-clock icon was re-issued as a clean 1024px master. Every icon asset is now generated by
`app/scripts/make-app-icons.mjs`: the iOS icon (alpha channel stripped for App Store Connect), the
Android adaptive layers (artwork re-fitted into the 66dp safe circle; the old foreground was
clipped by circular launchers), the themed monochrome layer and the favicon. See
[docs/mobile-splash-and-branding.md](../../docs/mobile-splash-and-branding.md) § App icon. It needs
a new native build to appear on devices.

### Mobile: text-size cap, launch screen, first-load skeletons (2026-09-22)

- **Oversized text on real iPhones.** RN followed the phone's text-size setting with no ceiling.
  `MAX_FONT_SCALE` (1.15) in `app/src/styles/scale.ts` now caps it in `TText` and every
  `TextInput`. See [docs/mobile-responsive-tablets.md](../../docs/mobile-responsive-tablets.md) §4.
- **Launch is one screen.** Font loading and session restore both draw `TSplashScreen`, replacing
  the old grey spinner and blank frame. See [docs/mobile-splash-and-branding.md](../../docs/mobile-splash-and-branding.md).
- **First-load skeletons** on Home (seat boards), Appointments and Reports, in place of false
  "No one in queue" / "No appointments" / "—" while `bootstrapping`. Customers already had one.
- `app/` only. owner-web is a browser app and the browser handles zoom itself, so it needs neither
  change.

### Mobile: subscription/upgrade UI removed for App Store (2026-09-17)

App Review rejected 1.0 (2) under guideline 2.1(b): an "Upgrade to Premium" button with no In-App Purchase behind it. Every
plan, subscription and upgrade surface was removed from `app/`. `owner-web` and the backend are
unchanged. See [docs/mobile-no-in-app-purchases.md](../../docs/mobile-no-in-app-purchases.md).

### Admin gallery drag-to-reorder (2026-09-22)

`admin-panel` `GalleryUpload` (`components/ImageUpload.tsx`) tiles are now draggable (native HTML5,
no dependency; Alt+←/→ from the keyboard), and tile 0 carries a "Main" badge because the microsite
mosaic shows it largest. No backend change — array order was already saved as
`gallery_image.position`. owner-web (arrows) and Expo (Move up) already reorder and are unchanged.

### Twilio A2P SMS opt-in (2026-09-21)

Optional, unchecked SMS checkbox on the public Check-in and Book forms. Join/book still succeed
with the box off; Twilio is only called when `queue_entry.sms_opt_in` / `appointment.sms_opt_in`
is true and `customer.sms_opt_out_at` is null. Migration `0027_sms_opt_in.sql`. Campaign paste and
the $15-fee warnings: [docs/sms-opt-in-a2p.md](../../docs/sms-opt-in-a2p.md).
2026-09-22 pre-submit pass (US-only campaign): consent text raised to 13px / `--text-strong`,
Privacy §5 + Terms §18 gained the stock "originator opt-in data" line and now say STOP stops
texts from TejoTime; the doc lists all 4 samples with a pre-submit checklist. Alerts 2–4 (`smsBodyEta`,
`smsBodyYourTurn`) no longer repeat "Reply STOP…HELP" — only the join message carries it — and
the em dash is gone so every body is GSM-7 / one segment. The join message states frequency as
"We'll text you up to 3 more updates for this visit" (was "Up to 4 msgs/visit").
2026-09-28: Privacy §5 gained Twilio's exact required sentence ("We do not sell or share your SMS
opt-in data or personal information with third parties for marketing purposes.") as its own
paragraph, and the policy's "Last updated" date moved to September 28, 2026.

Owner-web and Expo were **not** given an opt-in control — `message_flow` is website-only, so an
owner walk-in with a phone must not text. `SMS_ENABLED` stays false until the campaign is Approved.

### Owner-web help chat (2026-09-14)

The product chatbot now also mounts on `owner-web` (login + signed-in shell) via BFF
`/api/chat` → `POST /public/chat`. Same `CHATBOT_ENABLED` flag as marketing/microsite. Not on
Expo or admin-panel. See [docs/customer-chatbot-v1.md](../../docs/customer-chatbot-v1.md) §5c.

### Cookie consent, GDPR/CCPA (2026-09-11)

Banner + preferences modal + `/cookies` policy + a server-side audit log, across `frontend/` and
`backend/` only. **No new npm dependencies, and no analytics or advertising tag was added** —
Consent Mode here is pure future-proofing. Full write-up:
[docs/cookie-consent-v1.md](../../docs/cookie-consent-v1.md).

Three decisions worth knowing before touching it:

- **The cookie is host-only.** `cookie_consent` is set with NO `Domain` attribute, so it never
  travels to `business.tejotime.com` or `admin.tejotime.com`. `Domain=.tejotime.com` would have
  attached the record and its `visitorId` to every owner-portal and admin API call.
- **Nothing is stored before a choice.** `visitorId` is minted with `crypto.randomUUID()` at the
  click and lives only inside the cookie JSON. Verified: first visit has empty cookies and empty
  localStorage.
- **The banner renders BEFORE `{children}`.** It is `position: fixed`, so DOM order changes
  nothing visually — but rendered last it took 60+ tab stops to reach, and rendered first it takes
  1. Do not move it back.

Server side, `consent_log` (migration 0026) stores no IP and no user agent; `country_code` comes
from the CDN edge header and a client-supplied `countryCode` is a 400, because a forgeable field
would make the audit log worthless as evidence.

Verified (all executed): `npm test` → **12 files, 131 tests**; `tsc`/`eslint` clean both apps;
`next build` clean with `/cookies` prerendered; migration idempotent on a second run; and a
headless-Chrome pass covering storage-before-choice, no banner in server HTML, cookie attributes,
Reject/Accept parity, the full keyboard-only path, 320px, the 1.5s microsite delay, and a console
with no hydration warnings. **Not verified:** a real CDN edge header, and the `_ga` sweep against
genuine analytics cookies (no tag exists to create them).

### Marketing landing page chatbot (2026-09-11, follow-on)

The chatbot now also runs on `tejotime.com/` — asked for after v1 shipped, and out of the
original scope, which deliberately excluded the marketing site.

It is a **different brain on the same machinery**. There is no business context on the landing
page, so it answers about the product from `backend/src/lib/chat-platform.ts` → `PLATFORM_FACTS`
(8 product FAQs, 3 plans, 6 features, 3 steps, 9 industries), hand-mirrored from
`frontend/src/i18n/en.json` → `landingData` and guarded by **`npm run check:chat-facts`** (imports
the module through `tsx` and compares field by field; mutation-tested against a changed price and
a dropped FAQ). Endpoint `POST /public/chat`, plus `GET /public/chat/status` because the landing
page is statically rendered and has no payload to carry the flag — a failed status call leaves
the launcher hidden.

Two refactors made it fit rather than duplicate:
- `backend/src/lib/chat-text.ts` now holds the ranking both bots share. The *vocabulary* stays
  with each bot on purpose — one shared dictionary would make every question look a little like
  every other. `chat-faq.ts` kept its entire public API, so its 24 tests passed unchanged, which
  is what makes the refactor trustworthy.
- `ChatWidget.tsx` is surface-agnostic: `send`, copy, `onAction`. The microsite passes the store
  call; the landing page passes the platform call and routes actions to its own anchors and its
  Request-access modal.

The sharp edge here is different from the store bot's: this one talks to a prospect about money
while the page runs in pilot mode with two of three plans unpriced. `chat-platform.test.ts` pins
the honest-refusal behaviour, including a regex that fails if a dollar figure ever appears in a
pricing answer.

Verified: `npm test` → **11 files, 124 tests**; `tsc`/`eslint` clean both apps; `next build`
clean; `check:chat-facts` passes and fails correctly when mutated; and a headless-Chrome pass over
the real dev stack on desktop and phone — launcher shows, pricing chip answers with the real plan
table, "See pricing" scrolls the page, "Request access" opens the pilot modal, and the store
microsite chat still behaves identically. 0 exceptions, 0 failed requests, 1 navigation.

### Customer microsite chatbot v1 (2026-09-11)

A help chat on the public store page (`frontend/` only — not the homepage, owner-web, mobile or
WhatsApp). **Off by default** (`CHATBOT_ENABLED=false`); **no paid key required**. Full write-up:
[docs/customer-chatbot-v1.md](../../docs/customer-chatbot-v1.md).

- **Layer A, always on:** `backend/src/lib/chat-faq.ts` — a pure, deterministic answerer. Owner
  FAQ verbatim when the question matches (synonym table + coverage/precision score, threshold
  0.5), else a reply built from the page's own facts (hours, open/closed, address, phone,
  services with the page's price labels, team, live wait), else an honest fallback that names the
  page's buttons. Never invents; the facts come from the same microsite DTO the page renders.
- **Layer B, optional:** `backend/src/integrations/chatbot.ts` — Gemini (default) / Groq free
  tiers, OpenAI only if explicitly chosen. Never throws; any failure (no key, 429, timeout) is
  `null` and Layer A answers. Skipped when Layer A already has a confident FAQ (≥ 0.9).
- **Endpoint:** `POST /api/v1/public/businesses/:key/chat` (`:key` = slug or digits-only phone),
  strict zod body, own limiter `publicChat` 20/hr/IP, `404 CHATBOT_DISABLED` while off. Read-only
  by construction — the service imports nothing that can write. Public payload now carries
  `chatbotEnabled`.
- **Widget:** `frontend/src/components/chat/ChatWidget.tsx` + `chat.css`, mounted in
  `MicrositeClient` behind `site.chatbotEnabled`. Theme-token styled; lifts above the resume pill;
  full-height sheet on phones. Suggested actions call the page's own handlers; Call is a `tel:` link.
- **Response `mode`** has a fourth value, `facts`, beyond the three in the brief — a store-fact
  answer is not an FAQ match and labelling it as one would hide what the bot is actually doing.

Verified (all executed): `cd backend && npm test` → **10 files, 105 tests, all passing** (three
new files: `chat-faq`, `chatbot`, `public-chat`); `tsc --noEmit` and `eslint` clean on both apps;
`frontend` `next build` clean; `scripts/smoke-rest.mjs` against a throwaway `tejotime_smoke` DB
with `CHATBOT_ENABLED=true` on `:8090` → **117 passed, 0 failed** (15 new `PUBLIC CHAT`
assertions, including "a 'join for me' message leaves the queue count unchanged and mints no
ticket"); and a second instance with the flag off → `404 CHATBOT_DISABLED` + `chatbotEnabled:false`.
**Not verified:** a real Gemini/Groq call (no key on this machine — the seam is exercised with a
stubbed `fetch`), and the widget in a browser (no browser tests exist; see §4).

Known gaps: platform-wide flag only (no per-store toggle — would need a `business` column and the
owner-web + mobile setting per §11.1); the matcher is English-first; no analytics beyond a log line.

### Mobile tablet support (2026-09-08)

`app/` was portrait-locked and phone-only. Now: **tablets rotate, phones stay portrait**
(`ios.infoPlist` for iPad, `lib/orientation.ts` + `expo-screen-orientation` for Android, since
`android:screenOrientation` has no `sw600dp` variant).

Three bugs found on the way, all of which had been shipping:

1. **`react-native-size-matters` never stops growing.** Its ratio is `window.width / 350` with no
   ceiling, so on an iPad every `moderateScale()` padding, radius and gap inflated **2.4–3.9×** —
   the whole UI rendered as a scaled-up phone. `styles/scale.ts` now shadows the library's
   exports (all 550 call sites already import from there) with a clamped, screen-short-side basis.
2. **It also samples the window once at import time,** which was only safe while the app was
   portrait-locked. `StyleSheet.create` runs at module load, so with rotation enabled the ramp
   would have frozen at whatever the app launched at.
3. **Tablet detection was `width >= 768`,** which misses an iPad mini (744dp) and every small
   Android tablet in portrait, and misfires on a large phone in landscape. Now the *screen's short
   side* ≥ 600dp, which is orientation-invariant.

Layout: `lib/responsive.ts` (pure), `useResponsive` / `useTabContent`, 720→900dp content column,
2-up grids for customers / appointments / stats-by-staff / queue seats, landscape safe-area edges,
height-capped sheets. `QueueBoard`'s drag-and-drop now hit-tests **x as well as y** — with seats
side by side, a y-only test drops cards on the wrong seat.

Verified: `tsc --noEmit`, `expo lint`, `expo export` for both platforms, and
`npm run test:responsive` (1262 assertions, 11 devices, mutation-checked against the old
behaviour). **Not verified on a real device or simulator** — the layout itself is unexercised.
Full write-up: [docs/mobile-responsive-tablets.md](../../docs/mobile-responsive-tablets.md).

### Microsite team avatars (2026-09-07)

Uploaded staff photos never showed on the live page. Not a save or a serving bug — verified end
to end that `staff.avatar_url` persists, the public DTO exposes `avatarUrl`, and `/media/...`
302-redirects to a signed bucket URL that returns `200 image/jpeg`. The card in
`sections.tsx::LiveBoard` simply never rendered it; `photo` and `avBg` had sat unused on the
`LiveMember` interface since the section was written.

`MemberAvatar` renders a round, cover-fitted photo, falling back to the member's **initials on
`avBg`** when there is none, and again via `onError` if the signed redirect fails. Plain `<img>`
(with the gallery's existing `eslint-disable`) because `next/image` would need the bucket host in
`remotePatterns`. Confirmed against the actual server-rendered page: John's photo `src` present,
`SS` / `L` / `M` monograms for the three staff without one.

### Multi-service selection (2026-09-07)

The microsite and the mobile walk-in sheet let a customer pick exactly **one** service. Real
visits are routinely "haircut AND a hair spa", so the second service was invisible: the wait-time
engine sized the visit at 30 minutes instead of 90, and checkout suggested ₹350 instead of ₹1150.

- **No new shape for the queue.** A multi-service visit is stored the way `queue_extend` already
  stores add-ons: `service_id` = first service, `service_name` = "Haircut + Hair Spa",
  `extra_minutes` = Σ of the rest (read by `estMins`), one `queue_entry_extra` row per extra
  (summed by `billingFor`). Both numbers were therefore already correct once the rows existed.
- **Migration 0025** adds `appointment_service` (bookings must itemise — a booking is made now and
  checked in later) and `queue_attach_services()`, which does what `queue_extend` does but works
  on a **`waiting`** entry; `queue_extend` refuses anything not already `in_service`, by design.
  `appointment_check_in` replays those rows so nothing is lost at the counter.
- **APIs** take `serviceIds[]` and still accept the legacy singular `serviceId` (folded in first),
  so already-shipped clients keep working. Slot length is the **sum** of the chosen services — a
  90-minute visit books a 90-minute hole. An unknown id is a **404**, never a silent drop.
- **UI**: microsite service cards are square checkboxes with a running "N selected · M min" total
  and a visit total that stays a range when a range-priced service is in the cart; the mobile
  `ServiceCard` gained a `multiSelect` tick box and the walk-in sheet the same total.
- **Tests**: 11 new Tier-1 assertions ("MULTI-SERVICE VISITS"). Suite now **93/93**, exit 0.

### Multi-day booking on the microsite (2026-09-07)

"Book an Appointment" was **today-only** — `fetchSlotsForToday()` hardcoded one date — so a
customer arriving late in the day saw whatever was left of today and got pushed at the waitlist.
The seeded salon shows the shape of it: **today had 1 slot left at 7:30 PM while the next open
day had 20.**

- **No backend change was needed.** `GET /public/businesses/:slug/slots` already accepted `date`
  and `staffId`, resolved that weekday's hours, excluded taken appointments, and filtered past
  times with `cursor.isAfter(now)` (a no-op for a future day). `bookSlot` already took any
  `slotStart` and `preferredStaffId`. The client API wrapper already forwarded all three params.
- **Client** (`MicrositeClient.tsx`): a `bookDate` state and a 14-day horizontal day strip with
  closed weekdays greyed rather than hidden. `fetchSlots(serviceId, date, staffId)` replaces the
  today-only version and takes its inputs as arguments — every caller fires from the event that
  changes one of them, so reading state there would fetch the previous day. A `slotReq` ref drops
  out-of-order responses.
- **Two latent bugs fixed on the way.** The date was built with `toISOString().slice(0,10)` — the
  **UTC** day — so a customer in IST before 05:30 asked for yesterday and was told nothing was
  available. Now local date parts. And provider choice never reached the slots query, so the
  times shown ignored which chair was picked; a named provider now narrows availability.
- **Check in stays a separate entry point.** "Join the walk-in waitlist instead" is now a
  fallback only: selected day has no times AND it is today AND the store is open. It used to
  appear for any empty day, which will now be most future days a customer browses.
- **Copy**: `timeLabel` → "Choose a date and time"; empty states name the day
  (`slotsEmptyDay` / `slotsClosedDay`); `slotsEmpty` / `slotsEmptyClosed` deleted as dead, keeping
  the microsite dictionary's zero-unused-key property.
- **Out of scope, still absent:** cancel, reschedule, calendar export.
- **Tests**: 12 new Tier-1 assertions in `smoke-rest.mjs` ("MULTI-DAY BOOKING + PREFERRED
  PROVIDER"). Suite now **82/82**, exit 0.

### Service pricing modes — fixed vs range (2026-09-07)

A service can now be priced two ways, and the store says which instead of every surface guessing
from a zero.

- **DB** — migration `0024_service_price_range.sql` adds `service.price_type`
  (`fixed | range | unset`) and `price_max_paise`, with `ck_service_price_shape` enforcing one
  shape per mode. **The backfill is the decision worth knowing:** `price_paise > 0` → `fixed`;
  `price_paise = 0` → **`unset`**, not a fixed zero and not a bounded range. Those rows had no
  price and no bounds to invent, so they are recorded as unpriced and the write schemas refuse
  `unset` — an owner opening one must choose a mode. `unset` can never be created again.
- **Checkout** — `queue_checkout` raises `TEJO:AMOUNT_REQUIRED` (→ 422) when no amount is passed
  for a `range` or `unset` service. Deriving would bank the band's *minimum* into
  `visit.amount_paise`, which is the same under-reporting migration 0020 was written to stop.
  `GET /queue/:id` returns `amountRequired` and a **null** `suggestedAmount` for those, so the
  sheet has nothing dishonest to pre-fill. Fixed services are unchanged end to end.
- **One resolver** — `backend/src/domain/money.ts::servicePricing` reads a row into
  `{ priceType, price, priceMax, amountRequired }`; the owner service list, the public microsite
  DTO and the checkout billing all go through it.
- **UI** — Fixed/Range pickers in `owner-web/ServicesEditor`, `admin-panel/StoreForm` and the
  mobile `ServiceEditSheet`; the microsite renders `₹min–₹max` for a band and **"Price on
  request"** for an unpriced service (the old `priceVaries` key is gone). Range checkout starts
  with an **empty** amount box in both `owner-web/QueueDetailSheet` and mobile `DetailPanel`.
- **Admin provisioning got stricter**: `priceRupees` is now `.positive()`. A named service is a
  priced service. Categories that legitimately have no menu (Hospital, Restaurant) send no
  services at all and are unaffected.
- **Tests — all executed and green** against a local Postgres 17 + migrated + seeded database:
  `backend` vitest **60/60**, `smoke-rest.mjs` **70/70** (exit 0), `smoke-socket.mjs` **6/6**
  (exit 0). The admin create-store (201) and edit-store (200) paths were driven directly with a
  two-range-service payload, and the range→fixed switch verified to clear `price_max_paise`.
- **Two pre-existing smoke-script bugs surfaced once it could finally run.** `first John waiter
  ETA ~45 min` asserted the *undecayed* estimate — the seed pins the in-service head 15 minutes
  into a 45-minute service and `remainingMins` decays it, so the real value is ~30 and falling.
  It now asserts the band, not a literal, so it cannot rot again. And the range-checkout test
  seated its walk-in with `staffId: 'auto'`, which by that point picks a seat that is already
  serving; `queue_start` raised SEAT_BUSY and the 422 assertion then passed for the **wrong**
  reason (INVALID_STATE is also 422 — only asserting on the error *code* caught it). It now
  creates a dedicated idle seat.
- **Smoke scripts fixed while in there**: both posted `{ handle }` to `/auth/login`, which
  `loginSchema` (`.strict()`, requires `phone`) rejected as a 400 — every run failed on its first
  assertion. They now post the seeded phone. `README.md` carried the same stale credential.
- **The seed gained a fifth service**, `Hair Extensions` (₹2,000–₹6,000), as the range fixture.
  `smoke-rest.mjs` now expects 5 microsite services, not 4.

### The U.S. market repositioning (marketing site)

The public site has been rewritten from India-market copy to a U.S. launch, against a client copy
guide. **Shipped** in `bc0b482`:

- Homepage copy replaced wholesale — hero, proof bar, industry cards, feature section, online
  booking, walk-ins, client management, getting started, pricing, FAQ, closing CTA.
- Internal production notes removed from the public site; no `$XX` placeholder pricing anywhere.
  Pricing is Starter ($9.99/month — the free first month was dropped and every "Start Free" button became "Get Started" on 2026-10-28) / Business (**"Coming soon"**) / Multi-location
  (contact us).
- "Walk-ins" reframed as an **optional** walk-in waitlist, because walk-ins don't fit every target
  industry.
- Med-spa and physical-therapy copy carries **no HIPAA, medical-record, insurance, or compliance
  claims** — those capabilities are not verified. Keep it that way.
- The unverified social-proof gallery was replaced with a `ProductTour` component until real pilot
  photography and testimonials exist.
- New routes: `/industries/[slug]` (9 industry pages), `/resources`, `/terms`, `/accessibility`;
  `/privacy` rewritten.
- 2026-09-30: industry pages moved to the root (`/barbershops`, …).
- 2026-10-01: **industry pages removed** — the cards open live US stores instead, and every old
  industry URL 308s to its store. See §1 and `architecture.md` §7.

### The customer booking page (microsite) copy + correctness pass

Same U.S.-market repositioning, now applied to the **public customer microsite** (`/{phone}`).
Full record: **`docs/customer-booking-page-copy-2026-09-06.md`** — read it before touching
microsite copy. The three things worth knowing here:

- **One vocabulary rule drives the whole page.** "Book an Appointment" = a scheduled visit,
  "Check in" = a walk-in. Never "Free" for *available*, never `$0` for *unpriced*.
  Service cards now open the **booking** flow (they say "Book"); the Team section and the hero
  own the walk-in flow.
- **A closed store no longer invites walk-ins.** `walkInsClosed` gates every walk-in control and
  swaps them to booking. The gate is `hours.length > 0 && !isOpen`, **not** `!isOpen` — a store
  that never configured hours reports `isOpen: false` forever, and gating on the raw flag would
  have switched check-in off for every one of them. UI-only; the API still accepts an
  out-of-hours join.
- **`openStatus` gained `nextOpenLabel`** ("Monday at 10:00 AM", business-timezone-resolved) so a
  closed page can say when to come back. Covered by `backend/tests/unit/open-status.test.ts`.

A second review pass caught what the first missed: `LiveStatusLine` was **hardcoded English**
saying "All 4 free" in the two most prominent slots on the page, the closed gate stopped at the
outside of the provider cards, and `joinAfterTrack` bypassed it entirely. Also removed: the dead
`DomainProfile.liveNote` / `.ctaSub` (ten stale strings), dead `trustCells` (which rendered an
empty About band on stores with reviews but no About copy), and salon-only vocabulary — "shop",
"chair", "token" — from strings every vertical sees. A dead-key audit over the microsite
dictionary now reports zero unreferenced keys.

### Legal pages

`/privacy`, `/terms`, `/accessibility` render from `frontend/src/i18n/en.json` through
`components/legal/LegalPage.tsx`. Company-specific facts are `{token}` placeholders resolved from
`t.legal`; **an unfilled token renders as a visible amber marker** so an unverified detail cannot
ship unnoticed.

All four values are now filled:

| Key | Value |
|---|---|
| `entity` | `INFRANET IT SOLUTIONS LLC` (was `TejoTime`, changed 2026-10-01 after the Twilio A2P rejection, see `docs/sms-opt-in-a2p.md`) |
| `address` | `4213 Lee Blvd, Lehigh Acres, FL 33971` |
| `supportPhone` | `+1 (239) 506-1324` |
| `governingState` | `the State of Florida` |

There are currently **zero** pending markers on any legal page.

The /privacy and /terms intros open with "TejoTime is operated by {entity}." The same sentence,
`t.brand.operatedBy`, also appears in the marketing footers (`app/page.tsx`, `MarketingChrome.tsx`)
and the store booking page footer (`MicrositeClient.tsx`). Twilio needs the website to name the
registered brand's legal entity.

> These are solid, product-accurate drafts, **not attorney-reviewed**. The liability, indemnity and
> governing-law sections in particular should get a lawyer's read before launch.

### Contact details unified across all four apps

`+1 (239) 506-1324` / `4213 Lee Blvd, Lehigh Acres, FL 33971` are now the single source of truth in
`{app,admin-panel,owner-web}/src/lib/support.ts` (`SUPPORT`) and in `frontend`'s `t.legal`. The
previous Indian support number is **gone from the entire monorepo**.

The address renders in the real contact blocks — owner-web support card, the app's support block,
admin login help, and all three legal pages — but deliberately **not** in the compact two-item
strips (app tab bar, login rows), where it would be noise.

---

## 2. Fixes landed alongside

- **`shell()` client/server crash.** `owner-web`-style `shell()` was exported from
  `MarketingChrome.tsx` (`"use client"`) and called by the server-rendered industry and resources
  pages, which **broke the production build**. Extracted to
  `frontend/src/components/landing/shell.ts` with no `"use client"`. `tsc --noEmit` does not catch
  this class of bug — only `npm run build` does.
- **Industry card copy truncation.** `globals.css` clamped `.tj-photo-body` to 2 lines below 680px.
  The new, longer client-approved copy truncated mid-sentence on every phone. Clamp removed.
- **Toast overlapping the closing CTA.** The toast was `position: sticky`, so at the end of the page
  it resolved to its flow position on top of the Start Free / Book a Demo buttons. Now `fixed`, with
  an iOS safe-area inset.
- **Anchor links landing under the sticky header.** Added `scroll-padding-top` (88px desktop, 80px
  mobile).
- **`/terms` horizontal overflow** at 320–360px from a non-wrapping pending-marker chip.

Verified with a scripted audit across **6 viewports × 6 pages**: no horizontal overflow, no clipped
text, no JS errors. Frontend, owner-web and admin-panel all typecheck; frontend builds and lints
clean.

---

## 3. Known gaps, roughly by severity

### Security / correctness

- **`verifyAdminOtp` mints a full 12h admin JWT against a hardcoded constant.** Flag-gated off
  (`OTP_ENABLED=false` everywhere, including production), but it is a complete auth bypass if the
  flag is ever turned on before real OTP verification is implemented.
- Admin tokens are signed with **`JWT_ACCESS_SECRET`, the same secret as owner tokens** — only the
  `typ` claim separates them. A separate secret would be safer.
- Refresh tokens are stored as `sha256(jti)` with **no per-device metadata used** —
  `auth_session.user_agent` / `.ip` exist but are never written, so there is no session list and no
  targeted revoke.
- **Public writes are not idempotent** — the `idempotency_key` table exists but no middleware uses
  it. A double-tapped "join queue" creates two entries.
- **`audit_log` exists but nothing writes to it.**
- `otp_verification`, `payment`, and the payments/SMS webhook handlers are scaffolding only.

### Infrastructure

- **`owner-web/` has no `Dockerfile` and no `railway.toml`** despite `DEPLOY.md` listing a
  `tejotime-owner` service at `business.tejotime.com`. The only app service without
  config-as-code.
- **`owner-web/` has no CI job.** Lint and build it by hand before merging.
- **Store-page renders probably share one `publicRead` budget.** The frontend server fetches the
  microsite from the API from its own IP, so every visitor's server render counts against the same
  60/min key. Pre-existing; the homepage now linking nine stores makes it likelier to bite, and the
  page would show its "failed to load" state. Unverified — check prod logs for 429s on
  `/public/businesses/by-phone`.
- CI does not run `check:theme`, `check:crop`, `check:axes` or `test:theme`, so the four theme
  mirrors can drift silently.
- Migrations are manual and unversioned in deploy — nothing enforces schema-before-image.
- Backend pinned to one replica (see `deployment.md` §4).

### Product

- **Staff `/owner` sockets join a seat room that nothing emits to**, so staff clients silently fall
  back to polling for live queue updates. Seat-scoped emitters are unimplemented.
- **Joining a queue outside business hours is still allowed by the API.** The microsite hides
  every walk-in control when the store is closed, but `POST /public/businesses/:slug/queue` does
  not check. A server-side rule needs a product call — shops that run late are a real case.
- **No cancellation / no-show policy field on `business`**, so the booking flow cannot state or
  link one. The copy review asked for it; it needs a column and an owner-portal editor first.
- **Appointments cannot be rescheduled, cancelled or exported to a calendar**, and booking slots
  are **today-only** — which is what constrains the booking copy on the microsite.
- Backend still defaults `DEFAULT_CURRENCY` to **`INR`** with prices in paise, and `business.timezone`
  defaults to `Asia/Kolkata`, while the marketing site is now U.S.-facing. **This needs resolving
  before a real U.S. launch** — it is the largest open inconsistency in the codebase.

### Documentation / structure

- `docs/00`–`docs/18` describe a stack that was never built (Prisma, Redis, BullMQ, Supabase).
  Accurate for the data model, error catalog and role matrix; actively misleading for the stack.
  `DEPLOY.md` and `docs/qa-report-*.md` are current.
- Six-plus utility modules duplicated across the web apps **by hand with no sync guard** —
  `countries.ts`, `phone.ts`, `format.ts`, `support.ts`, `frontend-url.ts`, `PhoneField`, `i18n`.
- i18n migration is partial; `owner-web` in particular still has many inline strings.
- Duplicate migration prefix `0016`. Use `0025+` going forward.

---

## 4. Testing reality

Thin, and worth being honest about:

- `backend/tests/unit/` — **10 vitest files, 105 tests**: pure functions (`queue-engine`,
  `eta-notify`, `ttl-cache`, `sms`, `service-pricing`, `open-status`, `chat-faq`) plus two
  router/seam tests over `supertest` with `fetch` stubbed (`public-chat`, `chatbot`).
- `frontend/src/theme/engine/__tests__/run.ts` — framework-free theme self-check.
- `app/src/lib/__tests__/responsive-check.ts` — framework-free self-check for the mobile app's
  breakpoint/grid arithmetic (`npm run test:responsive`).
- `backend/scripts/smoke-rest.mjs` / `smoke-socket.mjs` — end-to-end smoke against a running,
  seeded server.

**No route or integration tests, no DB tests, no frontend tests, no coverage gate.** The mobile
app has no test runner either — its only automated coverage is the pure-arithmetic responsive
self-check above.
The microsite copy pass is the sharpest example: its backend half is unit-tested, and every one of
its rendering changes — the `$0` rule, the closed-state gate, the per-store page title — is
verified by nothing but a manual look.
`supertest` covers three routers (webhooks, public chat, and the chatbot seam) and nothing else. Permission guards, tenant scoping, the plpgsql
functions and the BFF proxies are verified only by smoke scripts and manual QA
(`docs/qa-report-2026-07-10.md`).

Practical consequence: when you change a guard, a scope, or a `queue_*` function, **exercise it
manually or extend the smoke scripts** — nothing else will catch a regression.

---

## 5. Suggested next steps

1. Resolve the **currency/timezone mismatch** (`INR`/`Asia/Kolkata` defaults vs a U.S. launch).
2. Add `owner-web` **`Dockerfile` + `railway.toml` + a CI job** — it is deployed but unconfigured.
3. Wire the four guard scripts into CI so theme mirrors cannot drift.
4. Get the legal pages **attorney-reviewed** before launch.
5. Implement real admin OTP, or remove `verifyAdminOtp` entirely rather than leaving a
   flag-gated bypass in the tree.
