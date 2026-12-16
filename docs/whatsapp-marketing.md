# WhatsApp Messaging (platform owner → stores)

> Built 2026-12-01. Lives in the admin panel under **Platform → WhatsApp Messaging**, for the
> platform owner only. It sends whenever the Meta credentials are set (`WHATSAPP_ACCESS_TOKEN` + a
> phone number ID). It does **not** depend on `WHATSAPP_ENABLED`, which only switches the customer
> messages (client, 2026-12-01; see [The switch](#the-switch-whatsapp_enabled-is-not-it)).
>
> **Hidden from the sidebar since 2026-12-03** (client request). The menu item is commented out in
> `admin-panel/src/components/Sidebar.tsx`, along with `whatsappActive`. Everything else is kept:
> the `/whatsapp` pages, the BFF, the API and the background sender. The pages still open if
> someone types `/whatsapp`, and the layout still fetches the failed-count badge number. To bring
> it back, uncomment the item and `whatsappActive`.

The platform owner sends **approved Meta WhatsApp templates to stores** (the businesses on
TejoTime), for example to announce a store's booking page or follow up on sign-ups. They pick a
template, filter and tick stores, send themselves a test, and send. The messages go out in the
background, about one a second, and every message is followed through to a reply on Meta's webhook.

This is separate from the three messages **customers** get (booking confirmation, reminder, review
request: [whatsapp-india.md](whatsapp-india.md)). The two features share one Meta integration:
- the same Graph API client (`backend/src/integrations/whatsapp.ts`);
- the same access token;
- the same webhook (`/api/v1/webhooks/whatsapp`) and its signature check.

They use separate tables and separate opt-out flags, and customer messages are unchanged.

## Who can use it

**The platform owner only** (`admins.role = 'owner'`).

| Layer | An employee admin | A store owner or staff |
|---|---|---|
| Sidebar item (below Team) | hidden | not in this app |
| `/whatsapp` and `/whatsapp/batches/[id]` pages, including client-side navigations | **403** | — |
| Every `/api/v1/admin/whatsapp/*` endpoint | **403** `FORBIDDEN` (`requireOwner`) | 401 (their token is not an admin token) |
| The admin panel's proxy, `/api/whatsapp/*` | 403, passed through from the API | 401 without a session |
| The WhatsApp card on a store's Overview | not shown, never fetched | — |

The API is the gate for the data; hiding the UI is presentation.

**Why the page's 403 comes from `admin-panel/src/proxy.ts`.** The page also calls `notFound()` for
a non-owner, as Team, Inquiries and Billing do. But `(protected)/loading.tsx` streams the shell
first, so by the time a page could refuse, its status (200) has already gone out. Those other
pages therefore answer a **200** "not found" page.
- The proxy runs before anything streams. For `/whatsapp*` page requests only, it asks the backend
  (`/admin/me`) for the role, because the JWT carries none, and answers 403 to anyone but the owner.
- If that lookup fails (backend down, expired token), the request goes through, and `notFound()`
  plus the API's 403s still hold.

## Templates

Templates are **defined in code**, in `backend/src/config/whatsapp-templates.ts`. To add one:

1. Get it approved in Meta WhatsApp Manager.
2. Add an entry to `WHATSAPP_TEMPLATES`.
3. Run `npm test`. `whatsapp-templates.test.ts` checks every entry: its `{{n}}` must match its
   variables, its buttons must be well formed, and so on.

Nothing else needs changing. The Templates and Send tabs read the list from the API.

| Field | Meaning |
|---|---|
| `name` | the **exact** approved Meta name (lowercase, digits, `_`) |
| `label` | what the admin panel calls it |
| `language` | `gu`, `en` or `hi`: the exact approved language |
| `category` | `marketing` or `utility` |
| `bodyPreview` | the approved body, with `{{1}}..{{n}}` |
| `variables` | `variables[n-1]` fills `{{n}}`; see the sources below |
| `headerMedia` | optional `{ type: 'image' \| 'video', url }`; a public https URL that Meta fetches on every send |
| `footer` | optional fixed footer |
| `buttons` | in the approved order: `{ type: 'url', text, url }` and/or `{ type: 'quick_reply', text, payload: 'WA_INTERESTED' \| 'WA_STOP' }` |
| `rateInr` | optional price per message, when it differs from the default |

**Variable sources.** Every value is per store and never blank, because Meta refuses an empty
variable:

| Source | Value | When blank |
|---|---|---|
| `store.name` | the store's name | "there" |
| `store.area` | the area | the city, then "your area" |
| `store.city` | the city | "your city" |
| `store.category` | the category | "business" |
| `store.pageUrl` | the store's page: `<PUBLIC_WEB_URL>/<store phone>?src=wa_<template>` | — |
| `store.phone` | the number the message goes to, e.g. `+91 98765 43210` | — |
| `send.date` | the day "Send" (or "Send test") was pressed, on the store's clock, e.g. "Dec 1" | — |
| `send.time` | the time it was pressed, on the store's clock, e.g. "1:15 PM" | — |

`send.date` and `send.time` are the same for every store in a batch: the moment the batch was
created, not when each message leaves the queue. They exist for templates written around a date
and time, such as the booking confirmation below.

**Buttons.**
- **A URL button** whose approved URL ends in `{{1}}` (approve it as `https://www.tejotime.com/{{1}}`)
  is sent the store's page path, `<store phone>?src=wa_<template>`. A static URL button is sent
  no parameter.
- **A quick reply** is sent its payload. That is what the webhook reads, whatever language the
  button's label is in.

**What the config holds today (2026-12-01): the approved booking confirmation, for testing only.**
- **Why it's there.** No marketing template is approved yet, so the client asked for the one
  approved template, the CUSTOMER booking confirmation
  ([whatsapp-india.md](whatsapp-india.md)), to be listed while the app is in testing.
- **The entry:**
  - `booking_cofirm` (the approved name, typo included);
  - `en`, `utility`, five body variables, no buttons;
  - mapped as `store.name`, `store.name`, `send.date`, `send.time`, `store.pageUrl`.
- **Meta accepts this exact shape.** Preprod's own log shows it accepting the name, language and
  five values from 2026-11-19. Before the rename to `booking_cofirm`, every send failed with 132001.
- **The body text** is the SMS sample it was approved from (`lib/sms-copy.ts`). The template list
  could not be read from Meta, because the system-user token may not look up its WhatsApp Business
  Account. Only the preview uses this text; check the exact wording in WhatsApp Manager if the
  preview must match it to the letter.
- **What a store would read:** "TejoTime: Hi Sharp Cuts, your appointment at Sharp Cuts is
  confirmed for Dec 1 at 1:15 PM. Manage your booking: https://www.tejotime.com/91…?src=wa_booking_cofirm
  Reply STOP to opt out." That is a fake appointment, so **never send it to real stores**. Its
  label in the panel says "testing only".
- **When a marketing template is approved,** replace this entry with it. The file keeps the
  `tejotime_store_intro` shape in a comment, to copy: a website button plus the Interested / Stop
  quick replies.

**Store links use the phone, not the slug.** A store's public page is `/<phone_full>`; the web app
has no `/<slug>` route (`business.service.ts`). So every link is
`https://www.tejotime.com/<phone_full>?src=wa_<template name>`. The store page ignores query keys
it doesn't know (`open-intent.ts`).
- `?src=` is in every link for click tracking, but nothing records it yet. An analytics tool, or a
  later change to the store page, can read it.
- The URL button's domain is fixed in the approved template. On preprod, the URL button still
  points at the production domain; the body's `store.pageUrl` uses the server's own
  `PUBLIC_WEB_URL`.

## Sending (the Send messages tab)

**1. Choose a template.** A dropdown of the templates, with a WhatsApp-style phone preview filled
with a sample store.

**2. Select stores.** The table lists every store with its category, area, city, the number its
messages go to, its status, and its last WhatsApp message (date and status).
- **Filters** combine (AND) and run **on the server** (`store-filters.ts`):
  - search by name or phone;
  - country: the store's own, as its calling code (`business.country_code`), shown by name, e.g.
    "India (+91)". +1 reads as the United States, though Canada shares it. A store whose WhatsApp
    number is from elsewhere still counts as its own country.
  - city, area, category;
  - active or inactive;
  - created between two dates (calendar days in `DEFAULT_TIMEZONE`);
  - never messaged, or not messaged in the last X days;
  - already got the chosen template (include or exclude);
  - last message status: sent, delivered, read, replied or failed.
- **"Messaged" means any attempt, failures included**, but not a message that was cancelled or
  skipped before it went out. "Got this template" means sent, delivered, read or replied.
- **Ticking.**
  - A row checkbox ticks that store.
  - The header checkbox ticks the rows on screen.
  - **"Select all N matching"** selects every store matching the filters. That is re-run on the
    server at send time, not just the rows the browser holds, minus any rows unticked afterwards.
- **Left out automatically, and counted**, e.g. "4 excluded (1 opted out, 1 invalid, …)":

  | Reason | When |
  |---|---|
  | demo store | one of the nine homepage demo stores, or `/demo-store` |
  | opted out | the store replied Stop, or Meta reported 131050 |
  | invalid | the owner marked the number invalid, or the number isn't a phone number (8–15 digits; +91 must be 10 digits after 91) |
  | not a WhatsApp country | outside `WHATSAPP_COUNTRY_CODES`, e.g. a US store |
  | duplicate | another selected store has the same number; the **oldest** store keeps it |

**3. Review & send.**
- **Preview.** The preview is filled with the **first selected store's real data**.
- **Summary.** It shows the template, the recipient count and the **estimated cost**: recipients ×
  ₹0.8631 (`WHATSAPP_COST.defaultRateInr`, or the template's `rateInr`) + 18% GST.
- **Send test to my number.** Sends the template, filled with the first store's data, to the
  signed-in admin's own mobile (`admins.mobile`). It is not logged as a batch.
- **7-day warning.** If any selected store got this template in the last 7 days (sent, delivered,
  read or replied, or still queued), a warning names them, and **Exclude them** unticks them in
  one click.
- **Send.** A confirmation dialog, then the batch is created and a live progress bar (sent /
  failed / remaining) polls every 2 seconds.
  - The sending happens **on the server**, so leaving the page changes nothing.
  - **Stop sending** cancels whatever is still queued.
- **Idempotent.** The browser sends a `requestId` with each confirmed send, so a double click or a
  retried request returns the same batch.

Numbers are digits with the country code (`91XXXXXXXXXX`), as Meta takes them.

## The background sender

`backend/src/modules/whatsapp-marketing/marketing-worker.ts` is an in-process loop started by
`server.ts`, like the cron jobs. It relies on the backend being **one replica** (CLAUDE.md §9).

- **One message at a time.** It claims the oldest queued message of a sending batch
  (`for update skip locked`), and waits `WHATSAPP_MARKETING_SEND_INTERVAL_MS` (default 1000 ms)
  between sends. It idles 5 s when there is nothing to do, and wakes at once when a batch is
  created.
- **Checks at its turn.** It re-reads the store just before sending, so a Stop or a "Mark invalid"
  made after the batch was created wins: the message is `skipped`.
- **What is sent.** The components rendered when the batch was created, so the store gets exactly
  what Review previewed, even if the config changed in between.
- **Never twice.** A request that throws, or a server that stops mid-send, may already have reached
  Meta. Those messages are failed (`network`, or `interrupted` on the next start), not resent; the
  owner can retry them. Only Meta's explicit throttling errors (130429, 131056) put a message back
  in the queue, up to 3 tries with a 30 s pause, because those were certainly not delivered.
- **Not set up.** If the token or phone number ID is missing, the queue is left alone. The batch
  shows "Waiting: WhatsApp isn't set up on this server", and new sends are refused with 409
  `WHATSAPP_DISABLED`. `WHATSAPP_ENABLED` plays no part in this (next section).
- **Test numbers stay apart.** A batch records the `WHATSAPP_TEST_TO` it was created under
  (`whatsapp_batch.test_to`), and only a server with the same setting sends it. A laptop in test
  mode pointed at a shared database therefore never picks up a real batch and diverts it to its
  test number. The History tab shows such a batch as "Waiting: … a different WHATSAPP_TEST_TO".

## History and Failed messages

**History.** One row per batch: date, template, who sent it, recipients, then
**Sent · Delivered · Read · Replied · Failed**.
- The first four are a funnel: a read message was also delivered and sent, so each count includes
  the ones after it.
- Filters: template, date and status (sending, completed, stopped, with failures).
- Export CSV.
- A row opens the batch: a row per store with ✓ sent, ✓✓ delivered, blue ✓✓ read, replied or
  failed, the time, the error reason and the reply text. It has its own CSV export.

**WACRM broadcasts in History** (since 2026-12-02, [wacrm.md](wacrm.md) §8). The admin panel's
WhatsApp CRM sends its broadcasts as batches here (`whatsapp_batch.source = 'wacrm'`, migration
0048), through the same background sender, exclusions and webhook. History lists them too:
- **Name:** under the broadcast's name, with a **WACRM** badge.
- **Opening one:** the row opens the broadcast's WACRM page (`/wacrm/broadcasts/:id`, a full page
  load).
- **CSV:** the label is `<name> (WACRM)`.
- **Left out:** WACRM drafts and scheduled broadcasts. They have sent nothing and have no message
  rows, so they are not history.

**WACRM campaign sends in History** (since 2026-12-11, [wacrm.md](wacrm.md) §8a). Each send of a
WACRM campaign's batch is a batch here too (`source = 'wacrm_campaign'`, with `campaign_id`, migration
0058):
- **Name:** `<campaign> · Batch N` (or `· Retry`), with the **WACRM** badge.
- **Opening one:** the row opens the campaign (`/wacrm/campaigns/:campaignId`).
- **Cancel:** this page refuses to cancel one (409 `CAMPAIGN_SEND`). It would leave the campaign's
  stores marked sent and out of the campaign; the campaign's own Pause or Cancel puts them back in
  line.
- **Failed list:** campaign failures stay off it and are retried from the campaign, like a
  broadcast's.

**Failed messages.** Every failed message not yet dealt with, from **both** sources: the send
call's own error and a later webhook "failed". Each row has the store, phone, template, date,
Meta's code and a plain-English reason (`backend/src/lib/whatsapp-errors.ts`).

The list, its red badge and **Retry selected** cover **WhatsApp Messaging's own batches only**
(`source = 'messaging'`). A WACRM broadcast's failures are retried from its WACRM page ("Retry
failed"), because this page's retry only knows the templates in code. It treats any other template
as removed and closes the row unsent, so WACRM rows are kept off this list.

| Code | Reason shown |
|---|---|
| 131026, 133010 | not on WhatsApp / not registered |
| 100, 131008, 131009, 132000, 132012 | a number or template value the template doesn't accept |
| 132001 | template not found (name or language) |
| 132015, 132016 | template paused / disabled by Meta |
| 130429, 131056, 131048 | rate or spam limits |
| 131049 | Meta held back a marketing message (per-person limit) |
| 131050 | the store turned our marketing off (also marks it opted out) |
| 131042 | payment problem on the WhatsApp Business account |
| 190 | access token expired |
| `network`, `interrupted` | ours: may have reached Meta, so not resent |
| `opted_out`, `invalid` | ours, `skipped`: the store changed between "Send" and its turn in the queue |
| `other_country`, `duplicate`, `demo` | ours, `skipped` by a WACRM "Retry failed": the store's number no longer qualifies ([wacrm.md](wacrm.md) §8) |

Actions:
- **Retry selected.** Makes a new batch per template, marked as a retry. It sends to each store's
  **current** number, after the same exclusions as any send, and closes the old rows.
- **Mark number invalid.** The store is never messaged again until it gets a new WhatsApp number,
  and its open failures close.
- **Edit WhatsApp number.** Sets a marketing-only number (`business.whatsapp_phone`, below). A
  link to the store's settings sits beside it.
- **Export CSV.**

The **red badge** on the sidebar item counts open failures (failed and not yet retried or marked
invalid). It is cached for a minute, because failures also arrive on the webhook.

**Why a separate WhatsApp number.** A store's own number is its web address and is locked once set
(409 `PHONE_LOCKED`), because it is printed in every QR code. A wrong or non-WhatsApp number is
fixed with an override that only marketing uses. Clearing it goes back to the store's own number,
and setting or clearing it resets "invalid", which was about the old number.

## The store's Overview card

Each store's admin Overview has a small **WhatsApp** card, shown to the platform owner only:
- where its messages go (and the override, if any);
- its flags: opted out, invalid, interested;
- its last 5 messages, with status, reason and reply;
- **Edit WhatsApp number** and **Mark number invalid / valid**.

## Webhook

The existing endpoint and signature check (see [whatsapp-india.md](whatsapp-india.md#webhook-delivery-and-stop)).
Every status and every message is handed to three consumers, each in its own try, so a failure on
one never skips another:
- the customer side;
- `modules/whatsapp-marketing/marketing-webhook.ts`;
- since 2026-12-02, WACRM's `modules/wacrm/wacrm-webhook.ts` ([wacrm.md](wacrm.md) §6).

Meta's ids are unique, so a status updates a `notification` row, a `whatsapp_message` row or a
`wacrm_message` row, never two. A WACRM broadcast's messages are `whatsapp_message` rows, so their
statuses and replies are handled here exactly like WhatsApp Messaging's.

**Statuses**, matched on `whatsapp_message.wamid`. They only move forward, and each timestamp is
set once, from Meta's own `timestamp`:

| Meta status | Row becomes | Only if the row is |
|---|---|---|
| `sent` | `sent` | queued / sending |
| `delivered` | `delivered` | queued / sending / sent, never failed |
| `read` | `read` (also sets `delivered_at`) | not yet read / replied, never failed |
| `failed` | `failed`, with `error_code` + details | anything but replied |

**Replies** (button taps and typed text):
- **Which message.** A reply that names a message (`context.id`, which every button tap does)
  answers that message. If the id isn't one of ours, nothing is recorded (it was a reply to a
  booking message). Typed text with no context is matched to the latest marketing message to that
  number in the last 30 days.
- **Stop.** The `WA_STOP` payload, or typed Stop words: the customer STOP list (stop, unsubscribe,
  cancel, end, quit, stop promotions, …) plus **બંધ કરો** and **बंद करो**.
  - It sets `business.whatsapp_opted_out` on every store messaged on that number, whether or not
    a message was matched.
  - The message becomes `replied`, with the text.
  - The Gujarati and Hindi words are marketing-only: the customer STOP rule is unchanged. An
    English STOP still also opts customers with that number out, exactly as before.
- **Interested.** The `WA_INTERESTED` payload, or interested, yes, **રસ છે**, હા, रुचि है, हाँ.
  WACRM's two-button Yes / No template (2026-12-16) adds the payloads `INTERESTED` and `NOT_INTERESTED` (a No
  opts the store out) and the labels "हाँ, रुचि है" / "नहीं, धन्यवाद"; see [wacrm.md](wacrm.md) §6a.
  The message becomes `replied` and the store gets `whatsapp_interested = true`. Typed words need
  a matched marketing message, so a customer's "yes" to a booking never flags a store.
- **Anything else** on a matched message is kept as `reply_text`: appended, not overwritten, and a
  re-delivered webhook is not appended twice.

Nothing is sent back. `whatsapp_opted_out` is never cleared by the code: only the store asking to
hear from us again justifies sending more, so that is a manual database change.

## Data (migration 0047)

`backend/db/migrations/0047_whatsapp_marketing.sql`, re-runnable. The spec's plural table names
became singular, like every other table here, and `store_id` is `business_id`.

**`business` gains five columns:**

| Column | |
|---|---|
| `whatsapp_phone` | digits; a marketing-only override of `phone_full` |
| `whatsapp_opted_out` | the store replied Stop (or Meta 131050) |
| `whatsapp_invalid` | marked invalid by the owner |
| `whatsapp_interested` | the store replied Interested |
| `last_whatsapp_at` | when we last sent it a marketing message |

**`whatsapp_batch`:** `id`, `template_name`, `created_by` (→ admins), `filters_used` (jsonb),
`total`, `status` (sending / completed / cancelled), `retry_of`, `request_id` (unique: the
idempotency key), `test_to`, `created_at`, `finished_at`.

Migration 0048 ([wacrm.md](wacrm.md) §3) adds WACRM's broadcast columns:
- `source` (`messaging`, the default, or `wacrm`; since 0058 also `wacrm_campaign`, with a nullable
  `campaign_id`, [wacrm.md](wacrm.md) §8a);
- `name`, `template_id`, `template_language`, `template_variables`, `header_media_key` and
  `scheduled_at`;
- the statuses `draft` and `scheduled`.

**A draft or scheduled batch has no `whatsapp_message` rows.** A batch becomes `sending` in the same
transaction that inserts them; otherwise the sender would complete it as empty.

**`whatsapp_message`:**
- `id`, `batch_id`, `business_id`, `phone`, `template_name`, `language`;
- `prospect_id`: since 0054, a WACRM broadcast's typed number ([wacrm.md](wacrm.md) §8). Such a row
  has no `business_id` (`ck_whatsapp_message_recipient`: exactly one is set). The sender re-checks
  and updates `wacrm_prospect` for it instead of `business`; a Stop or Meta's "stopped marketing"
  opts the prospect out. A batch's per-store table shows it as "Typed number";
- `components` (exactly what is sent), `wamid` (unique);
- `status`: queued / sending / sent / delivered / read / replied / failed / skipped / cancelled;
- `attempts`, `error_code`, `error_message`, `reply_text`;
- `sent_at`, `delivered_at`, `read_at`, `failed_at`, `replied_at`;
- `resolved_at` (a failure dealt with), `created_at`.

## API

All under `/api/v1/admin/whatsapp`, behind the admin JWT **and** `requireOwner`. The admin panel
reaches them through one BFF proxy, `admin-panel/src/app/api/whatsapp/[...path]/route.ts`, which
only forwards plain path segments to `/admin/whatsapp/*`.

| Method + path | |
|---|---|
| `GET /templates` | the config, each with a sample preview, plus `settings` (enabled, test mode, rates) |
| `GET /templates/:name/preview?businessId=` | one template filled with one store |
| `GET /stores?<filters>` | step 2's table: every matching store with its exclusion reason, counts, filter options |
| `POST /audience` | `{ templateName, filters, selection }` → recipients, exclusions, 7-day list, first-store preview, cost |
| `POST /test` | `{ templateName, businessId? }` → sent to the admin's own mobile (20/hour) |
| `POST /batches` | `{ templateName, filters, selection, requestId? }` → 201 batch (30/hour) |
| `GET /batches?template&from&to&status`, `GET /batches/:id`, `GET /batches/:id/messages?status` | history, progress, per-store rows. Each batch carries `source` (`messaging` \| `wacrm` \| `wacrm_campaign`), `name` (a WACRM broadcast's name or `<campaign> · Batch N`, else null) and `campaignId` (a campaign send's campaign, else null); drafts and scheduled WACRM broadcasts are not listed |
| `POST /batches/:id/cancel` | stop a sending batch; 409 `CAMPAIGN_SEND` for a WACRM campaign's send (stopped from the campaign) |
| `GET /failed?template&from&to`, `GET /failed/count`, `POST /failed/retry` | the Failed tab and its badge; `source = 'messaging'` batches only |
| `GET /businesses/:id/messages` | the Overview card |
| `PUT /stores/:id/invalid`, `PUT /stores/:id/whatsapp-phone` | mark invalid / valid; set or clear the WhatsApp number |

`selection` is either `{ mode: 'all', excludeIds }` (every store matching `filters`, minus
`excludeIds`) or `{ mode: 'ids', ids }`.

Errors:
- 409 `WHATSAPP_DISABLED`: sending is off;
- 409 `EMPTY_AUDIENCE`: nobody left to message;
- 409 `TOO_MANY_STORES`: more than 5,000 match;
- 422 `WHATSAPP_SEND_FAILED`: a refused test, with the plain reason.

## Environment

### The switch: `WHATSAPP_ENABLED` is not it

The client decided on 2026-12-01 that WhatsApp Messaging must not depend on `WHATSAPP_ENABLED`.
- **What the flag controls.** `WHATSAPP_ENABLED` switches the **customer** messages: the booking
  confirmation, reminder and review request ([whatsapp-india.md](whatsapp-india.md)). Those fire on
  their own from bookings and checkouts, so they need a switch.
- **Why marketing doesn't need it.** WhatsApp Messaging only ever sends when the platform owner
  presses Send, so it needs only the credentials (`marketingSendingReady()` in
  `integrations/whatsapp.ts`).
- **What follows.** Marketing can be tested while customer messages stay off, and turning customer
  messages off never stops a batch.
- **What still applies.** `WHATSAPP_TEST_TO` and `WHATSAPP_COUNTRY_CODES`.
- **To stop marketing sends on a server,** blank its `WHATSAPP_ACCESS_TOKEN`.

Proven both ways with `WHATSAPP_ENABLED=false` on one API:
- `smoke-whatsapp-marketing.mjs` sent and completed its batches (73/73);
- `smoke-whatsapp.mjs --expect-disabled` confirmed a customer booking reached Meta with nothing (8/8).

### Variables

The rest of [whatsapp-india.md](whatsapp-india.md#environment) is shared: the token, the phone
number ID, `WHATSAPP_TEST_TO`, `WHATSAPP_COUNTRY_CODES`, the app secret and the webhook token.
There are two new variables:

| Variable | Default | |
|---|---|---|
| `WHATSAPP_MARKETING_PHONE_NUMBER_ID` | blank → `WHATSAPP_PHONE_NUMBER_ID` | an optional second sender number in the same WhatsApp Business account. Keeps marketing from weighing on the quality rating of the number customers' booking messages come from. Same token, same webhook. |
| `WHATSAPP_MARKETING_SEND_INTERVAL_MS` | `1000` | the gap between two sends (min 50; only the smoke test lowers it) |

`WHATSAPP_TEST_TO` applies here too: with it set, **every** marketing message, test or batch, goes
to that number, and the page says so in a banner.

## Going live

1. **Meta.** Get the real template(s) approved in WhatsApp Manager. Approve URL buttons as
   `https://www.tejotime.com/{{1}}`, and quick replies as "Interested" / "Stop" (or their
   Gujarati/Hindi labels). Optionally add a second phone number for marketing and note its Phone
   number ID.
2. **Code.** In `backend/src/config/whatsapp-templates.ts`, replace the testing-only
   `booking_cofirm` entry with the approved marketing template(s), then run `npm test`. The
   commented `tejotime_store_intro` block shows the shape with buttons.
3. **Deploy** the backend with migration 0047 (the Coolify pre-deploy step runs it), then the admin
   panel.
4. **Env.** Optionally set `WHATSAPP_MARKETING_PHONE_NUMBER_ID`. The webhook needs no change: it is
   already subscribed to `messages`, which carries statuses and replies for every number in the
   account.
5. **Test on preprod.** With the credentials set and `WHATSAPP_TEST_TO=<your +91 number>`
   (`WHATSAPP_ENABLED` can stay off):
   - use **Send test to my number**;
   - send a small batch, and check the statuses move to delivered / read;
   - tap Interested and Stop on the phone, and check the store card.
6. **Production.** `WHATSAPP_TEST_TO` blank. Batches created on preprod in test mode are never
   picked up by a server without that test number.

## Tests

`cd backend && npm test`:
- **`whatsapp-templates.test.ts`**:
  - the shipped config has no problems, and each kind of mistake is named;
  - `renderTemplate` builds the exact Meta components: header, body, a dynamic URL suffix
    `<phone>?src=wa_<name>`, quick-reply payloads;
  - stand-ins, and the static-URL case;
  - store links, recipient numbers, number checks, and the cost.
- **`whatsapp-marketing-filters.test.ts`**:
  - the filter schema (query and body shapes) and the SQL for every filter;
  - the plain-English error reasons.
- **`whatsapp-marketing-routes.test.ts`**, the real admin router:
  - 401 without an admin token or with a store owner's token;
  - **403 for an employee on every route**, before any data is read;
  - 409 while sending is off, and for an empty audience;
  - the audience: exclusions counted, the oldest store keeping a shared number;
  - the test send going to the admin's mobile from the marketing number;
  - the plain reason on a refused test;
  - number validation.
- **`whatsapp.test.ts`**: `sendWhatsAppTemplate`, i.e. the language, components and marketing
  number, the customer number unchanged, `WHATSAPP_TEST_TO`, the country list, the flag off,
  Meta's code and details, and a network error. The existing customer-sender tests are unchanged.
- **`whatsapp-webhook.test.ts`**:
  - marketing statuses (forward only, Meta's timestamp) and failures (131050 opts out);
  - Interested by payload;
  - Stop in Gujarati (store only, customers untouched) and by payload;
  - English STOP still opting the customer out;
  - typed replies matched by number, and a reply to a booking message not pinned on marketing.
  - The existing customer assertions now filter to the customer statements.

**End to end: `backend/scripts/smoke-whatsapp-marketing.mjs`.**
- **Setup.** A running API and a migrated, seeded throwaway database, which the script also reads.
  It refuses `backend/.env`'s database. Like `smoke-whatsapp.mjs`, it runs its own stand-in for
  Meta's Graph API on port 8790. The header has the exact commands.
- **What it does.** It creates an employee admin and seven stores in a city unique to the run, so
  it is re-runnable.
- **What it proves.** Owner-only access, filters, select-all, every exclusion, the test send, a
  throttled background batch with the right components, idempotency, send-time and webhook
  failures in plain words, forward-only statuses, Interested, a Gujarati Stop, retry to an edited
  number, mark invalid, the store card and history.
- **Regression.** Run `smoke-whatsapp.mjs` against the same API afterwards: customer messages
  unchanged. That script still expects the template names `booking_confirmed` and
  `review_request`, but the env defaults are now the client's approved names (`booking_cofirm`,
  `review`, changed in `affcb9f`). So start that API with
  `WHATSAPP_TEMPLATE_BOOKING_CONFIRMED=booking_confirmed WHATSAPP_TEMPLATE_APPOINTMENT_REMINDER=appointment_reminder WHATSAPP_TEMPLATE_REVIEW_REQUEST=review_request`,
  or two of its checks fail on the name alone.

**Last run: 2026-12-01**, on a throwaway database on local Postgres 18 (migrate + seed):
- `npm test`: 59 files, **824 passed**, 0 failed.
- `smoke-whatsapp-marketing.mjs`: **70 passed, 0 failed**, three times against the same database
  (re-runnable), the last after an API restart. Rerun with `booking_cofirm` configured: **71
  passed, 0 failed**.
  - The script now sends whichever template is configured (`SMOKE_WA_TEMPLATE` to pick one) and
    checks the values against that template's own variables and buttons.
  - `whatsapp-marketing-routes.test.ts` uses its own template list (a mock), so neither changes
    when the shipped config does.
- `smoke-whatsapp.mjs` (customer messages, same API, with the template names above): **36 passed,
  0 failed**.
- **Migration 0047** was applied by `npm run migrate`, then applied again by hand without error
  (re-runnable).
- **The background sender, against real SQL:**
  - a message planted as `sending` became `failed` / `interrupted` on restart, and was shown on the
    Failed list;
  - a queued message in a batch created under another `WHATSAPP_TEST_TO` was left untouched (0
    attempts), and reported as waiting for another server.
- **The admin panel's production build** (`next start`, against that API), fetched server-side
  with real sessions:
  - for the owner, all four tabs, a batch page, the sidebar item (below Team, with the badge) and
    the store card render;
  - for an employee, the pages and an RSC navigation are **403**, there is no sidebar item and no
    card;
  - the proxy route returns 403 / 401 / 400 as it should, and refuses a path that tries to leave
    `/admin/whatsapp` (404).

Not covered end to end:
- **Stop sending (cancel).** With a fast interval the worker claims a batch's messages before a
  cancel could land, so it can't be pinned deterministically.
- **Clicking through the admin panel.** The repo has no browser test runner (CLAUDE.md §12.3), and
  none was available here. The pages were rendered and fetched as above, but these interactions
  were not exercised in a browser:
  - ticking, select-all and unticking;
  - the confirm and number dialogs;
  - live progress polling;
  - CSV downloads.

  Their API calls are covered by the smoke test; the components were type-checked, linted and built.

## Limits and follow-ups

- `?src=wa_<template>` is in every link, but nothing reads it yet.
- An opt-out can't be undone from the UI, on purpose.
- A webhook status that arrives in the milliseconds before the sender has stored the `wamid` finds
  no row and is lost. The next status for the message still applies, the same race the customer
  messages have.
- The History tab lists the newest 200 batches; the Failed tab the newest 1,000 failures.
- Store lists above 5,000 matching stores must be narrowed before "Select all".
