# WACRM — the WhatsApp CRM inside the admin panel

**Status:** Phase 1 built 2026-12-02 (branch `paypal`); **Campaigns** (§8a) added 2026-12-11.
Phases 2 and 3 are not started.

WACRM is the open-source **"CRM Template for WhatsApp"** (ArnasDon/wacrm, MIT, Next.js + Supabase)
moved into TejoTime. It used to run as a separate app with its own Supabase project. Its contacts
were TejoTime store owners, typed in by hand.

It now runs inside the admin panel at **`/wacrm`** (admin.tejotime.com/wacrm). It uses:
- TejoTime's backend and Postgres;
- TejoTime's stores as its contacts;
- the one WhatsApp webhook TejoTime already had.

Supabase is gone from it entirely.

**Who can use it:** the **platform owner** only (`admins.role = 'owner'`). Owner-web and the mobile
app are not involved, so the three-surface rule (CLAUDE.md §11.1) does not apply.

## 1. Decisions (client, 2026-12-02)

| Topic | Decision |
|---|---|
| Phases | **Phase 1:** Dashboard, Inbox, Notifications, Contacts, Pipelines, Broadcasts, Settings. **Phase 2:** Automations + Flows. **Phase 3:** AI Agents. Each phase ships and is tested on its own. |
| UI | The CRM's screens and behaviour stay as they were. The UI is called **WACRM** and opens full screen, with its own sidebar and "Back to admin". It opens in **light mode** (client, 2026-12-03, §11.1); the CRM opened in dark, and the header's moon/sun button still switches. The admin sidebar shows **WACRM** right under WhatsApp Messaging, for owners only. |
| Look | **The admin panel's colours** (client, 2026-12-04, §11.1). The light mode is the admin panel's slate and blue, copied from `app/(admin)/globals.css` and checked by `check:wacrm`. The sidebar's title is the text "WhatsApp CRM", **with no logo** (the TejoTime logo was tried and taken out the same day). **Dark mode is kept**, recoloured in the same slate and blue (the admin panel itself has no dark mode). The CRM's violet accent and its accent picker are gone. |
| Contacts | **The stores, read-only.** No adding, importing, editing or deleting. Notes *about* a store are still allowed. A broadcast can also go to **typed numbers** (client, 2026-12-10, §8), which never become contacts. |
| Tags and custom fields | **Gone from every screen** (client, 2026-12-03, §4a). The API keeps them, so drafts saved earlier still send. |
| Templates | The CRM's **Meta-synced** template manager stays: sync, create, edit, delete. It needs `WHATSAPP_WABA_ID`. WhatsApp Messaging keeps its own templates in code. |
| Settings | **Removed:** WhatsApp credentials (they are env), Your profile, Login & security, Appearance, API keys. **Kept:** Overview, Templates, Quick replies, Inbox, Deals & currency, and Team members (a read-only list of the owner admins). Fields & tags was removed on 2026-12-03. Inbox gained the **auto-reply** on 2026-12-03 (§6a), and its "Reply time target" card became the auto-reply's wait the same day. Since 2026-12-04 the card sets the auto-reply's own wait (0051) and its gap (`reply_target_minutes`, also the dashboard's "late" line). Since 2026-12-15 it is the **AI auto-reply** card: the switch, the wait, the gap and "Try a message", with no message box. |
| Auto-reply | **An AI decides** (client, 2026-12-15, §6a). It answers only questions about TejoTime and interest, briefly, in the store's language, with **no price and no link**, and offers a 5-minute demo call. It stays quiet for a store's own WhatsApp Business messages (welcome, away message, address card, links), greetings, "ok", "not interested" and anything unclear. It stays out of a chat for 24 hours after a person replies. With the AI unavailable nothing is sent: the fixed text it replaced ("Hello, welcome to Tejotime!…", 2026-12-03 to 2026-12-15) answered the stores' own bots and is never a fallback. Keyword rules, menus and AI Agents stay in Phases 2 and 3. |
| Dashboard | Until the first conversation, it shows a **"Get set up" checklist with two steps**: WhatsApp sending is set up, and a template is approved. The CRM's "Connect WhatsApp" became that read-only check, "Add contacts" is gone (contacts are the stores), and "Add another owner" was removed on 2026-12-02. |
| Pipeline currency | **Each pipeline has its own currency** (client, 2026-12-03, §9a), chosen when it is made and changeable in Manage Pipelines. Every deal in it is in that currency, so the deal form no longer asks. Settings' default currency is only what a new pipeline starts on. |
| Opted-out stores | **The Inbox may message them.** Broadcasts and campaigns still skip them, using WhatsApp Messaging's exclusion rules. |
| Campaigns | **A separate item under Broadcasts** (client, 2026-12-11, §8a): one template to many stores in batches of N, one batch at a time, each at its own date and time (10:00 AM, a day apart, by default) or Manual (no time) with Send now, within the daily limit `WHATSAPP_DAILY_CAP`. Stores only; search + tick list; the Interested flag reused; retries manual. Broadcasts unchanged. |
| Access | Owner admins only. The API refuses everyone else (`requireOwner`), the proxy answers 403, and the sidebar hides the link. |
| Database | Only the changes that are needed: reuse what exists and add the rest, prefixed `wacrm_`. |

Never ported:
- auth pages (login, sign-up, password reset), `/join` invitations;
- the public `/api/v1` API and API keys;
- outgoing webhooks and the MCP server;
- the in-browser broadcast sender;
- CSV contact import and the CSV broadcast audience. (Numbers can be **typed** into a broadcast since
  2026-12-10, §8; they are not imported as contacts.)

## 2. Where it lives

| Part | Path |
|---|---|
| Migrations | `backend/db/migrations/0048_wacrm.sql`; `0049_wacrm_auto_reply.sql` (§6a); `0050_wacrm_pipeline_currency.sql` (§9a); `0051_wacrm_auto_reply_now.sql` (§6a); `0054_wacrm_typed_numbers.sql` (§8); `0058_wacrm_campaigns.sql` and `0059_wacrm_campaign_schedule.sql` (§8a); `0061_wacrm_auto_reply_ai.sql` and `0062_wacrm_auto_reply_insights.sql` (§6a) |
| API module | `backend/src/modules/wacrm/` (one `*.routes.ts` + `*.service.ts` per area, `wacrm-webhook.ts`, `stores.ts`) |
| Pure helpers (ported with their upstream tests) | `backend/src/lib/wacrm-*.ts` (`wacrm-campaign.ts` is Campaigns' own rules, §8a) |
| AI auto-reply (§6a) | `backend/src/lib/wacrm-auto-reply-ai.ts` (prompt, fact sheet, answer checks; pure), `backend/src/integrations/wacrm-ai.ts` (the Groq call), `modules/wacrm/auto-reply.service.ts`; the card `admin-panel/src/wacrm/components/settings/auto-reply-card.tsx` |
| Mount | `adminRouter.use('/wacrm', requireOwner, wacrmRouter)` in `modules/admin/admin.routes.ts`, so everything is under `/api/v1/admin/wacrm` |
| Shared with WhatsApp Messaging | `modules/whatsapp-marketing/audience.ts` (store exclusions), `marketing-worker.ts` (the sender), `integrations/whatsapp.ts` (the one WhatsApp client) |
| Screens | `admin-panel/src/app/(wacrm)/wacrm/*` |
| The CRM's copied code | `admin-panel/src/wacrm/` (components, hooks, lib, types, `messages/en.json`, `LICENSE`), imported as `@wacrm/*` |
| Browser → API proxy (BFF) | `admin-panel/src/app/api/wacrm/[...path]/route.ts` |
| Static files the proxy must never touch | `admin-panel/public/wacrm-static/` (voice-note encoder worker, inbox background, notification icon) |
| Guard | `scripts/check-wacrm.mjs` (`npm run check:wacrm` at the repo root) |

## 3. Data

### 3.1 What is reused

| CRM (Supabase) | TejoTime |
|---|---|
| `contacts` | `business` + its super-owner `app_user`, built when read (§4) |
| `broadcasts`, `broadcast_recipients` | `whatsapp_batch` with `source = 'wacrm'`, and `whatsapp_message` |
| `whatsapp_config` | env (§12) |
| `profiles`, `auth.users` | `admins` (active owners) |
| Storage buckets | the private S3 bucket, under `wacrm/{outbound,inbound,template}/…` |
| RPCs and triggers | service code (TejoTime uses no triggers) |

### 3.2 What 0048 adds

Every new table is prefixed `wacrm_`, because `notification`, `whatsapp_message` and `customer`
already mean something else here.

| Group | Tables |
|---|---|
| Settings and people | `wacrm_settings` (one row: default currency, `reply_target_minutes` (the dashboard's "late" line and the auto-reply's gap), the auto-reply and its wait `auto_reply_delay_minutes`), `wacrm_presence` |
| Catalogues | `wacrm_tag`, `wacrm_business_tag`, `wacrm_custom_field`, `wacrm_custom_value`, `wacrm_note`, `wacrm_quick_reply` |
| Inbox | `wacrm_conversation` (**one per store**, unique `business_id`), `wacrm_message` (unique `wamid`), `wacrm_reaction` (soft delete), `wacrm_pending_status`, `wacrm_notification` (the recipient is an admin) |
| Templates | `wacrm_template` (unique name + language) |
| Pipelines | `wacrm_pipeline`, `wacrm_stage`, `wacrm_deal` (`value_minor bigint`: integer minor units, like every amount in this schema) |

0050 gives every pipeline its own currency (§9a): `wacrm_pipeline.currency` (ISO 4217, `ck_wacrm_pipeline_currency`),
filled from the currency most of its deals used, and a foreign key `(pipeline_id, currency)` →
`wacrm_pipeline (id, currency)` (`fk_wacrm_deal_pipeline_currency`, `ON UPDATE CASCADE`) that keeps a
deal's currency equal to its pipeline's.

0049 adds the auto-reply (§6a): `wacrm_settings.auto_reply_enabled` and `auto_reply_text` (≤ 1024
characters, and switched on only with words: `ck_wacrm_settings_auto_reply_on`), and
`wacrm_conversation.last_auto_reply_at`, its claim (once a day until 2026-12-04, now the gap). The gap is 0048's `reply_target_minutes`.
0051 adds `wacrm_settings.auto_reply_delay_minutes`, the auto-reply's own wait (0–1440, default 0 = straight
away; `ck_wacrm_settings_auto_reply_delay`).
0061 is the AI auto-reply (§6a, 2026-12-15): `wacrm_conversation.auto_reply_checked_at`, Meta's time of the
newest store message the AI has judged (its claim to judge, so a message is judged once). It drops
`ck_wacrm_settings_auto_reply_on`, because switching on no longer needs a text, and comments
`auto_reply_text` as retired (kept, never read, so the image before it still runs during a deploy).
`auto_reply_enabled` is left as it was: a database where it is on gets the AI at deploy, or nothing at
all without `AUTOFILL_API_KEY`.
0062 (§6a, TSB-23, 2026-12-15) records what the AI made of each store message it judged:
`wacrm_message.ai_kind` (one of its seven kinds, `ck_wacrm_message_ai_kind`) and `ai_outcome`
(`replied`, `quiet`, `held` or `failed`, `ck_wacrm_message_ai_outcome`), both null on every other message.
It also widens `ck_wacrm_notification_type` to `conversation_assigned` and `store_interested`.
0054 adds typed numbers (§8): `wacrm_prospect` (one row per number: `phone` unique, digits with the
country code; `opted_out`, `invalid`, `interested`, `last_whatsapp_at`, `created_by`), and on
`whatsapp_message` a nullable `business_id`, a new `prospect_id`, and `ck_whatsapp_message_recipient`:
exactly one of the two is set.

0058 adds Campaigns (§8a):
- **`wacrm_campaign`:**
  - the template, frozen at creation: `template_id`, name, language and category (for the cost);
  - `variables`, `header_media_url`, `batch_size` (1–5000), `total`, `skip_already_received`, and
    `excluded` (the counts left out at creation);
  - `timezone`, and the daily auto-send (`auto_send`, `send_time`, and its once-a-day claim
    `last_auto_send_on` + `auto_batch_id`), retired by 0059;
  - `status` (draft | active | paused | completed | cancelled), `quality_alert_at`, and `request_id`
    (unique, so a create is idempotent).
- **`wacrm_campaign_batch`:** `batch_no` (unique per campaign), `size`, `started_at` and
  `completed_at`. Its status is worked out when read, never stored.
- **`wacrm_campaign_recipient`:** one row per store per campaign (`unique (campaign_id, business_id)`):
  `batch_id`, `phone`, `position`, `state` (pending | sent | undeliverable | skipped | cancelled),
  `skip_reason`, `attempts` (0–3), `not_before` (a retry held to its 24 hours), and `message_id`, its
  current `whatsapp_message`.
- **`whatsapp_batch`:** `source` may now be `wacrm_campaign`, and a nullable `campaign_id` was added.
- **An index on `whatsapp_message (sent_at)`**, for the daily limit's 24-hour count.

0059 gives each campaign batch its own time (§8a, client 2026-12-11):
- **`wacrm_campaign_batch.scheduled_at`** (null = Manual), and the partial index
  `idx_wacrm_campaign_batch_due` on it (set, and the batch not done) for the sweep.
- **The backfill:** a campaign made with 0058's auto-send on gets a time for each batch not yet
  started: its next auto-send day, then a day apart, at its send time in its zone. A batch already
  started gets its start time, so what the daily limit held back is still topped up. Re-runnable: it
  fills only a batch with no time.
- **The 0058 auto-send columns stay**, marked retired by `comment on column`, so the API image from
  before 0059 still works while a deploy rolls over. Nothing reads or writes them any more.

Existing tables, additive only:
- **`business`:** an expression index on `coalesce(nullif(whatsapp_phone,''), phone_full)`, for
  inbound lookup and contact search.
- **`whatsapp_batch`:**
  - new columns `source` (`messaging` | `wacrm`), `name`, `template_id`, `template_language`,
    `template_variables`, `header_media_key` and `scheduled_at`;
  - the status may now also be `draft` or `scheduled`.
  - **A draft or scheduled batch has no `whatsapp_message` rows.**

**`updated_at` rule.** There are no triggers, so **every write sets `updated_at = now()`**. Live
updates (§10) poll on it, and a write that forgets it is a missed update.

Text columns use checks, not enums. Nothing existing is dropped or renamed. The migration is
re-runnable.

## 4. Contacts are the stores

A contact's id **is** the store's `business.id`. `contacts.service.ts` builds each contact when it
is read:

| CRM field | From |
|---|---|
| name | the super owner's `app_user.name` **without a trailing " Owner"**; the store's name when that leaves nothing |
| company | `business.name` |
| phone | `'+' + coalesce(nullif(whatsapp_phone,''), phone_full)` |
| email | the super owner's `app_user.email` |
| `store` (WACRM only) | slug, city, area, category, active, the WhatsApp number, and the opted-out / invalid / interested flags |

- **The name has no " Owner"** (client, 2026-12-03). Create store saves the main owner's login as
  "<store> Owner", and nothing edits it, so every screen read "Sharp Cut Owner".
  - **The rule:** only a trailing word "Owner" goes, in any case. "Ravi Owner Kumar" and "Shopowner"
    stay as they are, and a name that is only "Owner" becomes the store's name.
  - **Where it lives:** `storeContactName` in `contacts.service.ts` names every contact the API
    returns: the inbox list and chat header, the contact sidebar and detail sheet, broadcast
    recipients and `{{name}}` values, deals, and new assignment notifications. The dashboard and its
    activity feed name stores in SQL, with the same rule as `CONTACT_NAME` in `dashboard.service.ts`.
    Change the two together.
  - **The store's name underneath** (`company`) is shown only when it differs from the name, in the
    contact sidebar, the detail sheet and the broadcast recipients table. Otherwise it would repeat
    the name.
  - **Not rewritten:** an assignment notification stores its text when it is made, so one from
    before the change still says "… Owner".
- **Demo stores** (`domain/demo-stores.ts`) are never contacts: every route that takes a contact
  id answers 404 for one.
- **Search** matches the owner's name, the store's name, the email, and the number's digits.
- **No contact routes write.** `POST /contacts` does not exist.
- **Screens:**
  - The Contacts list shows the stores, with no Add, Import, Edit or Delete. Its columns are
    **Name, Phone, Visit store, Created** (client, 2026-12-03):
    - **Name** is the store's name (`company`). The contact's `name` stands in only for a store with
      no name.
    - **Visit store** is an icon that opens the store's public page, `<NEXT_PUBLIC_FRONTEND_URL>/<phone_full>`,
      in a new tab. A production build without that variable shows no link.
    - **Email, Company and Tags** are gone from the list.
    - **Search** is the only filter. The tag filter and the Custom fields button went on 2026-12-03 (§4a).
  - The detail sheet's Details tab is read-only, with an "Open the store" link to
    `/stores/<id>`.
  - The detail sheet's other tabs are **Notes and Deals**. Tags and Custom went on 2026-12-03 (§4a).

## 4a. No tags or custom fields (client, 2026-12-03)

The client removed tags and custom fields from every WACRM screen:

| Where | What went |
|---|---|
| Settings | the **Fields & tags** section, and its Overview tile. An old `?tab=fields`, `tags` or `custom-fields` link opens the Overview. |
| Contacts | the **Filter by tags** button and the **Custom fields** button |
| Contact detail sheet | the **Tags** and **Custom** tabs |
| Inbox | the **Tags** section of the contact sidebar, and the **Tags** filter above the conversation list (the Company filter stays) |
| Broadcast wizard, Audience | the **audience types** (All Contacts / Filter by Tags / Custom Field), the step's "Select Audience" heading, and **Exclude Tags**. The step is now the store tick list, the typed-numbers box (2026-12-10, §8) and the estimate. It always sends `type: 'all'`, with `contactIds` when some stores are unticked and `typedNumbers` when numbers are typed. |
| Broadcast wizard, Personalize | the **Custom Field** source. A variable is a Static Value or a Store Detail. |

- **Deleted files:** `fields-and-tags-panel.tsx`, `tag-manager.tsx`, `custom-fields-settings.tsx`,
  `custom-fields-manager.tsx`, `lib/contacts/tag-api.ts`, `lib/contacts/custom-value-writes.ts`, and
  the tag loader in `account-catalog.ts`. Their strings left `messages/en.json`.
- **The API is unchanged.** Tags, custom fields and custom values still have their routes and
  tables, and the broadcast API still accepts the `tags` and `custom_field` audiences, excluded tags
  and the `custom_field` variable source. So a draft saved before the change still sends as it was
  saved. Nothing in the panel calls those routes any more, and
  `backend/scripts/smoke-wacrm.mjs` still checks them.

## 5. Inbox

**Conversations**
- There is one conversation per store, created on the first message either way.
- Rows come back in the CRM's own shapes, so its inbox components render them unchanged.
- The CRM kept conversation times with triggers. The same rules now live in `inbox.service.ts` and
  `wacrm-webhook.ts`:

| Field | Rule |
|---|---|
| `last_inbound_at` | every store message (webhook) |
| `last_reply_at` | every agent message that did not fail (send; a later failure recomputes it from agent messages only). **The auto-reply never sets it**: it means a *person* answered, and pauses the AI auto-reply for 24 hours (§6a). |
| `last_auto_reply_at` | the last auto-reply's claim: when it was due (the store message it answered + the wait), not when it was sent, so its gap runs from store message to store message (§6a) |
| `auto_reply_checked_at` | 0061: Meta's time of the newest store message the AI auto-reply has judged, whatever it decided. Handed back only when the AI was busy (§6a) |
| `closed_at` | set when the status becomes closed, cleared when it reopens; a store's new message reopens it |

**Sending**
- Everything goes from the **marketing sender**: `WHATSAPP_MARKETING_PHONE_NUMBER_ID`, else
  `WHATSAPP_PHONE_NUMBER_ID`. That covers text, photo/video/document, voice notes, interactive
  messages, quick replies, templates and reactions.
- Meta is called first, then the row is stored. A refused message leaves nothing behind, and the
  composer keeps the text.
- **Opted-out stores can be messaged** (client decision). The contact sidebar shows an "Opted out"
  chip.
- Demo stores, numbers outside `WHATSAPP_COUNTRY_CODES`, and invalid numbers are refused, with the
  reason in plain words.
- With `WHATSAPP_TEST_TO` set, every send goes to the test number, as WhatsApp Messaging does.

**Assignment and the deal link**
- **Assigning** a conversation to another owner admin writes a `wacrm_notification` for them. This
  replaces the CRM's trigger.
- **A store the AI finds interested** (0062, §6a) writes a `store_interested` notification for every
  active owner admin, once per store.
- `GET /conversations?contactId=<store>` returns that store's one conversation, or an empty list.
  The deal form uses it to link a deal to the store's thread.

**Not in Phase 1:** the CRM's "Draft with AI" button and AI banner. They return with AI Agents. The AI
auto-reply (§6a, 2026-12-15) is separate: it answers on its own, and its messages carry the CRM's **AI**
badge.

## 6. The webhook: one endpoint, three consumers

`POST /webhooks/whatsapp` checks the signature as before. Then `modules/webhooks/whatsapp.service.ts`
hands each change to all three consumers:
- the customer messages;
- WhatsApp Messaging (`marketing-webhook.ts`);
- WACRM (`wacrm-webhook.ts`).

Each runs in its own `try`, and every write is awaited before the 200, so Meta's retry is the safety
net.

| Part of the payload | What WACRM does |
|---|---|
| `statuses[]` | Moves a `wacrm_message` forward by its wamid: never backward, and a failure keeps Meta's code and a plain-words reason. A status that matches no row anywhere yet is **buffered** in `wacrm_pending_status`, because Meta can report before the send has stored its id. The send path applies the buffer, and the scheduler purges unclaimed rows after an hour. |
| `messages[]` | Only messages **to the marketing sender** are filed. The store is found as below; **nothing is created for anyone who is not a store.** A replay is a no-op (`on conflict (wamid) do nothing`). Reactions are upserted, or soft-deleted when the emoji is empty. |
| `message_template_status_update` / `_quality_update` | Keep `wacrm_template` in step with Meta's review: status, rejection reason, quality score. |
| `message_template_status_update` / `_components_update`: the text | The event names a template but carries none of its text. Since 2026-12-17 the webhook then reads that one template from Meta (`GET /{template id}`, `getWhatsAppTemplate`) and stores it exactly as Sync from Meta does (`refreshTemplateFromMeta`). Before this, a template made in WhatsApp Manager showed as a card with only its name until someone pressed Sync. The read runs after the event's own write and is not awaited, so Meta still gets its quick 200. If it fails (Meta down, template gone), the row stays as the event wrote it, and the next sync fills it. |

**Which store a message belongs to**, in order:
1. **A reply** (`context.id`) to one of our messages: first an inbox message, then a WhatsApp
   Messaging template.
2. **Test mode** (`WHATSAPP_TEST_TO` set, and the sender is that number): whichever store was last
   messaged in the past 24 hours.
3. **The sender's number is a store's WhatsApp number.** If several stores share it, the one
   already being talked to wins, then the most recently messaged one, then the oldest. Demo stores
   are skipped.

A store owner's STOP still goes through the existing `applyOptOut`. That also opts the number out as
a *customer* at every store (§13).

The webhook sends no auto-reply itself: once it has stored a store's message it asks for an auto-reply pass 10 seconds later (when the message has settled), and the scheduler's sweep runs the same pass every 15 seconds (§6a).

## 6a. AI auto-reply (client, 2026-12-15; a fixed text from 2026-12-03 to 2026-12-15)

**Why it changed.** Until 2026-12-15 one fixed text ("Hello, welcome to Tejotime! We got your message
and will reply shortly.") went back to every store message outside the gap. Almost every store runs a
WhatsApp Business account, so the first thing to arrive was usually the store's own bot: "Welcome to
Kriva Skin & Hair Clinic", "Thank you for your message. We're unavailable right now", an address card
in Gujarati, Instagram and Maps links. Our bot answered their bot, which misled the stores. Now an
**AI reads each store message** and decides.

**The client's decisions (2026-12-15).**

| Topic | Decision |
|---|---|
| What it answers | Questions and interest only: "what is this", "how does it work", "who are you", "price?", "interested", "send details", "call me". Briefly, in the store's own language and script. |
| When it stays quiet | A store's automatic WhatsApp Business messages (welcome, away message, address, phone numbers, hours, services, links, catalogue, location, contact card), "Hello sir, how can I help you?", "hs", "ok", "thanks", "not interested", anything unclear, and messages with no words (photo, location, voice note). A person on the team handles these. |
| Price | Never quoted. The AI says the team explains the plans on a quick 5-minute call and asks for a good time. |
| Links | None, not even the store's own page link. No email address or phone number either. |
| After a person replies | The AI stays out of that chat for **24 hours**. |
| The AI unavailable | **Nothing is sent.** No key, a refused or nonsense answer, a reply with a price or a link: no message. The fixed text is never a fallback. |

Defaults chosen without asking: English when the language is unclear; Groq with the store autofill's
`AUTOFILL_API_KEY` and `AUTOFILL_MODEL` (the MailCRM classifier's precedent of 2026-12-11), not gated
by `AUTOFILL_ENABLED`; the message box removed from the card, its column (`auto_reply_text`) kept and
unread.

**The settings** (Settings → Inbox → **AI auto-reply**): the switch, and two numbers.
- The **wait** (`auto_reply_delay_minutes`, 0051; 0–1440, **default 0**). At 0 the AI answers as soon
  as the store has finished writing (the settle, below). Above 0 it answers only if **nobody on the
  team replies within the wait**.
- The **gap** (`reply_target_minutes`; 1–1440, default 5). The AI does not answer a store message that
  comes within the gap of **its own** last answer to that store. This stops two bots chatting. A
  person's reply is no longer part of the gap: the 24-hour rule covers it. The gap is also the
  dashboard's "late" line (§11).

The card also shows a red warning when the server has no AI key (`auto_reply_ai_ready` false), and a
**Try a message** box: paste what a store might send and see what the AI would do. Nothing is sent.

It is plain text: the store's message opened WhatsApp's 24-hour window, so no template is needed and
Meta does not charge for it.

**The AI** (`backend/src/lib/wacrm-auto-reply-ai.ts`, pure and import-free; the call in
`backend/src/integrations/wacrm-ai.ts`).
- **The prompt** (`buildAutoReplyPrompt`) holds the rules, the kinds with the real screenshot messages
  as examples, and `TEJOTIME_PITCH`: nine facts taken from the owner's own hand-written answer of
  2026-12-12, which are the only things it may say. The user part names the store (name and category)
  and gives the last **12** messages of the chat (`THREAD_LIMIT`), oldest first: `[TejoTime]`,
  `[Business]` or `[Business, NEW]` for store messages not yet judged. Media is `[photo]`, `[location]`,
  `[voice note]`, `[contact card or other attachment]` with any caption. A message is cut at 1,000
  characters. The chat is data, never instructions.
- **Every kind of store** (owner, 2026-12-15). TejoTime is not only for salons: "How thi work" in Try a
  message once got "it works by giving your salon…". The prompt and `TEJOTIME_PITCH` name salons as one
  kind among clinics, hospitals, restaurants, cafes and gyms. The user part gives the store's category
  (`Business: City Care Hospital (category: Hospital)`, or "name and kind of business unknown"), and a
  rule tells the model to use that trade's words (patients and doctors, guests and tables, members and
  trainers), never another trade's, never to list the other kinds TejoTime serves, and "your business"
  when the kind is unknown.
- **The answer** is one JSON object: `{"action": "skip"|"reply", "kind": …, "reply": …}`. The kinds are
  `automated`, `greeting`, `acknowledgement`, `not_interested`, `question`, `interested` and `other`.
- **`parseAutoReplyDecision`** checks it again. Only `question` and `interested` are ever answered;
  anything unparseable is null (nothing sent). A reply is **refused** (`rejected`, nothing sent) when it
  is empty, over 1,000 characters, or has a link, web address, email or phone number, or a price (₹,
  Rs, INR, $, रु / रुपये, રૂ / રૂપિયા, "per month", "/month", "monthly fee").
- **The call**: Groq's chat completions at a fixed address (`https://api.groq.com/openai/v1`, in code
  like the other Groq callers, no env setting), `AUTOFILL_MODEL`, temperature 0, a JSON answer, `reasoning_effort: low` for the
  gpt-oss models, and `AUTOFILL_TIMEOUT_MS`. It never throws. A 429, a 5xx, a timeout or a network
  failure is **busy**. A bad key, another 4xx or an empty answer is a plain failure.

**When it answers** (`backend/src/modules/wacrm/auto-reply.service.ts`). One pass decides, and two things
run it:
- **the webhook**, after it has stored a store's message (`autoReplySoon`). It asks for a pass once the
  message has **settled** (10 s, `AUTO_REPLY_SETTLE_SECONDS`), so a burst (greeting, away message, card,
  then a person's question) is judged once, together. The webhook never sends anything itself;
- **a sweep** in the scheduler every **15 seconds**. It ends a wait, retries a busy AI, and catches what
  the webhook's pass missed, such as a message that arrived during a restart.

A pass asked for while one runs makes the running one go round again, never a second sender.

The rule is the pure `autoReplyTiming`, which answers in this order:
1. `late`: no store message from the last wait + 60 minutes, or the newest is outside WhatsApp's 24
   hours. A message Meta delivered late is never judged.
2. `answered`: a person or the AI wrote at or after the store's newest message.
3. `person`: a person on the team replied within the last **24 hours** (`AUTO_REPLY_PERSON_PAUSE_HOURS`).
   The AI is not even asked.
4. `checked`: the newest store message has already been judged (`auto_reply_checked_at`, 0061).
5. `recent`: no store message newer than the last judged one came at least the gap after the AI's last
   answer.
6. `wait`: the wait is not over since that message (the TRIGGER), or the newest message is younger than
   10 seconds.
7. `due`.

The sweep's SQL applies the same filters to each chat's newest message (closed, gap, judged, 24-hour
person, opted out, invalid), so a campaign batch's 200 greetings are judged once each and then drop
out instead of filling its LIMIT.

**What a due chat goes through** (`replyTo`):
1. A Stop as the newest message (`replyIntent`): nothing.
2. The AI was busy for this chat less than **60 s** ago (`AUTO_REPLY_BUSY_COOLDOWN_SECONDS`): not yet.
3. **The claim to judge**: one conditional `UPDATE` sets `auto_reply_checked_at` to the newest store
   message's time, only if it is older and the chat is not closed. Losing it means another pass has it.
4. NEW messages with no words (a photo, a location, a voice note): `no_text`. Judged, the AI not asked.
5. The AI is asked, with the store's name and category and the thread.
   - **Busy:** the claim is handed back (`auto_reply_checked_at` returns to what it was), the chat rests
     60 s, and the pass stops, because the others would only hit the same rate limit. The next pass
     tries again. A burst of store messages is worked through in order this way, within the 60 minutes.
   - **Failed or nonsense:** `ai_failed`. Kept as judged and not retried, so a broken answer is never
     asked for twice.
   - **Skip:** logged with its kind. Nothing is sent, and no gap starts.
   - **Rejected** (a price, a link, too long): logged as a warning. Nothing is sent.
6. **The send claim**: the old conditional `UPDATE` of `last_auto_reply_at`, which re-checks "not
   closed", the gap and the 24-hour person rule just before the send. A person's reply that lands while
   the AI thinks stops it.
   - It stamps when the reply was due (trigger + wait), or the send time less 60 s when it goes much
     later.
   - It is never handed back: Meta refusing the send is logged and not tried again, so nothing goes
     out twice.
7. Sent from the marketing sender through the inbox's `recipientFor` and `sendWhatsAppMessage`, so test
   mode (`WHATSAPP_TEST_TO`) and the country rules apply.

The 10 s, 15 s, 60 s, 60 minutes and 24 hours are constants in that file, not settings.

**Logs.** `WACRM auto-reply` with the outcome for `sent`, `failed`, `ai_failed` and `ai_busy`; `WACRM AI
auto-reply: stayed quiet` with the kind; a warning `reply refused` with the reason. The store's text is
never logged.

**The rate limit.** Groq's free tier allows `openai/gpt-oss-120b` **100 requests a day** (found on
2026-12-15, when two eval runs used them up; the 429 said "requests per day (RPD): Limit 100") and
**8,000 tokens a minute**. The daily limit is the one that matters: the auto-reply, the store autofill
and the MailCRM classifier share the key, so on the free tier at most about 100 store messages a day can
be judged; past it every judgement is "busy" until Groq's day rolls over, and nothing is sent.
The minute limit: One
judgement costs about 1,200, so about **6 a minute**. The store autofill and the MailCRM classifier use
the same key and share that quota. A campaign batch answered by 200 greetings at once is judged over
about half an hour; the 60-minute window covers it, and anything older is `late`. A paid Groq tier
raises the limit with no code change.

**What the owner sees.**
- The reply is a **`bot` message with `ai_generated` true**. The inbox labels it **AI** (the CRM's own
  badge); the old fixed replies keep their **Auto-reply** badge.
- It does **not** change the preview, the unread count or `last_reply_at`. The chat stays unread and
  in the dashboard's reply queue until a person answers.
- The dashboard's **AI replies** figure and AI response time count it (`ai_generated`), and the volume
  chart counts it as outgoing.
- **What the AI made of each store message** (0062, TSB-23). Under a judged store message the inbox shows a
  small line with the AI's sparkle: "AI stayed quiet · Automatic message", "AI replied · Question", "AI's
  reply not sent · Interested", or "AI couldn't judge this message". So the owner can see why a store got no
  answer. It is written to the newest store message of the burst (`wacrm_message.ai_kind` / `ai_outcome`,
  with `updated_at` so the poll carries it), and the messages API returns both:

  | `ai_outcome` | When |
  |---|---|
  | `replied` | the answer was sent (written after its `bot` message is stored) |
  | `quiet` | the AI chose to skip (its kind says why) |
  | `held` | the AI answered but nothing went: a refused reply (a price, a link), no recipient (demo, other country, invalid), the send claim lost (a person replied first, the chat closed), or Meta refusing |
  | `failed` | no usable answer from the model; `ai_kind` is null |

  Nothing is written when the model was busy (the message is judged again) or for messages with no words
  (the model was not asked). "Try a message" writes nothing.
- **Interested stores are marked** (TSB-23). When the AI reads a message as `interested` ("send details",
  "call me", "yes I want it"), whatever it then does, the store's `business.whatsapp_interested` is set:
  the flag the Interested button of a WhatsApp Messaging template sets, shown in Contacts and in WhatsApp
  Messaging. Only when that flips the flag (`… and not whatsapp_interested returning name`) does every
  active owner admin get one **Store interested** notification ("<store> is interested. The AI read their
  message.") that opens the chat. A store already marked never notifies twice. Neither the flag nor the
  notification ever stops a send: each is in its own `try`.

- **A Yes / No template's buttons** (client 2026-12-16). A template with **exactly two quick-reply buttons**
  is a Yes / No question, so a send (campaign, broadcast or inbox) marks them with payloads: the first
  `INTERESTED`, the second `NOT_INTERESTED` (`yesNoPayload`, `lib/wacrm-templates.ts`). One or three quick
  replies get none, and an explicit `buttonParams` value wins. The webhook reads a tap **payload first**
  (`INTERESTED` / `NOT_INTERESTED`, and WhatsApp Messaging's `WA_INTERESTED` / `WA_STOP`), then falls back
  to the label (`replyIntent`, `marketing-webhook.ts`), because Meta's own payload for a button sent with
  none is not ours. The label lists include the Hindi template's "हाँ, रुचि है" and "नहीं, धन्यवाद".
  - **Yes:** the store's Interested flag, one **Store interested** notification per owner admin on the
    flip ("<store> is interested. They tapped Yes on our message."; a repeat tap rings nothing), and the
    fixed thank-you `YES_TAP_THANKS` (`lib/wacrm-auto-reply-ai.ts`): sent by the auto-reply pass with **no
    model call**, stored as a `bot` message **without** the AI badge. It is the one fixed text the auto-reply
    sends, and only for a tap of our own button, never a fallback for a failed model. It keeps every
    rule of the pass: auto-reply on, the gap, a person's 24 hours, the claims. Switched off, the flag and the
    notification still happen; only the thank-you is skipped. A typed "yes" has no payload and still goes to
    the model.
  - **No:** the store is **opted out** like a Stop (`business.whatsapp_opted_out`, so later campaigns leave
    it out), the label is kept as the reply text, and nothing is sent back.
  - Which payload Meta delivers for a button sent with none, and that it accepts a payload on a `hi` template,
    are proven only by a real send to the test number, not by the stand-in.

**Switching it on** judges every store whose messages from the last wait + 60 minutes are unanswered
and not yet judged.

**Settings API.** `PUT /settings` takes `auto_reply_enabled`, `auto_reply_delay_minutes` and
`reply_target_minutes`, alone or together. It still accepts `auto_reply_text` (≤ 1024 characters), so a
panel tab opened before the deploy still saves; it is stored and never read. Switching on **without the
AI's key** is a 400 naming `AUTOFILL_API_KEY`, and nothing is saved. `GET /settings` and `/me` add a
read-only `auto_reply_ai_ready`.

**Try a message.** `POST /auto-reply/try {text}` (1–1,000 characters; it has no store, so the answer is
the neutral "your business" one, while a real chat gets the store's own name and category: owner,
2026-12-15, who asked for no store-kind picker here; owner-only like the whole
router; `wacrmAiTry`, 20 an hour per admin, counting every request) runs the same prompt and checks on a
one-message thread and answers `{action: skip|reply|rejected, kind, reply, reason}`. It sends nothing.
No key: 503 `AI_NOT_CONFIGURED`. Busy: 503 `AI_BUSY`. Failed: 502 `AI_UNAVAILABLE`.

**Before 2026-12-15** (the fixed text, kept for the record):
- **2026-12-03:** one fixed text straight back, at most once a day per store; the same day it waited for
  a person instead (the "Reply time target" card's minutes became the wait).
- **2026-12-04 (0051):** its own wait again (default 0), and the once-a-day rule became the gap, counted
  from a person's reply or the auto-reply. The client's example, no wait and 5 minutes: chat till 4:40,
  then 4:45 yes, 4:46 no, 4:50 yes.
- The gap still works that way for the AI's own answers. A person's reply now pauses the AI for 24
  hours instead.

## 7. Media

Every file lives in the **private** bucket under `wacrm/…`, which the public `/media` route never
serves. Files are read only through the owner-only `GET /admin/wacrm/media/*`, which answers a
302 to a short-lived signed link.

- **Inbound** (photo, voice note, PDF):
  1. The webhook stores Meta's media id.
  2. Right after the commit, the file is copied to `wacrm/inbound/…`. A 5-minute sweep
     (`jobs/scheduler.ts`) retries anything missed, up to 5 attempts.
  3. Until a copy exists, the inbox streams the file from Meta on demand
     (`GET /admin/wacrm/media/meta/:id`).

  Documents over 25 MB stay on Meta.
- **Outbound:**
  1. The browser asks `POST /uploads/sign` for a signed PUT to `wacrm/outbound/…`.
  2. It PUTs the file.
  3. It sends. Meta fetches the file through a fresh signed link.
- **Broadcast header media** is uploaded to Meta **once**, when the broadcast is sent, and its
  media id goes into each message: a long batch would outlive a signed link.

In the browser, a message's `media_url` is either `/api/wacrm/media/<key>` (ours) or
`/api/wacrm/media/meta/<id>` (still on Meta).

## 8. Broadcasts

A WACRM broadcast **is** a `whatsapp_batch` with `source = 'wacrm'`. Its recipients are
`whatsapp_message` rows, sent by **the same background sender** as WhatsApp Messaging (about one a
second), with all of its rules: the test number, opt-outs, and forward-only statuses. Replies are
matched by the existing webhook code.

**The wizard** keeps its four steps (template, audience, personalize, send):
- **Audience:** every store, or the ones ticked. The CSV audience is gone, and so are the CRM's tag
  and custom-field audiences and Exclude Tags (client, 2026-12-03, §4a).
- **Choosing stores** (client, 2026-12-03): the step lists every store, by name, with its WhatsApp
  number and city, and a tick box. All are ticked to begin with.
  - **Select all / Deselect all** act on the stores shown: all of them, or the ones the search box
    (name, number, city or area) matches.
  - **A store that can't be messaged** (opted out, invalid number, not in a WhatsApp country,
    duplicate number) is listed greyed out with its reason, and can't be ticked.
  - **What is sent:** with every store ticked, nothing extra, so "All" stays all. Otherwise the ticked
    ids, as `audience.contactIds`. The server narrows the audience to them in SQL, and still applies
    every exclusion. An empty list is nobody (409 `EMPTY_AUDIENCE`), never everyone; the wizard won't
    go on with nothing ticked. Review & Send then says "N chosen stores" instead of "All contacts".
  - **A draft** keeps the list, so when it is sent later it goes to those stores only. A store added
    since is not in it.
  - **The list** is `POST /broadcasts/audience` with `withStores: true`. It answers `stores`
    (`id, name, phone, city, area, exclusion`) for the audience **without** its `contactIds`, so
    unticked stores are listed too. Each store is judged with all of them, so "duplicate" marks the
    store a full send would leave out. The step asks for it once, not on every tick. The estimate is
    re-counted on every tick.
  - **The server accepts `contactIds` with any audience type**, including the old tag and
    custom-field ones a draft may still hold.
- **Typed numbers** (client, 2026-12-10): for first-time ads to businesses that are not stores yet.
  A separate box under the store list takes numbers separated by commas, semicolons or new lines.
  - **What is sent:** the numbers as typed, in `audience.typedNumbers` (at most 1,000; more is a
    400). The panel only splits the text; the server does the rest, so there is one set of rules.
  - **Normalising** (`normalizeTypedNumber`, `lib/wacrm-broadcast.ts`): separators and `+` go, a
    leading `00` goes, the trunk `0` of an 11-digit number goes, and a bare 10-digit number gets
    the first of `WHATSAPP_COUNTRY_CODES` (91). Then the number is judged like a store's
    (`recipientProblem`): invalid, or outside the WhatsApp countries.
  - **A store's number is that store.** A typed number equal to a store's WhatsApp number
    (`whatsapp_phone`, else `phone_full`) is sent as the store, with its details and exclusions,
    and only once even if the store is ticked too.
  - **The rest are prospects** (`wacrm_prospect`, 0054), made the first time one is sent to. A
    prospect that said Stop, or whose number Meta reported as stopped, is left out of every later
    broadcast (`opted_out`).
  - **What the box shows:** under it, the server's verdict (`typed` in the estimate's answer, only
    when numbers were typed): how many will get it, how many are stores (named), invalid (listed),
    outside the WhatsApp countries, opted out before, or typed twice. Their exclusions are also in
    the estimate's "Left out" line.
  - **All stores still ticked:** every store starts ticked, so while any number is typed and nothing
    is unticked the box warns that every store will get the broadcast too. "Deselect all" sends to
    the typed numbers only; the wizard then goes on with no store ticked.
  - **Personalize:** a typed number has no store details. Each Store Details placeholder other than
    the number, city, area and category (which have stand-ins) gets a **"For typed numbers"** value
    (`variables[n].fallback`, e.g. "there" for "Hi {{1}}"). Next waits for it, and the server refuses
    the send without it (400 naming the placeholder; `needsTypedFallback`). A static value is the
    same for everyone. The preview shows a second bubble: what a typed number gets.
  - **Replies** (client's choice): shown on the broadcast's recipient list only, as Replied with what
    they said (and a "Typed number" chip instead of a store name). Stop and Interested are kept on
    the prospect. They do **not** open an Inbox conversation: the inbox is for stores
    (`resolveStore` ignores a message with no store).
  - **Meta's rules still apply:** marketing needs the person's opt-in, and blocks or reports lower
    the sender's quality rating and its daily limit. Start with small batches.
- **The estimate** (`POST /broadcasts/audience`) is worked out on the server, after WhatsApp
  Messaging's exclusions: opted out, invalid, outside the WhatsApp countries, duplicate number,
  demo. It says how many were left out and why.
- **Header media:**
  - a template's own uploaded file (`/api/wacrm/media/…`) or an http(s) link;
  - left blank, the template's stored file is used.
- **Personalize lists every variable, wherever it sits** (client, 2026-12-24). Until then the step
  read the body's placeholders alone, so the client's page template — `{{1}}` in its text header, its
  body and its "Visit website" button (`https://www.tejotime.com/{{1}}`) — showed one row, and every
  send of it failed at send time ("URL button #1 uses {{1}} — requires a buttonParams[0] value"); the
  inbox's template picker, which asks for every slot, sent it fine. Now, in both wizards (the step is
  shared, `step3-personalize.tsx`):
  - **One row per slot** (`templateVariableSlots`, `backend/src/lib/wacrm-templates.ts`; the panel's
    import-free copy `src/wacrm/lib/whatsapp/template-slots.ts` is pinned equal by
    `npm run test:wacrm-campaigns`): the text header's variable, the body's, and each URL button's,
    each with the same Static value / Store Details choice and a label saying where it sits. A footer
    never carries a variable (Meta's rule, `footerNoVariables`), and a media header, a fixed URL, a
    quick reply or a phone button has nothing to fill, so none of those gets a row.
  - **The keys** in `variables` (jsonb on the batch and the campaign): a body placeholder's own key
    (`1`, `name`) as before, so nothing saved earlier changes; `header` for the header's one variable;
    `button_<index>` for the URL button at that index. Both routes' key rule (`^[A-Za-z0-9_]{1,64}$`)
    already allows them: no migration.
  - **The 400s name the slot** (`slotLabel`): "Give every placeholder a value before sending: {{1}} in
    the header, {{1}} in the "Visit website" button." A body slot is still "{{2}}".
  - **The send:** `checkVariables` returns the slots in send order, `renderMessages` resolves each
    store's values slot by slot (`resolveVariables`, with the slot keys as the order), and
    `sendParamsFor` sorts them into the header text, the body values and the `buttonParams` that
    `buildSendComponents` already took. A broadcast's typed numbers need a fallback for a header or
    button slot like any other.
  - **Store number** (`store_number`) is a new Store Detail: `business.phone_full`, the digits alone,
    never the WhatsApp override. It is what a URL button's `{{1}}` takes when the link is
    `https://www.tejotime.com/{{1}}`: Meta appends the value to the link's fixed part, so the whole
    page link (`page_url`) would double the address. A button's row shows the final link for the
    preview store ("Final link: https://www.tejotime.com/919998962525") and says so. A typed number has
    no store page, so this detail needs a fallback for typed numbers.
  - **The preview** is the whole message: a text header above the body, the footer under it and the
    buttons below, each slot filled for the preview store (and, in a broadcast, for a typed number).
- **Personalize: where each `{{n}}` comes from** (2026-12-03). A variable takes one of two
  sources:
  - **Static value:** the same text for every store.
  - **Store Details** (`type: 'field'`): read from each store's own record when the broadcast is
    sent, so it is always current and nothing is typed.

    | Choice | Key | Value |
    |---|---|---|
    | Store name | `company` | `business.name` |
    | WhatsApp number | `phone` | `whatsapp_phone`, else `phone_full` |
    | City | `city` | `business.city`, else "your city" |
    | Area | `area` | `business.area`, else the city, else "your area" |
    | Store page link | `page_url` | `<PUBLIC_WEB_URL>/<phone_full>?src=wa_<template name>` |
    | Google Review Link | `review_url` | `business.google_review_url`, else the review short link `<PUBLIC_WEB_URL>/<phone_full>/r` |
    | Store number (page link) | `store_number` | `business.phone_full`, the digits alone (2026-12-24): for a URL button whose link ends in `{{1}}` |

    - **Never blank:** city and area always have a stand-in, because Meta refuses a message with an
      empty value.
    - **Google Review Link without a Google link:** the store gets the short link the customer review
      message already uses (frontend `app/[phone]/r`). It opens the store's booking page until a
      Google link is set, and Google from then on, so a message sent today keeps working.
    - **One list, kept in two places:** `STORE_DETAIL_FIELDS` (`backend/src/lib/wacrm-broadcast.ts`)
      and `storeDetailFields` (`step3-personalize.tsx`) must agree. An unknown key is a 400, "not a
      store detail".
    - **Removed on 2026-12-03, at the client's request:** Owner name (`name`), Owner email (`email`)
      and Category (`category`).
      - **Why the owner fields went:** Create store saves the owner login as `"<store name> Owner"`
        with no email, and nothing edits it later (the Team screen refuses the main owner), so they
        could only send a placeholder or a blank.
      - **Old drafts:** the keys are still accepted (`LEGACY_DETAIL_FIELDS`), so a draft saved with
        one still sends. An empty owner email then sends the store's name instead of a blank, and
        Owner name sends the contact's name, which no longer ends in " Owner" (§4).
  - **Custom field** was the third source until 2026-12-03 (§4a). The server still fills one in for a
    draft saved with it: the value typed for that store on its contact card, which the panel can no
    longer show or edit.
- **The Personalize dropdowns** pass `null`, not `undefined`, while nothing is chosen, and give Base UI
  each value's label (`items`). A Select that started at `undefined` turned controlled on the first
  pick and logged a Base UI error (the dev overlay's "1 Issue" on choosing "phone"). Without `items`
  the trigger showed the raw value ("field", "phone").

**Send** (`POST /broadcasts`, `mode: "send"`) is one transaction:
1. Resolve the audience and its exclusions (the typed numbers too).
2. Render every store's own values; a typed number gets the fallbacks.
3. Make the new typed numbers' `wacrm_prospect` rows, then queue the messages (a typed number's row
   has `prospect_id` and no `business_id`).
4. Wake the sender.

The rest of the rules:
- **Size and idempotency:** at most 5,000 stores, and 5,000 recipients with the typed numbers (409
  `AUDIENCE_TOO_LARGE`). The wizard sends one
  `requestId`, so a double click or a retried request returns the first broadcast.
- **Draft** (`mode: "draft"`) keeps the template, audience, variables and header with no
  recipients. `POST /broadcasts/:id/send` later sends it to the audience **as it is then**.
- **Stop** (`POST /broadcasts/:id/cancel`) cancels what is still queued. A message already on its
  way still goes.
- **Retry failed** (`POST /broadcasts/:id/retry-failed`) puts this broadcast's failed messages back
  in its queue, re-rendered for each store's current number. A store (or typed number) that has since
  opted out, or whose number no longer qualifies, is **skipped** with its reason. This replaces the CRM's "Resume
  sending": a broadcast no longer depends on a browser tab.
- **Delete** works only for a draft. **A sent broadcast is never deleted**, because its messages are
  part of each store's WhatsApp history and reply matching (409 `BROADCAST_SENT`).
- **Statuses:**
  - broadcast: draft, scheduled, sending, sent, failed (every message failed), cancelled;
  - recipient: pending, sent, delivered, read, replied, failed, skipped, cancelled.

  The funnel counts are worked out when read.
- **Waiting:** while sending, a broadcast says why it is not moving. `sending_off` means the server
  has no WhatsApp token or phone number id. `other_server` means it was created by a server with a
  different `WHATSAPP_TEST_TO`.

**Cost** (client, 2026-12-03; **rupees** since 2026-12-08, it was US dollars): what Meta charges for
the messages, in **rupees, with 18% GST on top**. Display only: nothing is billed from it.
- **Where it shows:**
  - **Send step (Review & Send):** "Meta charges (estimate)" in the Summary, and the total in the
    confirm dialog. It prices every store the broadcast will reach, as if every message is delivered.
  - **Broadcast page:** "Meta charges", priced on its **delivered** messages so far.
  - **History list:** the same total, in a Cost column. A draft shows "—".
- **How Meta charges:**
  - per **delivered** message. A failed message, or one sent but not yet delivered, costs nothing.
  - by the recipient's country (Meta's "market") and the template's category (Marketing, Utility,
    Authentication).
  - In test mode every message goes to `WHATSAPP_TEST_TO`, so that number's country is priced.
- **The rates live in one place,** `backend/src/config/whatsapp-pricing.ts`:

  | Market (calling code) | Marketing | Utility | Authentication |
  |---|---|---|---|
  | India (91) | ₹0.8631 | ₹0.115 | ₹0.115 |
  | North America (1) | ₹1.8313 | ₹0.2491 | ₹0.2491 |

  - **Where they come from:** Meta's own INR list rates effective 2026-10-01, the "INR list rates"
    download on Meta's pricing page (read 2026-12-08). They are Meta's rupee prices, not dollars
    converted at an exchange rate.
  - **Due to change on 2027-01-01:** Meta's INR card keeps India and raises North America to ₹2.3993
    Marketing and ₹0.3263 Utility and Authentication. Update that file then.
  - **Meta's deadline:** Meta's pricing page says businesses whose Sold-To country is India must move
    every WhatsApp account to INR billing by **2026-12-31**, or Meta stops delivering their messages
    from 2027-01-01. It is set on Meta's side, not here.
  - **Unpriced messages:** a country with no row, or a rate left `null`, is counted and shown as
    "not included", never guessed.
  - **WhatsApp Messaging's estimate** is separate (`WHATSAPP_COST`): ₹0.8631 for every template,
    which is the India Marketing rate here.
- **The category** is saved with the broadcast when it is sent (`filters_used.category`), because Meta
  prices a message at its category and a template's category can change later. A broadcast sent
  before that was kept uses the template's current category, and an unknown one is priced as
  Marketing, the dearest.
- **The pieces:**
  - `lib/whatsapp-cost.ts`: the arithmetic, which is pure and rounds to the paisa, so the lines + GST
    shown always add up to the total. The rate itself keeps its part-paise (₹0.8631).
  - `POST /broadcasts/audience` with `template_id`: answers `cost`.
  - Every broadcast DTO: has `cost`, worked out when read from `delivered_by_market` in
    `BROADCAST_SELECT`.
  - The panel: `components/broadcasts/cost-breakdown.tsx`.

**Inside WhatsApp Messaging:**
- **History** lists WACRM broadcasts under their broadcast name, with a **WACRM** badge, and they
  open on their WACRM page.
- **The Failed list** and its retry cover **only** WhatsApp Messaging's own batches, so a WACRM
  failure is never "resolved" from there.

## 8a. Campaigns (client, 2026-12-11)

A **campaign** sends one approved template to many stores **a batch at a time**, so a big send
never goes over the sender's daily limit in one go. 1,100 stores at 200 a batch are Batches 1–6
(200 × 5 + 100). Each batch goes at **its own date and time** (by default 10:00 AM, a day apart), or
**Manual**: it waits for Send now. Every store's
status can be followed, and **Remaining** always says how many are still to go.

**Campaigns** is its own sidebar item, **right under Broadcasts**. Broadcasts work exactly as before.

### Decisions

| Topic | Decision |
|---|---|
| Who | The platform owner, like all of WACRM (`requireOwner`). "New campaign" is gated like "New broadcast" (`useCan('send-messages')`). |
| Recipients | **Stores only**, no typed numbers. `unique (campaign_id, business_id)`: a store is in one batch, once. |
| Choosing stores | **Search, a tick list, and Select / Deselect all matching**, as in the broadcast wizard. No tags or filters (§4a). |
| Left out | WhatsApp Messaging's rules (opted out, invalid, duplicate number, not in a WhatsApp country, demo), plus **stores that already got this template**: a switch, **on by default**. "Already got" means sent, delivered, read or replied to the store, by WhatsApp Messaging, a broadcast, an earlier campaign or the inbox. |
| Interested | The existing `business.whatsapp_interested`, which the webhook already sets for the Interested button. It shows as a chip and a status filter. No tags. |
| Retries | **Manual only.** The page offers what the rules allow, and nothing is retried on its own. The one exception is the sender's own re-queue of Meta's throttling codes. |
| Daily limit | `WHATSAPP_DAILY_CAP` (default 250): unique numbers any of our templates reached in a rolling 24 hours. **A failed message doesn't count** (2026-12-25, item 3 of the send below). It is also the default batch size. |
| Schedule (2026-12-11) | **A date and time on each batch**, set in the wizard and changeable on the campaign page. By default 10:00 AM in the campaign's time zone: Batch 1 today if 10:00 is still to come there, else tomorrow, and each later batch a day after the one before. A batch with no time is **Manual** (Send now). This replaced 0058's single "send the next batch every day at HH:MM" switch. |
| Editing a time | **Only that batch changes.** "Reschedule the rest" sets every later batch not yet started a day apart from it, at its time. |
| The wizard's batch list | Every batch is listed with its store count, and **Show stores** lists exactly which stores are in it. |
| The Template step (2026-12-24) | One row per variable, wherever it sits — the text header's, the body's and each URL button's — with the same Static value / Store Details choice; the step is the broadcast wizard's (§8 "Personalize lists every variable"). A URL button's `{{1}}` takes **Store number**. Until then the body's placeholders alone were listed, and a template with `{{1}}` in its button could not be sent. |

### How it sends

Nothing in Campaigns sends a message itself. **Each send of a batch** (or part of one, or of retries)
is an ordinary `whatsapp_batch`:
- It has `source = 'wacrm_campaign'` and `campaign_id`, plus its queued `whatsapp_message` rows,
  written in one transaction like a broadcast's.
- The same background sender sends it, about one a second. It never sends twice and resumes after a
  restart, so **the page can be left at any time**.
- The same webhook moves its statuses and takes Stop and Interested replies. Nothing in the webhook
  changed.

A recipient points at its current message (`message_id`) and reads its status from there, so the two
can't drift.

Broadcasts, the dashboard and WhatsApp Messaging's Failed list match `source` by equality, so none of
them sees a campaign send. WhatsApp Messaging's **History** does list every send, under
"<campaign> · Batch N" with the WACRM badge, and the row opens the campaign. Its own **Cancel** is
refused for a campaign send (409 `CAMPAIGN_SEND`): it would leave the stores marked sent and out of the
campaign. Stop it with the campaign's Pause or Cancel.

**Send now** (`sendBatch`):
1. **Any batch may go** (client, 2026-12-14). Send now works on every batch with a store ready,
   whatever the batches before it have left: one store still waiting in Batch 1 no longer holds back
   Batch 2. Each batch row carries `ready` (its waiting stores, less those in Meta's 24 hours) and the
   page shows Send now wherever it is above 0. A batch with nothing ready is 409 `NOTHING_TO_SEND`,
   naming the batch. Until 2026-12-14 batches went in order: only the lowest-numbered batch with a
   store ready could be sent, and any other got 409 `NOT_NEXT_BATCH`. `next_batch_id` stays in the
   answer (the lowest-numbered batch with a store ready) for a panel from before.
2. **Each store is judged again now.** A store that opted out, went invalid, now shares a number, left
   the WhatsApp countries, or got this template since creation is **Skipped**, with the reason.
3. **The daily limit.** Unique numbers in the last 24 hours are counted from `whatsapp_message`
   (every source, including messages queued in a sending batch) and from templates sent from the
   WACRM inbox (`recentPhones`, `campaigns.service.ts`).
   - A number already messaged in the window costs nothing more.
   - **A failed message doesn't count** (client 2026-12-25). About 40% of a campaign had failed
     (131026, 131049), and each failure held one of the 250 for a day.
     - **Meta's rule:** its [messaging limits](https://developers.facebook.com/documentation/business-messaging/whatsapp/messaging-limits)
       page, read that day, defines the limit as *"the maximum number of unique WhatsApp user phone
       numbers your business can **deliver** messages to, outside of a customer service window, within a
       moving 24-hour period"*. Its [error codes](https://developers.facebook.com/documentation/business-messaging/whatsapp/support/error-codes)
       say 131026 is *"Unable to deliver message"* and 131049 *"This message was not delivered…"*, and
       the [per-user limits](https://developers.facebook.com/documentation/business-messaging/whatsapp/templates/marketing-templates/per-user-limits)
       page counts each message *"delivered"*.
     - **Our reading:** no page says outright that a failure is free, so this reads "deliver". If sends
       past 250 delivered numbers start failing with 131048 or 131064, Meta counts failures after all,
       and the one filter in `recentPhones` comes out.
     - **Still counted:** a message sent and not yet delivered (it may still arrive); one delivered and
       reported failed after (it arrived); and a send that broke between us and Meta (`network`,
       `interrupted`: `MAYBE_DELIVERED_CODES`). The last never got a `sent_at` but Meta may have it,
       so it counts from `failed_at`.
     - **Never counted:** a send Meta refused on the spot (it never got a `sent_at`). The inbox's
       templates already left failed ones out.
     - A failure frees its number when Meta's failed webhook lands. A batch whose time has come gets
       the room at the next minute's sweep; a Manual one through Send now.
   - Over the limit, the answer is 409 `DAILY_LIMIT`, with `remaining`, `needed` and `cap` in
     `details`. The limit holds whichever batch goes: the client's case is 200 from Batch 2 and 1 from
     Batch 1 today, so Batch 3 (200) gets "only 49 of 200 fit today".
   - The page then offers **Send only N now** (sent again with `limit`) or **Wait**.
   - The customers' booking messages are not counted: they go from the customer sender, and their
     numbers are encrypted.
4. **The message** is rendered with each store's current details. **The header file** (2026-12-14):
   - **The first send uploads it** to Meta, and each message carries the media id Meta answers with.
   - **Later sends reuse that id.** Every later batch, retry and Send now reuses the id while the
     campaign's last upload is under **25 days** old (`HEADER_REUSE_DAYS`; Meta keeps a file 30 days)
     and was the same file:
     - the campaign's own file never changes;
     - a template's sample can be replaced, and then the new file is uploaded;
     - a public link is the campaign's for good.
   - **Meta is asked first.** Before an id is reused, Meta is asked whether it still has the file
     (`GET /<media id>`). Only "it doesn't exist" means a fresh upload. A check that gets no answer
     reuses the id anyway.
   - **Where the rule lives:** `reusableHeader` and `headerMediaIdOf` in `lib/wacrm-campaign.ts`,
     and `campaignHeader` in `campaigns.service.ts`. The last upload is read from the campaign's
     newest `whatsapp_batch` (`header_media_key`) and one of its messages' `components`, so there is
     no new column.
   - **Why:** on 2026-12-14 Meta answered every media upload from our number with HTTP 500 #131000
     "Something went wrong", even a 1×1 test picture. Every Send now failed with "WhatsApp refused
     the header file: Something went wrong", while the picture Batch 1 had uploaded on 12-11 was
     still on Meta.
   - **A refused upload** (broadcasts too) is logged with Meta's status, code and `fbtrace_id`
     ("WhatsApp media upload failed"); nothing was logged before. It answers 502 `META_REFUSED`, in
     words that say whose side it is on (`headerUploadError`): a 5xx or #131000 is "…could not take
     the header file just now (Meta error 131000: …). The problem is on WhatsApp's side and nothing
     was sent. Try again later.", and the trace id goes in `details`. Nothing is queued, so the
     stores stay waiting and no try is used.
5. **The write.** The batch and its messages are written in one transaction. The recipients become
   `sent`, with `message_id` set and `attempts + 1`, and the sender is poked.

**The schedule** (0059):
- **Each batch has its own time** (`wacrm_campaign_batch.scheduled_at`), or none: **Manual** (called "By hand" until 2026-12-14, when the owner renamed it with MailCRM's
  batches; only the wording changed). A time
  is written as a local date and `HH:MM` in the campaign's time zone (IANA, default `Asia/Kolkata`)
  and stored as an instant. The date is a calendar date, so 10:00 stays 10:00 across daylight saving:
  New York's batches either side of the change are 23 or 25 hours apart.
- **The defaults** (`defaultSchedule` in `lib/wacrm-campaign.ts`; the panel's import-free copy is
  `src/wacrm/lib/campaign-schedule.ts`): 10:00; Batch 1 today if 10:00 is still to come in the zone,
  else tomorrow (`firstBatchDate`); then a day apart.
- **Every batch on its own** (client, 2026-12-14). A batch goes at its time even if an earlier batch
  still has stores waiting, and a Manual batch holds nothing back. Until then the sweep sent only the
  campaign's next batch, so a later batch whose time came waited behind it, and the page said so under
  the row ("Waits for Batch 2, which you send by hand"). That note is gone; the only note left is that
  a batch's time has passed.
- **The sweep:** `campaignSweep` runs every minute (`jobs/scheduler.ts`). For each draft or active
  campaign with a batch due (`scheduled_at <= now`, not done), it takes every batch whose time has come
  and has a store ready (`readyBatches`), lowest number first, and sends each what the daily limit
  allows: all of it, or what fits. When two are due at once and the limit is short, the lower batch
  takes what is left first.
- **The top-up:** Meta's limit is a rolling 24 hours, so yesterday's 10:00 batch still counts at 10:00
  today. What didn't fit goes as yesterday's numbers fall out of the window, in sends of at least 20
  (`TOP_UP_MIN`), until the batch is all sent. A batch started early with Send now (or "Send only N")
  is topped up the same way once its own time has come.
- **Editing** (`PATCH /campaigns/:id/schedule`, under the campaign's lock): a batch not yet started
  can get a new date and time, or none (Manual). Only that batch changes; the page's **Save and
  reschedule the rest** sends every later batch not yet started too, a day apart from it at its time
  (`rescheduleFrom`). A started batch is 409 `BATCH_STARTED`, a batch of another campaign 404, and a
  cancelled or completed campaign 409 `CAMPAIGN_CLOSED`. There is no order check: a batch set earlier
  than the one before goes first.
- **A new time zone** keeps every unstarted batch's wall-clock time: 09:00 in Kolkata becomes 09:00 in
  New York.
- **A retry batch** ("Create retry batch") goes the day after the last batch, at its time; if that has
  passed, the first day that time is still to come (`retryBatchSlot`). After a Manual last batch it is
  Manual too.
- **No schedule, no sends:** a create without `schedule` (an API call; the wizard always sends one)
  leaves every batch Manual. If the batch count changed since the wizard (a store opted out
  meanwhile), the list is fitted to it (`extendSchedule`: extra batches follow on a day apart).
- **Book-keeping:** the same sweep marks a second 131026 Undeliverable, stamps the quality alert on a
  131048, and stamps batches and campaigns done once nothing is waiting or in flight.

**Statuses:**
- **A campaign** is Draft (nothing sent), Active, Paused, Completed or Cancelled.
- **A batch's** status is worked out when read (`batchStatus`), never stored: Pending (Manual),
  Scheduled (it has a time), Sending, Done or Paused.
- **A store** shows its message's status while sent: Queued, Sent, Delivered, Read, Replied or Failed.
  Otherwise it shows its own: Pending, Skipped, Undeliverable or Cancelled.

**Pause, Resume, Cancel, Duplicate:**
- **Pause** cancels whatever is still queued. Those stores wait again, and the try is not counted.
  Nothing goes by itself while paused.
- **Resume** sends nothing itself. A batch whose time passed while paused goes on the next sweep, and
  the Resume dialog says so first.
- **Cancel** is Pause, and every store still waiting becomes Cancelled. It can't be undone.
- **Duplicate** opens the wizard filled from the campaign (`GET /campaigns/:id/prefill`), with its
  stores judged again as of now.

### Retry rules

`retryVerdict` (`lib/wacrm-campaign.ts`) decides what the page may offer:
- **Never a store whose message was delivered** (or read, or replied).
- **At most 3 sends per store per campaign**, the first included.

| Meta code | Rule |
|---|---|
| 131026 (undeliverable) | **One** retry, once 24 hours have passed since the failure. A second 131026 makes the store **Undeliverable**, and it is never sent to again in this campaign. Mark invalid and Edit contact are offered. |
| 131049 (Meta's per-person marketing limit) | Only once 24 hours have passed. |
| 131048 (spam rate limit) | Left out of "Retry all retryable". The campaign gets a **quality alert** banner: check the number's quality in WhatsApp Manager. One store can still be retried on its own. |
| 130429 / 131056 (throughput) | The sender already put these back in the queue (3 tries, 30 s apart). What still failed is retryable now. |
| 133010, 131021, 100 (the number) | No retry. **Mark invalid** or **Edit contact** instead. |
| 132000, 132001, 132005, 132007, 132012, 132015, 132016, 131008, 131009 (the template or its values) | No retry: the same message would fail again. |
| 131050 (the store stopped our marketing) | No retry. |
| network / interrupted (ours) | The message may have arrived, so it is offered one by one only, with a warning. |
| anything else | Retryable now. |

**Retry selected** and **Retry all retryable** each offer three modes:
- **Retry now:** sent at once, within the daily limit. A store still in its 24 hours is left as it is.
- **Add to next batch:** into the next batch that hasn't started (409 `NO_NEXT_BATCH` if every batch
  has started).
- **Create retry batch:** a new batch at the end, sent at its own time: the day after the last batch,
  at its time, or Manual after a Manual one.

With the last two, a store still in its 24 hours carries `not_before`, and the send holds it back
until then.

**Mark invalid** and **Edit contact** reuse WhatsApp Messaging's own functions, through
`/admin/wacrm/campaigns/:id/recipients/:rid/…`, because the WACRM proxy reaches only `/admin/wacrm`.

### The screens

- **`/wacrm/campaigns`:** the list. Name, template, stores, batches done / total, sent, delivered,
  failed, remaining, status, created. It polls every 5 s while something is sending, otherwise every
  30 s while a campaign is live.
- **`/wacrm/campaigns/new`:** the wizard. `?from=<id>` is Duplicate.
  1. **Template:** the broadcast wizard's picker and its variables step (`Step1ChooseTemplate`,
     `Step3Personalize` with no typed numbers).
  2. **Stores:** search, tick list and Select / Deselect all matching, plus the "Skip stores that
     already got this template" switch. A summary line reads like "1,100 selected · 20 removed (10
     opted out, 5 invalid, 3 duplicates, 2 already got this template)". Left-out stores are greyed,
     with their reason.
  3. **Batches:**
     - the batch size, which defaults to the daily limit, with a live split such as "1,100 stores → 6
       batches: 200, 200, 200, 200, 200, 100";
     - **the batch list:** a row per batch (Batch N · its stores · date · time), 10:00 a day apart by
       default. A row can be made **Manual** (✕, "Make manual") or get a time again (**Set a time**), and has
       **Reschedule the rest**. **Show stores** opens the row's stores (name, number, city; the first
       100, then Show all), from the audience in batch order (`withOrder`), so the wizard shows exactly
       who is in which batch. The first 50 batches show until **Show all N batches**. The time zone is
       chosen here. A note under a row says when its time has passed;
     - the review: the message filled in with the first store's details, the total, batches, the
       first and last batch's dates and the cost estimate (rupees + 18% GST, §8). When Batch 1's time
       has passed, it says Batch 1 goes as soon as the campaign is created;
     - **Create campaign**. Each batch then goes at its time, or from the campaign page with Send
       now.
- **`/wacrm/campaigns/[id]`:** the campaign page.
  - **A pencil by the name renames it** (client, 2026-12-18), in any status. The name is only the panel's
    label: stores never see it, and the batches, times and stores stay as they are. Sends already in
    WhatsApp Messaging's History keep the name they went out under.
  - Cards for Total · Sent · Delivered · Read · Replied · Failed · Opted out · Remaining, with a
    progress bar.
  - The quality and "not moving" banners, and the **Schedule** card: when the next batch goes (the
    earliest time of a batch with stores left, or "Manual (Send now)"), and the time zone, which can be changed.
  - The batch list, with Send now on every batch with a store ready, and a **Goes** column: each batch's date and
    time, or Manual. A batch not yet started has a pencil (date, time, "Manual: send this batch with Send now",
    **Save** or **Save and reschedule the rest**), and the wizard's notes. **View stores** filters the
    stores table to the batch.
  - **Resume** asks first when the next batch's time has passed: it goes on the next sweep.
  - The stores table: filtered by batch and status. It shows the error code, the plain reason, the
    reply text and the Interested chip, and offers retry selected / all, Mark invalid, Edit contact
    and an **Export CSV**.
  - It polls every 5 s while anything is in flight.
- **The panel's copy of the batch split:** `src/wacrm/lib/campaign-batches.ts` holds `splitBatches`
  for the live preview, an import-free copy of the backend's. `npm run test:wacrm-campaigns` holds the
  two equal.

## 9. Templates

- **The manager:** `POST /templates/sync` reads every template on the WABA (`WHATSAPP_WABA_ID`)
  into `wacrm_template`. Create, edit and delete go to Meta first.
- **Without `WHATSAPP_WABA_ID`:** the manager is read-only, with a banner. Sync, create, edit and
  delete answer 409 `TEMPLATES_NOT_CONFIGURED`.
- **Image, video and document headers** need `WHATSAPP_APP_ID` too, for Meta's resumable upload.
- **Protected templates:** a sync also brings in the templates TejoTime itself sends, namely the
  customer booking messages (`booking_cofirm`, the reminder and the review request) and WhatsApp
  Messaging's own. Editing or deleting one would break production, so they are shown with a
  **Locked** badge and the API refuses them (409 `TEMPLATE_PROTECTED`). The list is
  `protectedTemplateNames()` in `templates.service.ts`.
- **Sending:** the inbox's template picker and the broadcast wizard offer only APPROVED templates.
- **A template's own header image** (client, 2026-12-11).
  - **Where it comes from:** a template made in WACRM keeps the file it was made with, in the private
    bucket under `wacrm/template/…` (`wacrm_template.header_media_key`). A template made in Meta's
    WhatsApp Manager and synced has none: the sample image Meta keeps for its review can't be sent
    with a message.
  - **Giving a synced template one:** run
    `npx tsx scripts/wacrm-template-image.ts <template> … [--file <jpg|png>] --apply`
    (without `--apply` it only shows the plan). It stores the file and points the templates at it.
    Nothing goes to Meta, and the templates are not resubmitted. A sync keeps the key.
    - **Where to run it:** on Coolify, in the API container's terminal, which has that environment's
      `DATABASE_URL` and bucket. There `/app` is `backend/` itself, so there is no `cd backend`. From
      a checkout, run it in `backend/` with a `.env` for the environment it should change.
    - **In the image since 2026-12-11:** the backend `Dockerfile` copies this script and
      `scripts/assets`. Before that, production answered `ERR_MODULE_NOT_FOUND`, because the image had
      no `scripts/` at all. The smoke scripts are still left out, on purpose.
  - **Done on preprod 2026-12-11:** `tejotime_intro` and `tejotime_intro_v2` got the "What is
    TejoTime?" poster (`backend/scripts/assets/tejotime-intro-header.jpg`, 1080 × 1920 JPEG, the
    script's default file). **Production needs the same command once**, after its templates are
    synced.
  - **What changes:** the broadcast and campaign wizards' Personalize step shows the template's image
    instead of the Image URL box, with **Use a different image** for one send. A send with no URL of
    its own uses it (`prepareHeader`), and so does a template sent from the inbox.

## 9a. Pipelines: one currency per pipeline (client, 2026-12-03)

The CRM let each deal pick its currency, while the board, its analytics and the dashboard added the
values up in the one default currency. ₹300 deals showed as "US$300" on a default of USD. The
client's rule: **the currency belongs to the pipeline.**

- **Choosing it.** New Pipeline asks for the currency, starting on the default (Settings → Deals &
  currency). The first pipeline, made by the board itself, is in the default. Manage Pipelines can
  change it.
- **Deals.** A deal is always in its pipeline's currency. The deal form has no currency field; its
  Value shows the pipeline's symbol. `POST` and `PATCH /deals` still accept a `currency` from
  older forms and ignore it.
- **The database holds it.** `fk_wacrm_deal_pipeline_currency` refuses a deal in another currency
  than its pipeline, and `ON UPDATE CASCADE` carries the deals along when the pipeline's changes.
- **Changing a pipeline's currency** relabels all its deals and **keeps the amount as written**:
  there are no exchange rates, so ₹300 becomes $300. Manage Pipelines warns before saving. Only where
  the two currencies have a different number of decimals is `value_minor` re-scaled (₹50.00 is 5000
  paise, ¥50 is 50), first, inside the same transaction (`minorShift` in `pipelines.service.ts`).
  `PATCH /pipelines/:id` answers `deals_relabelled`.
- **Moving a deal to another pipeline** (the API allows it; no screen does it) gives it the target's
  currency the same way.
- **Locks.** Creating or editing a deal takes its pipeline `FOR SHARE` first, and a currency change
  takes it `FOR UPDATE`, so a change never misses a deal saved at the same moment. Both take the
  pipeline before the deal, so they cannot deadlock.
- **The 0050 backfill.** A pipeline takes the currency most of its deals use (a tie goes to the
  newest deal's), else the default currency, else INR. A deal in another currency is relabelled to
  it, keeping its amount as written.
- **Totals.** The board's columns and the analytics cards use the pipeline's currency. On the
  dashboard, the pipeline card shows the chosen pipeline's stages in its own currency. "Deals won"
  shows **one figure per currency**, the default first ("₹1,200 + $300"). Its old
  `dealsWonValue` (the default currency only) stays for older screens.
- **The expected close date** opens a month calendar (`components/ui/date-picker.tsx`), because
  the native date box showed "dd-mm-yyyy" with its calendar icon invisible on the dark theme. Dates
  are read and written with local date parts (`lib/date-only.ts`), never through UTC. The deal
  card used `new Date("YYYY-MM-DD")` and printed the day before for anyone west of UTC; it now uses
  the same helper.

## 10. Live updates (polling)

The CRM used Supabase Realtime. WACRM **polls**:
- **One poller per tab** (`admin-panel/src/wacrm/realtime/provider.tsx`) calls
  `GET /admin/wacrm/events?since=<cursor>`. It runs every 2 s while the tab is visible, every 15 s
  while it is hidden, and backs off on errors.
- **What comes back:** conversations, messages, notifications and presence changed since the
  cursor, the open conversation's reactions, and the unread totals.
- **The cursor** is the database's clock. Each poll re-reads a short overlap, so a transaction that
  started before the cursor and committed after it is not missed.
- **De-duplication:** `realtime/dedupe.ts` (import-free, `npm run test:wacrm-events`) dedupes on
  `(id, updated_at)` and turns rows into the INSERT / UPDATE / DELETE events the CRM's code expects.
  This matters because the inbox adds 1 to the unread count on every INSERT.
- **Hooks:** the CRM's hooks keep their signatures (`useRealtime`, `useTotalUnread`,
  `useUnreadNotifications`, `usePresence`, the thread's reaction feed). SSE or sockets can replace
  the poller later without touching a screen.
- **Presence:** an open tab posts `POST /presence` every 30 s, as the CRM did (`lib/presence.ts`).

## 11. The admin panel

### 11.1 Layout and CSS

- **Two root layouts:** `app/(admin)` (the panel) and `app/(wacrm)` (WACRM). Their CSS therefore
  never meets.
  - WACRM's Tailwind v4 (`app/(wacrm)/wacrm.css`) only scans `src/wacrm` and `app/(wacrm)`.
  - The admin pages ship exactly the CSS they did before WACRM. The gate check compares it
    byte for byte.
  - Moving between the two is a full page load.
  - `app/global-not-found.tsx` (`experimental.globalNotFound`) serves an unmatched URL, which has
    no single root layout.
- **Messages:** the CRM's `next-intl` messages live in `src/wacrm/messages/en.json`. The admin panel's
  own strings stay in `src/i18n/en.json`.
- **Light by default** (client, 2026-12-03):
  - `DEFAULT_MODE` in `src/wacrm/lib/themes.ts` is `"light"`. The layout renders it, and the boot
    script replaces it with a saved choice before first paint.
  - The saved choice moved to a new key, `wacrm.mode.v2`, so every browser starts in light once,
    even one that clicked the toggle while dark was the default. A choice made from then on is kept.
  - The browser bar colour (`viewport.themeColor`) is the light background.
  - The CRM's coloured text was tuned for dark: `-200`/`-300`/`-400` shades that vanish on white.
    Badges, warnings, errors and status chips now use `-500`/`-600`, which read on both. The read
    ticks inside an outgoing bubble keep theirs, because the bubble is the accent colour in both modes.
  - **Trap:** Tailwind's `dark:` variant in `wacrm.css` is the shadcn default,
    `&:is(.dark *)`, and nothing ever sets a `.dark` class. So every `dark:` utility in WACRM
    (the UI kit's inputs and buttons, the settings chips) has never applied, in either mode. Light
    mode is what those classes were written for, so it is right as it is. Keying the variant on
    `[data-mode="dark"]` would change how dark mode looks, so test that before doing it.
- **The admin panel's colours** (client, 2026-12-04):
  - **One colour axis, the mode.** `wacrm.css` holds two blocks: `:root, html[data-mode="dark"]`
    and `html[data-mode="light"]`. The CRM also had five accent blocks keyed on `data-theme`, with
    violet the only one ever used. They were deleted, and the primary tokens moved into each mode
    block. `lib/themes.ts` keeps one theme id, `"tejotime"`. The boot script still writes
    `data-theme`, no CSS reads it, and a browser that saved `"violet"` falls back to it.
  - **Light = a hand-copy of `app/(admin)/globals.css` `:root`.** Each line names its admin token:

    | WACRM token | Admin token | Value |
    |---|---|---|
    | `--background` | `--surface-page` | `#f8fafc` |
    | `--card`, `--popover`, `--sidebar` | `--surface-card` | `#ffffff` |
    | `--foreground`, `--card-foreground` | `--text-strong` | `#0f172a` |
    | `--secondary-foreground`, `--sidebar-foreground` | `--text-body` | `#334155` |
    | `--muted-foreground` | `--text-muted` | `#64748b` |
    | `--muted` | `--surface-hover` | `#f1f5f9` |
    | `--border`, `--sidebar-border` | `--border-subtle` | `#e2e8f0` |
    | `--input` | `--border-default` | `#cbd5e1` |
    | `--primary`, `--chart-1` | `--primary` | `#2563eb` |
    | `--primary-hover` | `--primary-hover` | `#1d4ed8` |
    | `--primary-soft`, `--sidebar-accent` | `--primary-soft` | `#eff6ff` |
    | `--sidebar-accent-foreground` | `--primary-active` (`.nav-link.active`) | `#1e40af` |
    | `--chart-2` | `--teal-600` (the admin charts' second series) | `#0d9488` |
    | `--status-good` / `-warning` / `-critical` | `--success` / `--warning` / `--error` | `#16a34a` / `#b45309` / `#dc2626` |

    `check:wacrm` compares these pairs (§11.4), so a change to the admin palette fails it until
    `wacrm.css` follows. Nothing under `app/(admin)` changed, and the admin pages' CSS is still
    byte for byte the same.
  - **Dark** is the same slate and blue one step darker: page `#0b1120`, cards and sidebar
    `#0f172a`, lines `#1e293b`, text `#e2e8f0` / `#94a3b8`, primary blue-500 `#3b82f6` (hover
    `#60a5fa`), and the active nav item a 16% blue tint with `#93c5fd` text. No admin page to copy,
    so no guard.
  - **Chrome:** the sidebar is white (`bg-sidebar`), 264px wide like the admin's, and its active item
    is the admin's pale blue with dark blue text. Its title is the text "WhatsApp CRM", with no logo:
    the panel's logo was put there and the client had it removed the same day.
    The top bar is white (`bg-card`), so pages sit on the grey page colour as in the admin panel.
  - **UI kit:** cards have the admin's subtle border and `--shadow-sm` (copied into `@theme`);
    inputs, textareas and select triggers are white (`bg-card`, was transparent); the default
    button's hover is `--primary-hover` (it only worked on links before).
  - **Charts:** the dashboard's message volume is blue then teal, as in the admin charts.
  - **Kept on purpose:** colours that mark a category or a status (the Marketing template's purple,
    broadcast statuses, flow node types) and the pipeline stage colours (stored data).
  - **The broadcast wizard's message preview** (Personalize step) was a fixed dark green box. Since
    2026-12-08 (client) it uses theme colours, so it follows the light/dark switch. Its bubble is the
    same as a sent message in the Inbox.

### 11.2 Access, routing and the proxy

- **`src/proxy.ts`:**
  - `/wacrm*` pages answer **403** to anyone but an owner. The role comes from `/admin/me` and is
    cached for 30 s per token, so prefetches don't each ask.
  - It also answers `/wacrm` with a **307 to `/wacrm/dashboard`**. A page-level `redirect()` would
    arrive as a 200, because the layout streams first.
- **The root layout** repeats the check: no session sends you to `/login`, and any role but owner
  gets `notFound()`.
- **The BFF** `app/api/wacrm/[...path]`:
  - attaches the admin token server-side;
  - refuses `.`/`..` segments;
  - requires `assertSameOrigin` on writes (they send WhatsApp messages);
  - passes the media 302 through and streams Meta media;
  - answers errors in the **CRM's shape**, `{ error: "<message>", code, details?, requestId? }`,
    because the CRM's screens read `error` as text in dozens of places.

### 11.3 The data client

- **`@wacrm/data/client.ts`:** `wacrmFetch()` returns `{ data, error }`, the same contract as
  supabase-js, so `if (error) toast…` code is unchanged. A 401 sends the browser to `/login`.
- **`useAuth()`** keeps the CRM's context shape, fed by `GET /me`. It adds `sending` (readiness,
  test mode, a separate sender, templates ready) and `replyTargetMinutes`.
- **Roles:** everyone is `owner`. `canManageMembers` is false, which hides invite, role and remove.

### 11.4 Guards

**`npm run check:wacrm`** fails on:
- any `@supabase` import;
- any `fetch("/api/…")` that isn't `/api/wacrm/…`;
- any in-app link to a CRM screen without the `/wacrm` prefix;
- any colour of WACRM's light mode that no longer equals the admin panel's (§11.1's table). It
  follows the admin side's `var()` chains and treats `#fff` and `#ffffff` as the same colour.

Links back into the panel go through `src/wacrm/lib/admin-links.ts`.

**ESLint:** WACRM's copied code was written against eslint-plugin-react-hooks 7.0.1. The panel has
7.1.1, whose React Compiler rules flag its load-data-in-an-effect pattern. For `src/wacrm/**` and
`app/(wacrm)/**` only, `react-hooks/set-state-in-effect` and `react-hooks/preserve-manual-memoization`
are warnings (`eslint.config.mjs`). The rest of the panel keeps them as errors. The vendored opus
worker is ignored, as the CRM ignored it.

## 12. API

Everything is under **`/api/v1/admin/wacrm`**, behind `authenticateAdmin` + `requireOwner`:
- an employee admin gets **403**, and no token gets **401**;
- every limiter is keyed **per admin**.

Responses use the CRM's **snake_case** row shapes (its `types/index.ts`), so about 25k lines of UI
stay unchanged. This is a deliberate exception to TejoTime's camelCase DTOs, and it applies to
`/admin/wacrm` only.

| Area | Routes | Limiter |
|---|---|---|
| Session | `GET /me`, `GET /health`, `GET /members`, `GET\|PUT /settings` (currency, reply target, auto-reply §6a; `auto_reply_ai_ready` read-only) | wacrmRead / wacrmWrite |
| AI auto-reply | `POST /auto-reply/try {text}` (what the AI would do with a message; sends nothing; 503 `AI_NOT_CONFIGURED` / `AI_BUSY`, 502 `AI_UNAVAILABLE`, §6a) | wacrmAiTry (20/h, every request counts) |
| Live updates | `GET /events?since`, `POST /presence`; `GET /presence` | wacrmPoll; wacrmRead |
| Dashboard | `GET /dashboard?days&tz` (days 1, 7, 30, 90; each pipeline with its `currency`, and `kpis.dealsWonValues` per currency, §9a), `GET /dashboard/activity` | wacrmRead |
| Contacts | `GET /contacts?search&tagIds&page&pageSize`, `GET /contacts/:id` | wacrmRead |
| About a store | `GET\|POST\|DELETE /contacts/:id/tags`, `GET\|PUT /contacts/:id/custom-values` (no screen since 2026-12-03, §4a), `GET\|POST /contacts/:id/notes`, `DELETE /notes/:id` | wacrmRead / wacrmWrite |
| Catalogues | `GET\|POST /tags`, `PUT\|DELETE /tags/:id`; the same for `/custom-fields` (both with no screen since 2026-12-03, §4a); `GET\|POST /quick-replies`, `PATCH\|DELETE /quick-replies/:id` | wacrmRead / wacrmWrite |
| Inbox | `GET /conversations?contactId`, `POST /conversations` (find or create for a store), `GET\|PATCH /conversations/:id`, `POST /conversations/:id/read`, `GET /conversations/:id/messages?before` (each store message with `ai_kind` / `ai_outcome`, §6a), `GET /conversations/:id/reactions` | wacrmRead / wacrmWrite |
| Sending | `POST /send` (text, media, template, interactive), `POST /react` | wacrmSend (60/min) |
| Notifications | `GET /notifications`, `POST /notifications/read` (types `conversation_assigned` and, since 0062, `store_interested`) | wacrmRead / wacrmWrite |
| Media | `POST /uploads/sign`, `GET /media/*`, `GET /media/meta/:mediaId` | wacrmUpload (120/h) / wacrmRead |
| Pipelines | `GET\|POST /pipelines` (`currency`, ISO 4217, else the default), `PATCH\|DELETE /pipelines/:id` (a name and/or a `currency`; answers `deals_relabelled`, §9a), `GET\|POST\|PUT /pipelines/:id/stages`, `DELETE /stages/:id` (409 `STAGE_HAS_DEALS`), `GET /deals?pipelineId&contactId`, `POST /deals`, `PATCH\|DELETE /deals/:id` (a deal is in its pipeline's currency; a `currency` sent is ignored) | wacrmRead / wacrmWrite |
| Broadcasts | `GET /broadcasts`, `POST /broadcasts/audience` (`withStores`: the store list; `template_id`: the cost estimate, §8), `POST /broadcasts`, `GET /broadcasts/:id`, `GET /broadcasts/:id/recipients?status`, `POST /broadcasts/:id/send\|cancel\|retry-failed`, `DELETE /broadcasts/:id` | Sending, sending a draft and retrying share WhatsApp Messaging's `whatsappBatchCreate` (30/h). The rest use wacrmRead / wacrmWrite. |
| Templates | `GET /templates`; `POST /templates/sync`, `POST /templates`, `PATCH\|DELETE /templates/:id` | wacrmRead; wacrmTemplateWrite (30/h) |
| Campaigns (§8a) | `GET /campaigns`, `GET /campaigns/daily-cap`, `POST /campaigns/audience` (the store list, what is left out and why, the cost; `withOrder`: the included stores' ids in batch order), `POST /campaigns` (201; idempotent on `requestId`; `timezone`, and `schedule`: a `{date, time}` or null per batch, by batch number), `GET\|PATCH /campaigns/:id` (PATCH: the name only), `PATCH /campaigns/:id/schedule {timezone?, batches: [{id, date, time}]}` (date and time both set or both null = Manual; 409 `BATCH_STARTED`, `CAMPAIGN_CLOSED`), `GET /campaigns/:id/prefill` (Duplicate), `GET /campaigns/:id/recipients?batchId&status`, `GET /campaigns/:id/batches/:batchId/quota`, `POST /campaigns/:id/batches/:batchId/send {limit?}` (any batch; 409 `NOTHING_TO_SEND`, `DAILY_LIMIT`), `POST /campaigns/:id/pause\|resume\|cancel`, `POST /campaigns/:id/retry {recipientIds\|all, mode: now\|next_batch\|new_batch}`, `POST /campaigns/:id/recipients/:rid/mark-invalid`, `PUT /campaigns/:id/recipients/:rid/whatsapp-number` | Create, send and retry share `whatsappBatchCreate` (30/h). The rest use wacrmRead / wacrmWrite. |

Limits: wacrmRead 600/min, wacrmWrite 120/min, wacrmPoll 120/min.

## 13. Environment and Meta setup

**New variables** (backend `env.ts` and every `.env*.example`):

| Variable | Purpose |
|---|---|
| `WHATSAPP_WABA_ID` | The WhatsApp Business Account id. Blank makes the template manager read-only. |
| `WHATSAPP_APP_ID` (optional) | The Meta app id. Needed only for image, video and document template headers. |
| `WHATSAPP_DAILY_CAP` (default 250) | Campaigns (§8a): the most unique numbers reached by a template in a rolling 24 hours (a failed message doesn't count, as Meta counts numbers delivered to), our own guard below Meta's messaging limit. Also the wizard's default batch size. Set it to the sender's Meta tier, or lower. |

**The AI auto-reply (§6a) reuses the store autofill's Groq settings**: `AUTOFILL_API_KEY` (blank = the
auto-reply sends nothing and can't be switched on), `AUTOFILL_MODEL` and `AUTOFILL_TIMEOUT_MS`.
`AUTOFILL_ENABLED` does not gate it. The key's rate limit is shared with the autofill and the MailCRM
classifier. Groq's address is fixed in code (client 2026-12-15), not an env setting.

**Reused:** every existing `WHATSAPP_*` variable (token, phone number ids, app secret, verify
token, country codes, test number, send interval), `S3_*` and `APP_BASE_URL`. WACRM does **not**
depend on `WHATSAPP_ENABLED`; like WhatsApp Messaging, it sends whenever the token and a phone number
id are set.

**Never introduced**, so they can be deleted along with the old app:
- the Supabase keys;
- `ENCRYPTION_KEY`, `META_APP_SECRET`, `META_APP_ID`;
- `AUTOMATION_CRON_SECRET`;
- `NEXT_PUBLIC_SITE_URL`, `ALLOWED_INVITE_HOSTS`, `WHATSAPP_TEMPLATES_DRY_RUN`.

**Before going live:**
1. The Meta token needs **`whatsapp_business_management`** (templates) as well as
   `whatsapp_business_messaging`.
2. Subscribe the webhook to **`messages`**, **`message_template_status_update`**,
   **`message_template_quality_update`** and **`message_template_components_update`** (the last one
   brings in an edit made in WhatsApp Manager without a sync).
3. Set the bucket's **CORS** to allow, from the admin origin:
   - **PUT**, for attachments;
   - **GET**, for downloads. Without it, Download opens the file in a new tab instead.
4. **Recommended:** set a separate `WHATSAPP_MARKETING_PHONE_NUMBER_ID`. Without one, the WACRM
   inbox and broadcasts send from the customer number and share its quality rating.

## 14. Tests

| What | How to run | Proves |
|---|---|---|
| Unit (vitest + supertest), 11 files | `cd backend && npm test`: `wacrm-routes`, `wacrm-auto-reply`, `wacrm-auto-reply-ai`, `wacrm-broadcast`, `wacrm-libs`, `wacrm-template-*` (4; `wacrm-template-slots` since 2026-12-24: every slot of a template, its key and label, and one store's values sorted into header, body and button), `whatsapp-wacrm-client`, `whatsapp-cost` | The owner-only matrix over every route; validation (2026-12-24: a header's or a URL button's unmapped variable is a 400 naming where it sits, in `wacrm-routes` for a broadcast and `wacrm-campaigns-routes` for a campaign, and a broadcast's rendered components carry the store's name in the header, its page link in the body and its number alone in the button); validation (including the auto-reply settings: switched on with no text, and refused without the AI's key; a pipeline's currency, and the deal re-scaling a currency change does, §9a); demo stores 404; protected templates; audience rules; the ported pure helpers with their upstream cases; the WhatsApp client additions; the cost (rates by country and category, GST, unpriced messages, delivered only, test mode, the SQL market case); the AI auto-reply: its prompt (the facts, the store, NEW marks, the last 12, media labels) and the checks on the model's answer (only questions and interest answered; links, emails, phone numbers and prices in three scripts refused), its timing (`autoReplyTiming`: settle, the 24-hour person pause, judged, the gap from the AI only, the wait, late) and what one sweep does with each kind of chat (answered, quiet, failed, nonsense, a price, busy handed back and retried after its minute, no words, a burst as one call, a lost claim, no key, Stop, Meta refusing), what each outcome writes on the store message (replied, quiet, held, failed; nothing when busy or wordless), the Interested flag and its one notification per owner (none for a store already marked; counted even when the reply is refused; a failed notification never stops the send), and "Try a message" over HTTP with Groq stubbed |
| `backend/scripts/smoke-wacrm.mjs` (220 checks; the AI auto-reply part runs on the real clock with a 1-minute gap and a 1-minute wait, about five minutes; 189 passed on 2026-12-15 against a throwaway database; 211 of 220 on 2026-12-24 on a local Postgres, the 9 misses all in the auto-reply's timing checks, which miss the same way on the code before that day's change — 202 of 212 — so they are the machine's clock, not a regression) | Running API started with `AUTOFILL_API_KEY=smoke NODE_OPTIONS="--import ./scripts/smoke-groq-standin.mjs"` + migrated throwaway DB (header of the script); the script runs its own stand-in model, and that preload sends the API's Groq calls to it | The end to end: 401/403, contacts = stores (named without " Owner" on /contacts, the dashboard, the activity feed and notifications), tags/notes/values, signed inbound (replay, stranger, customer sender), `?contactId`, `/events`, reply + forward-only statuses + plain failure reasons, reactions, owner-only photo, assignment notification, template sync + locks, broadcast exclusions / send / idempotency / failure / retry / funnel / cost (the Send step's estimate, nothing until delivered, the delivered message in the page and the list, none for a draft) / draft → send / no delete / the store tick list (`withStores`, `contactIds`, nothing ticked = nobody), pipeline + dashboard + activity, the pipeline currency (§9a: made in yen, an unknown code refused, an older form's currency ignored, the won value per currency with the default first, the pipeline card in the pipeline's currency, a change relabelling its deals with the amount kept and re-scaled for the yen, a rename keeping it, a moved deal taking the target's currency, the database refusing a mismatch), and the AI auto-reply (§6a, a 1-minute gap: switched on with no text, the old fixed text accepted and never sent; "Try a message" judging a greeting, answering a question and refusing a price, sending nothing; a store's WhatsApp Business greeting judged once and answered with NOTHING; its person's question answered once settled (~10 s) from the WACRM sender as an AI `bot` message, the chat still unread, in the reply queue and counted as an AI reply; a greeting and a question at once plus a re-delivery as ONE model call and one reply; nothing within the minute of the AI's answer, answered again after it; nothing for 24 hours in a chat a person answered; nothing for a Stop, an opted-out store, a message two hours late or a reply with a price; a model down for a moment: nothing sent, the message given back and answered a minute later; with a 1-minute wait nothing before the minute, nothing for a chat a person closed; nothing while off; 0062: the inbox's line under each judged message for quiet, replied and held, nothing under our own messages, a question alone not marking a store, "please send details" marking it interested with exactly one Store interested notification for each owner admin and none for an employee, and Contacts showing it); every variable (2026-12-24, §8): the page template with `{{1}}` in the header, the body and the "Visit website" URL button — the 400 naming the header's and the button's slot, the store's name in the header and the body and its number alone in the button, and a typed number's fallbacks in both |
| `backend/scripts/smoke-wacrm-webhook-db.ts` (38 checks) | `DATABASE_URL=<throwaway> npx tsx scripts/smoke-wacrm-webhook-db.ts` | The real webhook SQL of all three consumers together: attribution, the buffer, reopening, media kinds, template events, and that WhatsApp Messaging still records the same reply |
| `backend/scripts/eval-wacrm-auto-reply.ts` (27 cases) | `cd backend && npx tsx scripts/eval-wacrm-auto-reply.ts`; needs `AUTOFILL_API_KEY`; no database; sends nothing; spends ~21 Groq calls and retries a rate-limited one every 15 s | The REAL model on the client's screenshot messages: 12 it must leave alone (Kriva's welcome, Mahek's card and away message, Sattva's Gujarati address card, other stores' welcomes and away messages, "Hello sir how can I help you?", "hs", "ok", "not interested", a location) and 9 it must answer with no price and no link ("How this work?", "what is this", "how it works", "price?", "interested", "send details, call me tomorrow", a greeting then a question, and a Hindi and a Gujarati question answered in Devanagari and Gujarati letters), and 6 that must fit the store's kind (no store: "your business"; a hospital, by name and by kind only: patients or doctors, never a salon; a restaurant: guests or tables; a gym; a dental clinic in Hindi), with the beauty stores' replies free of other trades. Exits 1 on a miss. 21 of 21 with `openai/gpt-oss-120b` on 2026-12-15, then 27 of 27 with the per-trade cases (before the last prompt line, "never list the other kinds"; with it, the 12 skip cases passed and Groq's daily limit stopped the rest) |
| `npm run test:wacrm-events` (17) | Repo root | The poller's de-duplication |
| `npm run test:wacrm-dates` (22) | Repo root, run in New York time | The deal date helpers (`lib/date-only.ts`): the local day kept where a UTC parse gives the day before, impossible dates refused, the calendar's six-week grid across a daylight-saving change |
| `npm run check:wacrm` | Repo root | No Supabase, no stray `/api/` fetch, no un-prefixed link (Campaigns is one of its `SCREENS`) |
| Campaigns, unit: `wacrm-campaign.test.ts` (55) + `wacrm-campaigns-routes.test.ts` (21) | `cd backend && npm test` | The pure rules: the batch split (1,100 / 200 = 200 × 5 + 100), what is left out and why, the daily limit and "send only N" (the client's 250 with 201 used: Batch 3 gets 49), every retry rule (131026 once after 24 h then Undeliverable, 131049 at 23 h vs 25 h, 131048, delivered never, 3 tries), the batch schedule (Batch 1 today or tomorrow around 10:00 in Kolkata and New York, a day apart across daylight saving, the local date not the UTC one, Reschedule the rest, a changed batch count, the retry batch's time); the routes' validation (the audience takes `template_id`, and `templateId` is a 400; a bad date or time, an unknown zone and 0058's `autoSend` are a 400), the times written per batch on create, `PATCH /schedule`'s rules (a zone change keeps the wall-clock time; `BATCH_STARTED`, 404, `CAMPAIGN_CLOSED`) the `DAILY_LIMIT` shape on a later batch (any batch may go) and `NOTHING_TO_SEND` naming the batch |
| `npm run test:wacrm-campaigns` (432) | Repo root | The panel's copy of the batch split (`src/wacrm/lib/campaign-batches.ts`) and of the schedule rules (`src/wacrm/lib/campaign-schedule.ts`: "today" in 5 zones at 12 instants, the defaults, Reschedule the rest, a changed batch count, the notes) equal the backend's; and every request body the panel builds (`src/wacrm/lib/campaign-requests.ts`) passes the route's own definition (`backend/src/modules/wacrm/campaigns.schemas.ts`, all `.strict()`). It exists because the Contacts step sent `templateId` for `template_id`, and both its calls were a 400 ("Could not load the stores", 2026-12-11) |
| `backend/scripts/smoke-wacrm-campaigns.mjs` | Running API started with `WHATSAPP_DAILY_CAP=250` + migrated throwaway DB it also reads and writes (header of the script); fresh API (it spends all 30 of the hour's batch sends) | §8a end to end: owner-only; 1,100 stores in Batches 1–6 with every exclusion counted; any batch may go (Batch 2 while Batch 1 still has stores waiting, then Batch 3 gets only what is left of the daily limit); the shared sender; signed statuses, Interested and Stop; every retry rule against the real database; Pause / Resume / Cancel / Duplicate; the daily limit and "send only N"; a failed message freeing its number (131026 and 131049 by webhook, 2026-12-25) while a delivered-then-failed one and a `network` failure still count, the room on `/quota` too (115/115 on 2026-12-25 against a local throwaway database; the same run on the code before: 111 passed, these 4 failed); a time for each batch on the real clock (Batch 1 goes by itself, and Batch 3, due too, goes with it while the by-hand Batch 2 waits for Send now), the batch order shown before creating, editing a time, a time zone change and the retry batch's time; not on Broadcasts or the Failed list, and on History with its campaign, whose Cancel there is refused |
| `backend/scripts/smoke-wacrm-campaign-header.mjs` | Running API started with S3 pointed at the script's own bucket stand-in (`S3_ENDPOINT=http://127.0.0.1:8792`, `S3_FORCE_PATH_STYLE=true`, `S3_BUCKET=smoke`) + migrated throwaway DB it also reads and writes (header of the script); 9 of the hour's batch sends, so a fresh API or before `smoke-wacrm-campaigns.mjs` | §8a's header file (2026-12-14): the first send uploads the picture and sends Meta's id; with Meta refusing every upload (500 #131000, as it did) Send now still works on Batch 1's id, checked with Meta first; 25 days on it uploads again, and Meta's refusal is a 502 `META_REFUSED` in plain words with the trace id, the store still waiting; a file Meta no longer has is uploaded again; a template's replaced picture is uploaded again. On the code before the fix 11 of its 26 checks failed, Batch 2 with the very message the owner saw |
| Regression | `smoke-whatsapp-marketing.mjs`, `smoke-whatsapp.mjs` | WhatsApp Messaging and the customer messages unchanged |

Like every smoke script here, these refuse the database `backend/.env` points at (the live
preprod database), and nothing leaves the machine. The scripts run their own stand-in for Meta's
Graph API (`WHATSAPP_API_BASE_URL`), and S3 points nowhere.

**No browser test exists** (CLAUDE.md §12.3). The screens were checked with `tsc`, lint, the
production build, and the gate checks: the HTTP status of every page, proxy 403/307, BFF CSRF
refusals, the error shape, and CSS isolation. Clicking through every screen is still a manual step
(§15).

## 15. Trying it by hand

1. Migrate a throwaway database and start the API against it, as in `smoke-wacrm.mjs`'s header, with
   `WHATSAPP_API_BASE_URL` pointing at a stand-in or with real Meta credentials.
2. Start the admin panel with `BACKEND_API_BASE_URL` pointing at that API. Sign in as the owner admin
   and open **WACRM** in the sidebar.
3. Post signed sample webhook deliveries with **`backend/scripts/wacrm-webhook-replay.mjs`**. It can
   send a text, a reply, an image, a reaction, a stop, a status or a template event, and it refuses
   a non-local API unless given `--allow-remote`.

What to check:
- the inbox (filters, reply, attachments, voice note, quick reply, template, reaction, assign);
- the AI auto-reply (the API needs `AUTOFILL_API_KEY`): in Settings → Inbox → AI auto-reply, try a
  few messages in **Try a message** ("Welcome to Kriva Skin & Hair Clinic" stays quiet, "how does this
  work?" gets an answer). Switch it on with no wait and a short gap, then replay a store's greeting:
  nothing goes back. Replay "how does this work?": about 10 seconds later the answer shows in the chat
  labelled **AI**, and the chat stays unread. Answer a store yourself, and the AI stays out of that chat
  for 24 hours;
- notifications;
- contacts (read-only) and notes;
- pipelines (drag a deal; New Pipeline's currency; a deal's Value in that currency, with no currency field; the close-date calendar; Manage Pipelines' currency change and its warning);
- broadcasts (draft, send, stop, retry);
- campaigns (§8a): Campaigns sits under Broadcasts; make one of a few stores with a batch size of 2 and
  see the split and the removed line; Send now on Batch 1 and leave the page; come back to the counts
  and Remaining; open a batch, filter Failed, retry, export the CSV; check the Batches step's list and Show stores, change a batch's time and Reschedule the rest; Pause,
  Resume, Cancel, Duplicate. A Broadcast made afterwards must not list the campaign's sends;
- templates (sync, lock);
- the dashboard (range tabs, New ▾).

Then confirm the access rules:
- an employee admin has no WACRM link and gets 403;
- the admin pages look the same after visiting WACRM.

## 16. Known limits and risks

- **Shared sender.** Without a separate marketing number, WACRM traffic counts against the customer
  number's quality rating.
- **Opt-out spill-over.** A store owner who types an English STOP is also opted out as a *customer*
  at every store, through the existing `applyOptOut`. This is documented, not changed.
- **One queue.** WACRM broadcasts and WhatsApp Messaging batches share one queue at about one
  message a second, so a big batch delays the other.
- **`updated_at` discipline.** A write that forgets `updated_at = now()` means a missed live update.
  The smoke test checks one event per kind of change.
- **Polling load.** Polling and the proxy's role check share the admin panel's limits. That is fine
  for a few owners, but worth watching.
- **Single replica.** WACRM polls and sends in-process (the backend must stay at one replica,
  CLAUDE.md §9).
- **No data import.** The old CRM app's conversations, tags, notes, deals and templates are not
  moved. WACRM starts empty apart from the stores, and a template sync brings the WABA's templates
  back. The plan's optional import script was not written. Retire the old app only once WACRM has
  been checked in production.
- **Campaigns' daily limit is our own count.** It counts our templates (WhatsApp Messaging,
  broadcasts, campaigns, the inbox), not the customer messages, which go from the customer sender.
  Failed messages are left out on our reading of Meta's "deliver" (§8a item 3); Meta doesn't name
  failures outright.
  Meta's real limit is per sender number and moves with its quality. Keep `WHATSAPP_DAILY_CAP` at or
  below the tier shown in WhatsApp Manager.
- **Campaign sends are serialised in-process** (a lock per campaign) and the batch times are kept by
  the in-process scheduler, so both rely on the single replica (CLAUDE.md §9). Each send also re-checks
  in the database, so a second send of the same stores finds them taken.
- **English only.** The CRM's other languages and its `NEXT_PUBLIC_APP_LOCALE` switch were not
  carried over. (The AI auto-reply still answers a store in its own language.)
- **The AI auto-reply can be wrong** (§6a). It may answer a store's bot it took for a person, or stay
  quiet for a real question. The prompt leans to quiet, a person still reads every chat (it stays
  unread), and the server refuses any reply with a price or a link. Its words are the model's within
  the nine facts; the live eval (`eval-wacrm-auto-reply.ts`) is the check after a prompt or model change.
- **Groq's free-tier limit** is about 6 judgements a minute, shared with the store autofill and the
  MailCRM classifier. A busy model hands the message back and tries again; a big burst is worked
  through within the 60-minute window, and anything older is never answered.
- **No AI, no auto-reply.** Without `AUTOFILL_API_KEY`, or while Groq is down for over an hour, stores
  get no automatic answer at all. The fixed text is never a fallback (client decision).

## 17. Later phases (sketch)

- **Phase 2: Automations and Flows.**
  - New migrations, with the engines ported to `pg`.
  - An in-process event emitter, fired after commit by the inbound handler, assignment, tagging
    and store creation.
  - Waits and time-based triggers on node-cron.
  - The CRM's `send_webhook` step is dropped.
  - Dashboard sections for automations and flows already exist, and return zeros until then.
  - The auto-reply (§6a) shipped ahead of this, as a setting with a wait: a fixed text from
    2026-12-03, an AI since 2026-12-15. Automations can take it over as a "no reply after N minutes"
    rule; keep its claims, so the two never both answer.
- **Phase 3: AI Agents.**
  - AI configuration from env, knowledge documents with full-text search (pgvector only if the
    server has it), and a usage log.
  - A flag-gated provider seam.
  - Auto-reply after commit, with a cap per conversation and a pause when a human takes over. The AI
    auto-reply (§6a, 2026-12-15) is a first, narrow version: one fixed fact sheet, no knowledge
    documents, the gap as its cap, and a 24-hour pause after a person's reply.

## 18. Licence

The CRM's code is MIT-licensed. Its licence is kept in `admin-panel/src/wacrm/LICENSE`, with
shadcn/ui's in `LICENSE-shadcn.md`.
