# WACRM — the WhatsApp CRM inside the admin panel

**Status:** Phase 1 built 2026-12-02 (branch `paypal`). Phases 2 and 3 are not started.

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
| Settings | **Removed:** WhatsApp credentials (they are env), Your profile, Login & security, Appearance, API keys. **Kept:** Overview, Templates, Quick replies, Inbox, Deals & currency, and Team members (a read-only list of the owner admins). Fields & tags was removed on 2026-12-03. Inbox gained the **auto-reply** on 2026-12-03 (§6a), and its "Reply time target" card became the auto-reply's wait the same day. Since 2026-12-04 the card sets the auto-reply's own wait (0051) and its gap (`reply_target_minutes`, also the dashboard's "late" line). |
| Auto-reply | **One fixed text, text only** (client, 2026-12-03, §6a): sent straight after a store's message (or after a wait, if one is set and nobody answers), unless we (a person or the auto-reply) wrote to it within the gap before (Settings → Inbox: no wait and a 5-minute gap by default). No daily limit since 2026-12-04. Keyword rules, menus and AI replies stay in Phases 2 and 3. |
| Dashboard | Until the first conversation, it shows a **"Get set up" checklist with two steps**: WhatsApp sending is set up, and a template is approved. The CRM's "Connect WhatsApp" became that read-only check, "Add contacts" is gone (contacts are the stores), and "Add another owner" was removed on 2026-12-02. |
| Pipeline currency | **Each pipeline has its own currency** (client, 2026-12-03, §9a), chosen when it is made and changeable in Manage Pipelines. Every deal in it is in that currency, so the deal form no longer asks. Settings' default currency is only what a new pipeline starts on. |
| Opted-out stores | **The Inbox may message them.** Broadcasts still skip them, using WhatsApp Messaging's exclusion rules. |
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
| Migrations | `backend/db/migrations/0048_wacrm.sql`; `0049_wacrm_auto_reply.sql` (§6a); `0050_wacrm_pipeline_currency.sql` (§9a); `0051_wacrm_auto_reply_now.sql` (§6a); `0054_wacrm_typed_numbers.sql` (§8) |
| API module | `backend/src/modules/wacrm/` (one `*.routes.ts` + `*.service.ts` per area, `wacrm-webhook.ts`, `stores.ts`) |
| Pure helpers (ported with their upstream tests) | `backend/src/lib/wacrm-*.ts` |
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
0054 adds typed numbers (§8): `wacrm_prospect` (one row per number: `phone` unique, digits with the
country code; `opted_out`, `invalid`, `interested`, `last_whatsapp_at`, `created_by`), and on
`whatsapp_message` a nullable `business_id`, a new `prospect_id`, and `ck_whatsapp_message_recipient`:
exactly one of the two is set.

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
| `last_reply_at` | every agent message that did not fail (send; a later failure recomputes it from agent messages only). **The auto-reply never sets it**: it means a *person* answered. |
| `last_auto_reply_at` | the last auto-reply's claim: when it was due (the store message it answered + the wait), not when it was sent, so its gap runs from store message to store message (§6a) |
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
- `GET /conversations?contactId=<store>` returns that store's one conversation, or an empty list.
  The deal form uses it to link a deal to the store's thread.

**Not in Phase 1:** the CRM's "Draft with AI" button and AI banner. They return with AI Agents.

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

The webhook sends no auto-reply itself: right after it stores a store's message it asks for an auto-reply pass, and the scheduler's sweep runs the same pass every 15 seconds (§6a).

## 6a. Auto-reply (client, 2026-12-03; its own wait and a gap since 2026-12-04)

**What it is.** In **Settings → Inbox → Auto-reply** the platform owner switches it on, writes one
message and sets two numbers:
- the **wait** (`auto_reply_delay_minutes`, 0051; 0–1440, **default 0**). At 0 the message goes to the
  store **straight after its message**, so it knows it was received. Above 0 it goes only if
  **nobody on the team replies within the wait**;
- the **gap** (`reply_target_minutes`; 1–1440, default 5). No auto-reply for a store message that
  came **within the gap of our last message**, a person's reply or the auto-reply itself. It is also
  the dashboard's "late" line (§11).

It is plain text: the store's own message opened WhatsApp's 24-hour window, so no template is needed,
and Meta does not charge for it. The owner still answers by hand.

The client's example (2026-12-04), with no wait and a 5-minute gap:

| Time | What happens | Auto-reply |
|---|---|---|
| 4:34 | the store says hi for the first time | **yes, at once** |
| 4:35–4:40 | a person answers, the two chat | none: a person wrote less than 5 minutes before each store message |
| 4:45 | the store writes again | **yes, at once**: the person's last message was 5 minutes before |
| 4:46 | the store writes again | none: the auto-reply was 1 minute before |
| 4:50 | the store writes again | **yes, at once**: 5 minutes after the message the last auto-reply answered |

How it got here:
- **2026-12-03, first version:** it went straight back, at most once a day per store.
- **2026-12-03, same day:** it waited for a person instead. The separate **"Reply time target"** card
  was removed and its minutes (`reply_target_minutes`) became the wait, still at most once a day.
- **2026-12-04:** two changes on the same day, merged together.
  - **0051** (client: "not 5 minutes, send directly after the message comes"): the wait is its own
    column again, at 0 by default, and the webhook asks for a pass at once.
  - The client's example above: **no daily limit**. The once-a-day rule became the gap, which uses
    `reply_target_minutes` and is edited in the same card.

Two consequences, both meant:
- A store message that comes within the gap of ours **never** gets an auto-reply, even if nobody
  answers it afterwards (4:46 above).
- A store nobody answers that keeps writing gets one every gap (plus the wait).

There is **no daily cap**, and two bots still can't answer each other for ever: another bot's instant
answer to ours always lands within the gap (≥ 1 minute) of it.

**When it is sent** (`backend/src/modules/wacrm/auto-reply.service.ts`). One pass decides, and two
things run it:
- **the webhook**, right after it has stored a store's message (`autoReplySoon`, through a dynamic
  import so the two modules don't load each other). With no wait that is the reply, a second or two
  after the message. The webhook never sends anything itself;
- **a sweep** in the scheduler, every **15 seconds** (`AUTO_REPLY_SWEEP_SECONDS`). It ends a wait (a
  5-minute wait sends between 5:00 and about 5:15), and it answers a message the webhook's pass
  missed, such as one that arrived during a restart.

The rule is the pure `autoReplyTiming`. All of these must hold:
- it is switched on, with a message, and the chat is not closed. Closing it during the wait is a
  person deciding it needs no reply. A store writing to a closed chat opens it again (§5), so with no
  wait the chat is never closed when the pass runs;
- the **trigger** exists: the first store message at least the gap after **our last message**.
  - "Our last message" is a **person's** reply (`last_reply_at`), or the last auto-reply's stamp
    (`last_auto_reply_at`, see the claim). A broadcast or a WhatsApp Messaging template is not a reply
    here.
  - Store messages are timed by Meta's clock (`wacrm_message.created_at`).
- the **wait** has passed since the trigger, and no person has answered since: a reply after the
  trigger is a newer "our last message", and the store's messages before it no longer count;
- the store's messages are recent. Only those from the last wait + **60 minutes** count
  (`AUTO_REPLY_MAX_LATE_MINUTES`), and the newest must be inside WhatsApp's 24 hours. A message Meta
  delivered late, or one that came while the API was down for long, gets no "we'll reply shortly" long
  afterwards;
- the newest message is not a Stop (`replyIntent`, the same words and button payload WhatsApp
  Messaging honours), and the store is not opted out or marked invalid.

`autoReplyTiming` answers one of:
- `due`;
- `wait`: the wait is not over;
- `recent`: no store message came at least the gap after ours;
- `answered`: we wrote at or after the store's newest message;
- `late`.

**The sweep's SQL** only narrows the chats and hands over each one's store messages. It applies the gap
to the newest message too, so chats that are merely recent can never fill its LIMIT and starve a due
one, and it uses `idx_wacrm_conversation_waiting` for the age filter.

**The claim.** One conditional `UPDATE` of `last_auto_reply_at` checks "not closed" and the gap against
the trigger again, just before the send. So a person's reply that lands between the read and the send
stops it, and two passes can never both send.
- **It stamps when the reply was DUE** (trigger + wait), not the moment it is sent. The gap is
  measured from store message to store message, so a pass a few seconds late can't turn
  4:45:00 → 4:50:00 into 4:45:05 → 4:50:00 and refuse the 4:50 message.
- **When it goes much later than due**, for example switched on for a message from half an hour ago,
  or after an outage, the stamp is the send time less `AUTO_REPLY_PROMPT_SECONDS` (60) instead. So the
  gap still runs from about when the store heard from us.
- **A pass asked for while one is running** does not start a second sender: the running pass goes round
  once more, so a message that arrived meanwhile is answered without waiting for the next tick.
- **A claim is never handed back.** When Meta refuses the send, it is logged and not tried again for
  that message, so a reply can never go out twice.

The 15 seconds, 60 minutes and 60 seconds are constants in that file, not settings.

**How it is sent.** From the marketing sender, through the inbox's own `recipientFor` and
`sendWhatsAppMessage`, so test mode (`WHATSAPP_TEST_TO`) and the country rules apply as for a typed
reply. Only `sent` and `failed` are logged, as `WACRM auto-reply` with the conversation: "not this
one" is most chats on most passes.

**Switching it on** answers every store whose messages from the last wait + 60 minutes are still
unanswered and outside the gap, within seconds with no wait. The same was true of the earlier
versions.

**What the owner sees.**
- The reply is stored as a **`bot` message** (`ai_generated` false). The chat shows it on the
  business side, labelled **Auto-reply**.
- It does **not** change the conversation's preview, unread count or `last_reply_at`. The store's own
  message stays on top, the chat stays unread, and the store stays in the dashboard's reply queue and
  out of the response-time figures until a person answers.
- It does count as an outgoing message in the dashboard's volume chart, and a failed one in the
  failed tile, like any other message.

**Settings API.** `PUT /settings` takes:
- `auto_reply_enabled` (boolean);
- `auto_reply_text` (trimmed, ≤ 1024 characters);
- `auto_reply_delay_minutes` (the wait, 0–1440; 0 = straight away);
- `reply_target_minutes` (the gap and the dashboard's "late" line, 1–1440).

Any of them can be sent alone; the card sends all four. Switching on with no stored text is a 400
("Write the auto-reply message before switching it on"), judged against the stored row by the database
check. The text is kept when the reply is switched off.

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
| Session | `GET /me`, `GET /health`, `GET /members`, `GET\|PUT /settings` (currency, reply target, auto-reply §6a) | wacrmRead / wacrmWrite |
| Live updates | `GET /events?since`, `POST /presence`; `GET /presence` | wacrmPoll; wacrmRead |
| Dashboard | `GET /dashboard?days&tz` (days 1, 7, 30, 90; each pipeline with its `currency`, and `kpis.dealsWonValues` per currency, §9a), `GET /dashboard/activity` | wacrmRead |
| Contacts | `GET /contacts?search&tagIds&page&pageSize`, `GET /contacts/:id` | wacrmRead |
| About a store | `GET\|POST\|DELETE /contacts/:id/tags`, `GET\|PUT /contacts/:id/custom-values` (no screen since 2026-12-03, §4a), `GET\|POST /contacts/:id/notes`, `DELETE /notes/:id` | wacrmRead / wacrmWrite |
| Catalogues | `GET\|POST /tags`, `PUT\|DELETE /tags/:id`; the same for `/custom-fields` (both with no screen since 2026-12-03, §4a); `GET\|POST /quick-replies`, `PATCH\|DELETE /quick-replies/:id` | wacrmRead / wacrmWrite |
| Inbox | `GET /conversations?contactId`, `POST /conversations` (find or create for a store), `GET\|PATCH /conversations/:id`, `POST /conversations/:id/read`, `GET /conversations/:id/messages?before`, `GET /conversations/:id/reactions` | wacrmRead / wacrmWrite |
| Sending | `POST /send` (text, media, template, interactive), `POST /react` | wacrmSend (60/min) |
| Notifications | `GET /notifications`, `POST /notifications/read` | wacrmRead / wacrmWrite |
| Media | `POST /uploads/sign`, `GET /media/*`, `GET /media/meta/:mediaId` | wacrmUpload (120/h) / wacrmRead |
| Pipelines | `GET\|POST /pipelines` (`currency`, ISO 4217, else the default), `PATCH\|DELETE /pipelines/:id` (a name and/or a `currency`; answers `deals_relabelled`, §9a), `GET\|POST\|PUT /pipelines/:id/stages`, `DELETE /stages/:id` (409 `STAGE_HAS_DEALS`), `GET /deals?pipelineId&contactId`, `POST /deals`, `PATCH\|DELETE /deals/:id` (a deal is in its pipeline's currency; a `currency` sent is ignored) | wacrmRead / wacrmWrite |
| Broadcasts | `GET /broadcasts`, `POST /broadcasts/audience` (`withStores`: the store list; `template_id`: the cost estimate, §8), `POST /broadcasts`, `GET /broadcasts/:id`, `GET /broadcasts/:id/recipients?status`, `POST /broadcasts/:id/send\|cancel\|retry-failed`, `DELETE /broadcasts/:id` | Sending, sending a draft and retrying share WhatsApp Messaging's `whatsappBatchCreate` (30/h). The rest use wacrmRead / wacrmWrite. |
| Templates | `GET /templates`; `POST /templates/sync`, `POST /templates`, `PATCH\|DELETE /templates/:id` | wacrmRead; wacrmTemplateWrite (30/h) |

Limits: wacrmRead 600/min, wacrmWrite 120/min, wacrmPoll 120/min.

## 13. Environment and Meta setup

**New variables** (backend `env.ts` and every `.env*.example`):

| Variable | Purpose |
|---|---|
| `WHATSAPP_WABA_ID` | The WhatsApp Business Account id. Blank makes the template manager read-only. |
| `WHATSAPP_APP_ID` (optional) | The Meta app id. Needed only for image, video and document template headers. |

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
2. Subscribe the webhook to **`messages`**, **`message_template_status_update`** and
   **`message_template_quality_update`**.
3. Set the bucket's **CORS** to allow, from the admin origin:
   - **PUT**, for attachments;
   - **GET**, for downloads. Without it, Download opens the file in a new tab instead.
4. **Recommended:** set a separate `WHATSAPP_MARKETING_PHONE_NUMBER_ID`. Without one, the WACRM
   inbox and broadcasts send from the customer number and share its quality rating.

## 14. Tests

| What | How to run | Proves |
|---|---|---|
| Unit (vitest + supertest), 9 files, 167 tests | `cd backend && npm test`: `wacrm-routes`, `wacrm-auto-reply`, `wacrm-broadcast`, `wacrm-libs`, `wacrm-template-*` (3), `whatsapp-wacrm-client`, `whatsapp-cost` | The owner-only matrix over every route; validation (including the auto-reply settings, and switching it on with no text as a plain 400; a pipeline's currency, and the deal re-scaling a currency change does, §9a); demo stores 404; protected templates; audience rules; the ported pure helpers with their upstream cases; the WhatsApp client additions; the cost (rates by country and category, GST, unpriced messages, delivered only, test mode, the SQL market case); the auto-reply's timing (`autoReplyTiming`, with the client's 4:34 / 4:45 / 4:46 / 4:50 example) and what one sweep does with each kind of chat (due, within the gap, answered, Stop, late, claim lost, Meta refusing) |
| `backend/scripts/smoke-wacrm.mjs` (145 checks; the 15 before the last 21 are the pipeline currency, the last 21 the auto-reply, which run on the real clock with a 1-minute gap, a little over a minute) | Running API + migrated throwaway DB (header of the script) | The end to end: 401/403, contacts = stores (named without " Owner" on /contacts, the dashboard, the activity feed and notifications), tags/notes/values, signed inbound (replay, stranger, customer sender), `?contactId`, `/events`, reply + forward-only statuses + plain failure reasons, reactions, owner-only photo, assignment notification, template sync + locks, broadcast exclusions / send / idempotency / failure / retry / funnel / cost (the Send step's estimate, nothing until delivered, the delivered message in the page and the list, none for a draft) / draft → send / no delete / the store tick list (`withStores`, `contactIds`, nothing ticked = nobody), pipeline + dashboard + activity, the pipeline currency (§9a: made in yen, an unknown code refused, an older form's currency ignored, the won value per currency with the default first, the pipeline card in the pipeline's currency, a change relabelling its deals with the amount kept and re-scaled for the yen, a rename keeping it, a moved deal taking the target's currency, the database refusing a mismatch), and the auto-reply (§6a, a 1-minute gap: no switching on without a message; a store's first message gets it within seconds from the WACRM sender, stored as `bot`, the chat still unread and in the reply queue; two messages at once plus a re-delivery send ONE; none when the store writes again within the minute of the auto-reply or of a person's reply; one each again once the minute has passed; none for a Stop, an opted-out store, a message delivered two hours late, or while switched off) |
| `backend/scripts/smoke-wacrm-webhook-db.ts` (38 checks) | `DATABASE_URL=<throwaway> npx tsx scripts/smoke-wacrm-webhook-db.ts` | The real webhook SQL of all three consumers together: attribution, the buffer, reopening, media kinds, template events, and that WhatsApp Messaging still records the same reply |
| `npm run test:wacrm-events` (17) | Repo root | The poller's de-duplication |
| `npm run test:wacrm-dates` (22) | Repo root, run in New York time | The deal date helpers (`lib/date-only.ts`): the local day kept where a UTC parse gives the day before, impossible dates refused, the calendar's six-week grid across a daylight-saving change |
| `npm run check:wacrm` | Repo root | No Supabase, no stray `/api/` fetch, no un-prefixed link |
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
- the auto-reply: switch it on in Settings → Inbox with no wait and a short gap, then replay a text
  from a store; within seconds the reply shows in the chat labelled **Auto-reply**, and the chat stays
  unread. Replay another text at once, or after answering it yourself, and nothing is sent; replay one
  after the gap, and it is sent again. With a wait set, it comes only after the wait, and not at all if
  you answer first;
- notifications;
- contacts (read-only) and notes;
- pipelines (drag a deal; New Pipeline's currency; a deal's Value in that currency, with no currency field; the close-date calendar; Manage Pipelines' currency change and its warning);
- broadcasts (draft, send, stop, retry);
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
- **English only.** The CRM's other languages and its `NEXT_PUBLIC_APP_LOCALE` switch were not
  carried over.

## 17. Later phases (sketch)

- **Phase 2: Automations and Flows.**
  - New migrations, with the engines ported to `pg`.
  - An in-process event emitter, fired after commit by the inbound handler, assignment, tagging
    and store creation.
  - Waits and time-based triggers on node-cron.
  - The CRM's `send_webhook` step is dropped.
  - Dashboard sections for automations and flows already exist, and return zeros until then.
  - The fixed auto-reply (§6a) shipped ahead of this, as a setting with a wait. Automations can take
    it over as a "no reply after N minutes" rule; keep its claim, so the two never both answer.
- **Phase 3: AI Agents.**
  - AI configuration from env, knowledge documents with full-text search (pgvector only if the
    server has it), and a usage log.
  - A flag-gated provider seam.
  - Auto-reply after commit, with a cap per conversation and a pause when a human takes over.

## 18. Licence

The CRM's code is MIT-licensed. Its licence is kept in `admin-panel/src/wacrm/LICENSE`, with
shadcn/ui's in `LICENSE-shadcn.md`.
