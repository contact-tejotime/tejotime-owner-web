# MailCRM — cold email inside the admin panel

**Status:** not committed yet; the work sits uncommitted on branch `paypal` (§12).
- Phase 1 (foundation and Mailboxes) was built 2026-12-10 and narrowed to **Zoho Mail only** the
  same day.
- Phase 2 (campaigns and leads) and Phase 3 (the sending engine, with the queue audit and
  `validate-queue`) were built 2026-12-10, backend and panel pages: Campaigns (list, new, and each
  campaign's Analytics, Sequences, Leads, Queue and Settings tabs), Schedule and Settings. Batches
  (each with its own date and time, or Manual) and their tab came on 2026-12-14 (§5A.7).
- Phase 4 (replies) was built 2026-12-10: IMAP sync of the Zoho mailboxes, reply and bounce
  detection, the Inbox with live updates, the Leads page with recovery, and the lead page.
- Phase 5 (insight) was built 2026-12-11: Analytics (the whole account and each campaign),
  notifications with email delivery and preferences, the Health page, and the retention sweep
  (§5C).
- Phase 6 (extras) was built 2026-12-11: AI reply classification, email verification, webhooks and
  known IPs, with Settings regrouped into Quickly's five tabs (§5D).
- Phase 7 (operations) was built 2026-12-11: API keys, the MCP server, tracking domains and Beacon
  relays (both removed later that day, §5E.3), client addresses behind proxies, backups, the n8n node, and the Help menu, tour and
  deliverability tips (§5E). It ended with the parity gate: a smoke test of every campaign and lead
  rule (§11), which found and fixed two bugs (deletes deadlocking with queue rebuilds, and uploads
  over 25 MB answered with a 500).
- Migrations 0053, 0055, 0056 and 0057 were applied to the preprod database on 2026-12-11, at the
  owner's request (with WACRM's 0054 between them). The smoke tests and the browser checks (§11)
  have run on a throwaway database only.

MailCRM is the platform owner's cold-email CRM. It covers campaigns with follow-ups, leads, a shared
inbox for replies (the Inbox, which Quickly calls the Unibox), open and click tracking, warm-up, and the health of every sending
mailbox. Mail goes out from the owner's **Zoho Mail** mailboxes (for example `support@tejotime.com`).

It re-implements the **functionality** of [Quickly](https://github.com/) (an MIT-licensed
Instantly-style tool in Python/FastAPI + React) in TejoTime's own stack:
- the backend is Express + raw `pg` + durable jobs, with no new infrastructure;
- the UI is the admin panel's own look: `globals.css` tokens and classes, Inter.

None of Quickly's code, branding, screenshots or styling is copied. Its `static/` screenshots were
used only to understand the screens.

**Who can use it:** the **platform owner** only (`admins.role = 'owner'`), like WACRM. It sits in
the admin sidebar directly under WACRM.

## 1. Decisions (owner, 2026-12-09/10, and 2026-12-11)

| Topic | Decision |
|---|---|
| Scope | **Every Quickly capability, nothing missing**, except what the owner dropped below (other mail providers and panel-added mailboxes). The parity checklist (§13) is the source of truth; each phase ticks its rows, and `[–]` marks a dropped one. |
| Pattern | Not modelled on WACRM's internals. WACRM is only the model for the sidebar position and the owner-only gate. |
| Provider | **Zoho Mail only (2026-12-10):** SMTP to send, IMAP to read replies. Gmail, Outlook / Microsoft 365, OAuth sign-in and Quickly's other provider features were built first and then removed on the owner's decision. |
| Credentials | **From the env file only.** Each mailbox's address and Zoho app password are in `MAILCRM_MAILBOXES`; the servers are `MAILCRM_SMTP_*` / `MAILCRM_IMAP_*` (§4). No mailbox credential is stored in the database, and the panel can't add a mailbox. |
| Extras | AI reply classification, webhooks, email verification, in-app notifications and health: all in scope. |
| AI provider | **From env (2026-12-11):** the reply classifier uses Groq with the backend's existing `AUTOFILL_API_KEY` and `AUTOFILL_MODEL`. Settings had no provider, model or key inputs, only the on switch and Test connection, and since later that day the panel has no AI screen at all (the row below; §5D.1). |
| Email verification | **Mailtester Ninja, with the key from env (2026-12-11).** The key is `MAILCRM_MAILTESTER_API_KEY`, read like the AI classifier's. Settings had only the on switch and Test connection, and since later that day the panel doesn't show verification at all (the row below). Quickly's custom verification API (its five-step wizard) was removed (§5D.2). |
| Settings screens | **Five left out (2026-12-11):** Webhooks, MCP, the Dev tab (test mode and the time offset), Backups (with its encryption card) and Known IPs. The owner chose **screens only**: their routes, the API keys' scopes, the n8n operations and the jobs all stay. Test mode is turned off from its banner, and known IPs are still learned and skipped. Preprod had no webhook, backup schedule or time offset to strand (§5D.3, §5D.4, §5E.2, §5E.5, §8). |
| AI, verification, notification emails | **Off the panel (2026-12-11, later the same day), screens only as above.** Gone: Settings' whole **Features** tab (the AI reply classifier, the notification-email card, email verification), the Notifications page's **Preferences** tab, Health's AI and email-verification checks, and verification on the leads screens (Verify all, "Verify emails after adding", the Verified filter, each lead's result badge). The routes, scopes, n8n operations, jobs and data stay, and all three stay off unless switched on through the API; preprod has all three off and no lead checked. The panel never asks for an address check now, and a feature error's notification opens nothing. The API-key form's Settings area still names AI and email verification, as it names Webhooks and Known IPs: it says what a key can reach, and a key still reaches them (§5C.2, §5C.3, §5D.1, §5D.2, §8). |
| "Email sent" notifications | **None (2026-12-11):** a sent email makes no notification, in the app or by email, because 50 sends made 50 of them. Webhooks still get `email.sent` (§5C.2). |
| Notifications by type | **Split by type (2026-12-15).** A campaign of 1,000 emails buried the replies under hundreds of opens. The Notifications page has one pill per type ("Email opened", "Link clicked", "Lead replied", …), each with its count, in place of Email / Leads / System. A picked type has **Mark these as read** and **Delete these** (asked first). The API keeps `category` (§5C.2). |
| Leads | **CSV import and manual entry only.** |
| Start | **A campaign sends only after Start (2026-12-11).** The panel creates a campaign paused, shown as "Not started": leads added then wait, with no queue slot and no email, until Start (`paused: false`) queues them. Since 2026-12-14 Start queues each batch at its time (the row below), not every lead at once. A duplicate is created not started too. The API's own default for a new campaign stays unpaused, as in Quickly, for API-key, MCP and n8n clients (§8). |
| Batches | **Every campaign sends in batches (2026-12-14), like WACRM Campaigns.** Leads are cut into batches of the campaign's batch size (**500** by default, 1–10,000, editable per campaign) in the order they were added. Each batch has a **date and time**, by default the campaign's window start, one batch per **sending day**; or none, **Manual**: it waits for **Send now**. A batch's time is when its leads may get their first email; they then go at the mailbox's pace. There is no switch: a campaign that had leads before became one batch that has already gone. WACRM's "By hand" was renamed **Manual** the same day (§5A.7). |
| Automatic batches | **On by default (2026-12-21).** A 16,509-lead campaign with 5 steps two days apart, on one mailbox allowed 990 a day, was cut into batches of 500, one a day. Every lead gets 5 emails, so that is 2,500 emails a day: Batch 4 stalled at 443 of 500 and Batch 5 at 0, and the backlog grew. Now a campaign's batches are sized and timed from its mailboxes' daily limits and its number of steps: **batch size = (daily limit − 10%) ÷ emails per lead** (990 → 891 → 178), one batch a sending day, and a batch whose emails don't all fit goes on the first day they do. Leads of a batch that went on an earlier day and never got their first email are taken back into the plan. **Plan batches automatically** (Settings, New campaign) turns it off: the typed size and editable times, as before. The owner chose all four on 2026-12-21: the even daily rule, re-batching the stalled leads, the switch on by default, and the sender's day fix below (§5A.8). |
| The sender's day | **The campaign's local day (2026-12-21).** The sender counted a mailbox's daily limit on the UTC day, while the planner fills the campaign's own day. On New York time, sends after 19:00 counted toward the next UTC day, so the limit could fill early and hold mail planned for that day. Both now count the same day (§5A.2 check 5). |
| Tracking links | **The app address only (2026-12-11).** Every email's open pixel, tracked links and unsubscribe link use the API's own public address. Quickly's Beacon relay and DNS setup (a tracking hostname per mailbox) were removed: the emails come from tejotime.com and the API is already public on HTTPS under it (§5E.3). |
| Mail scanners | **Not counted (2026-12-11).** Two mail services open and click with nobody behind them. Google's scanner loads the pixel as an email reaches Gmail, and Zoho follows the links in every reply that lands in the mailbox (the reply quotes our email). Quickly counted both, so each made an "Email opened" or "Link clicked" that nobody caused. They still get the pixel or the page; the open or click just isn't recorded (§5A.3). |
| Inbox | **The name (2026-12-11).** The screen Quickly calls the Unibox is the **Inbox**: the tab, its address (`/mailcrm/inbox`; the old `/mailcrm/unibox` redirects, `?thread=` kept), every string, the API-key area's label and the n8n node's resource and operation names. The code, the API paths (`/admin/mailcrm/unibox/*`, `/mailcrm-api/unibox/*`), the API-key scope `unibox`, the n8n values and the live events (`unibox.*`) keep `unibox`, so keys, workflows and MCP clients made before still work. |
| On/off | **Always on (2026-12-10): no `MAILCRM_ENABLED` switch.** Every API process runs MailCRM's jobs, and the routes always answer. `MAILCRM_TEST_TO` is the safety for local runs. |
| Env | Only the Zoho configuration and a few switches are env (§10). Later phases' tuning values are code constants with Quickly's defaults, and their settings live in the panel. |
| Quickly's bugs | Fixed, not copied (§13 lists each one). |
| Left out | Quickly's own login/users (the admin panel has them), the telemetry heartbeat, Quickly's update/notice feed, "report a bug" on Quickly's GitHub, and restore-before-setup. |

## 2. Where it lives

| Part | Path |
|---|---|
| Migrations | `backend/db/migrations/0053_mailcrm.sql`: every table for every phase, prefixed `mailcrm_`; `0055_mailcrm_import_file.sql` (background CSV files); `0056_mailcrm_unibox_addresses.sql` (indexes for finding a lead's mail); `0057_mailcrm_beacon.sql` (the number a Beacon relay knew a mailbox by; unused since 2026-12-11, §5E.3) |
| Env | `backend/src/config/env.ts` (`MAILCRM_*`), `backend/src/lib/mailcrm-mailbox-config.ts` (the `MAILCRM_MAILBOXES` schema and the port → TLS rule) |
| Mail transport | `backend/src/integrations/mail/`: `smtp.ts` (send, connection tests, error mapping), `diagnose.ts`, `mime.ts`, `types.ts` |
| Module | `backend/src/modules/mailcrm/`: routes, services, the job runner (`jobs.ts`), the clock (`time.ts`), warm-up (`ramp.ts`), the Zoho servers (`config.ts`), credentials from env, transport, env-mailbox sync, lifecycle; `queue/` (planner, audit, validation); `unibox/` (IMAP sync, reply and bounce handling, the mirror, live events); `leads.*` and `interactions.ts` (leads across campaigns); `analytics.*`, `notifications.*` (in-app rows and notification emails), `health.*` and `retention.ts` (Phase 5); `ai/` (the provider registry and the reply classifier), `verification.*`, `webhooks.*`, `known-ips.*`, and `outbound.ts` (the check of an owner-typed URL when it is saved) (Phase 6); `api-keys.*`, `api-mount.ts` and `mcp.ts`; `client-ip.ts`; `backup.*`, `backup-format.ts` and `backup-cron.ts`; `queue/lock.ts` (the queue lock deletes share with rebuilds) and `raw-body.ts` (uploads over their limit are a 413) (Phase 7) |
| Admin API | `/api/v1/admin/mailcrm/*`, mounted in `admin.routes.ts` behind `requireAdminAuth` + `requireOwner`. The admin router loads the module on its first request, so tests that re-import the admin router don't pay for it; `server.ts` loads it at startup. |
| API-key API | `/api/v1/mailcrm-api/*` (`app.ts`, Phase 7): the same routes for scripts, n8n and MCP clients, with an API key instead of an owner session (§5E.1) |
| Public routes | `/api/v1/public/mailcrm/*` (`app.ts`): the open pixel, tracked links and unsubscribe (§5A.3) |
| n8n node | `n8n-nodes-mailcrm/` (Phase 7): its own package, with a README for the people who install it (§5E.6) |
| Startup | `server.ts` calls `startMailcrm()` / `stopMailcrm()` (`lifecycle.ts`): env-mailbox sync, then the job runner, on every boot (there is no switch). |
| Admin panel | `admin-panel/src/app/(admin)/(protected)/mailcrm/` (pages), `src/components/mailcrm/` (screens), `src/app/api/mailcrm/[...path]/route.ts` (BFF), the `/* MailCRM */` block at the end of `(admin)/globals.css`, strings under `mailcrm.*` in `src/i18n/en.json`, `src/lib/client-ip.ts` (the browser's address, passed on for known IPs) |
| Scripts | `backend/scripts/smoke-mailcrm*.mjs` (§11) |

## 3. Access

- **Backend (the real gate):** every `/admin/mailcrm` route needs an admin token **and** the owner
  role: no token gives 401, an employee gets 403.
- **Proxy:** `admin-panel/src/proxy.ts` lists `/mailcrm` in `OWNER_ONLY_PAGES`, so an employee
  gets a real 403 page before anything renders. `/mailcrm` itself is the Analytics page.
- **Layout:** `mailcrm/layout.tsx` calls `notFound()` for a non-owner, as a backstop.
- **Sidebar:** the **MailCRM** link (mail icon, to `/mailcrm`) shows only for owners, right after
  WACRM. Its badge is unread lead replies plus unread notifications, "99+" past 99.
- **BFF:** `app/api/mailcrm/[...path]` forwards only to `/admin/mailcrm/...`.
  - Each path segment must be a plain word or id.
  - Writes must come from this site (`assertSameOrigin`).
  - Errors keep the backend's shape `{ error: { code, message, details } }`, so the screens can
    read `code` and `details`. For example, the cooldown's `retryAfter`.
  - File uploads, downloads and event streams are streamed through (used from Phase 2).
  - It passes the browser's address in `X-MailCRM-Client-IP`, and so do the panel's server-side
    reads (Phase 6). The API only sees the panel's server, and known IPs need the owner's own
    address (§5D.4).

## 4. Mailboxes (Zoho Mail)

Every mailbox is a Zoho Mail address. All of them share one set of servers, set in env:

| | Server (env) | Port (env) | How |
|---|---|---|---|
| Sending | `MAILCRM_SMTP_HOST`, default `smtppro.zoho.in` | `MAILCRM_SMTP_PORT`, default `465` (SSL); `587` is STARTTLS | `nodemailer`, certificates checked |
| Replies and bounces (Phase 4) | `MAILCRM_IMAP_HOST`, default `imappro.zoho.in`; blank = send only | `MAILCRM_IMAP_PORT`, default `993` (SSL) | `imapflow` polling |

- **The login is the full address**, and the password is a Zoho **app password**.
- **Data centre:** the defaults are Zoho's India data centre for organisation (own-domain)
  accounts. An account in another data centre uses the same names with its domain: `zoho.com`
  (US), `zoho.eu`, `zoho.com.au`, `zoho.jp`, `zohocloud.ca` or `zoho.sa`. Personal Zoho addresses
  use `smtp.` / `imap.` instead of `smtppro.` / `imappro.`.

### 4.1 Mailboxes from env

`MAILCRM_MAILBOXES` is one line of JSON, an array with one entry per address:

```
MAILCRM_MAILBOXES=[{"email":"support@tejotime.com","name":"TejoTime","password":"<zoho app password>"}]
```

- **Fields:**
  - `email` (required);
  - `password` (required): the Zoho app password;
  - `name` (optional): the sender name recipients see.
  - Any other field is refused. So an old-format entry (`provider`, `smtpHost`, `refreshToken`, …)
    stops the boot instead of being half-read.
- **Validated at boot.** A bad entry or a duplicate address stops the backend, like any other bad
  env variable: a typo must fail the deploy, not the first send. The error names the entry and the
  field, never the value.

What the backend does with it at every start (`env-mailboxes.ts`):
- **Creates** a mailbox for each new address, with the default limits (50 a day, 5 minutes apart,
  up to 3 minutes of random extra delay).
- **Updates the sender name** from `name` when it is given. Limits, warm-up, signature, tracking
  domain and pausing are set in the panel and kept.
- **Never stores the password.** It is read from env on every use, and no API answer contains it.
- **A mailbox removed from env becomes "detached".**
  - It is paused, its leads are paused, and its scheduled sends are cleared; its history stays.
  - Putting it back in env re-attaches it. It stays paused until it is resumed in the panel.
  - Only a detached mailbox can be deleted in the panel (409 `MAILBOX_IN_ENV` otherwise).

**Adding or removing a mailbox** means editing `MAILCRM_MAILBOXES` and restarting the backend.
The panel has no Add button.

### 4.2 Setting up Zoho

1. **App password:** in the Zoho account's Security settings, create an app password for MailCRM.
   With two-factor authentication on, Zoho refuses the normal password for SMTP and IMAP.
2. **IMAP access:** turn on IMAP Access in Zoho Mail's settings (Mail Accounts). The connection
   test checks the IMAP login, and Phase 4 reads replies with it. An organisation admin can also
   restrict IMAP or SMTP access in the Zoho Mail Admin Console: check there if logins fail with the
   right app password.
3. **The domain's DNS:**
   - an SPF record that includes Zoho;
   - DKIM, set up in the Zoho Mail Admin Console;
   - a DMARC record.

   Zoho's admin console shows the exact values for the domain.
4. **Env:** add the entry to `MAILCRM_MAILBOXES`. Set the server variables if the account isn't in
   Zoho's India data centre. Then restart the backend.
5. **Check it** in the panel: Test connection, Diagnose, and Send test email (§4.4).

**Cold email and Zoho:**
- Zoho Mail limits how much one mailbox may send in a day, and its terms restrict bulk and
  unsolicited mail.
- Spam complaints about cold email also land on the sending domain's reputation. Sending cold mail
  from `support@` puts the support mailbox's own delivery at risk.
- Advice:
  - prefer a separate address for outreach, ideally on a separate domain;
  - keep its daily limit low;
  - use warm-up (§4.3).

### 4.3 Limits, warm-up and pausing

- **Limits:** max per day (1–1000, default 50), minutes between emails (1–120, default 5), and a
  random extra delay of 0–10 minutes in half-minute steps (default 3).
- **Warm-up:** today's cap = `min(start + days × step, max per day)`.
  - The day count starts when warm-up is switched on. It restarts when the start or the step
    changes while warm-up is on.
  - Pausing the mailbox freezes the count; resuming moves its start forward by the paused time.
  - Warm-up switches itself off once the cap reaches the max.
- **Pause** asks what happens to the mailbox's leads:
  - **pause them:** they wait for this mailbox, and their scheduled sends are cleared;
  - **move them to other mailboxes:** a queue rebuild reassigns them.

  **Resume** releases only the leads this mailbox paused (Quickly released manual pauses too: fixed).
- **Delete** (detached mailboxes only):
  - Sent history is kept; the send log's mailbox becomes empty.
  - When the mailbox is still in campaigns or has scheduled leads, the dialog offers to move them.

### 4.4 Tests, Diagnose and test sends

- **Test connection:**
  - An SMTP login, plus an IMAP login with INBOX selected (when `MAILCRM_IMAP_HOST` is set).
  - The result is stored on the mailbox. Errors are reduced to Quickly's eight plain categories, so
    a raw error can't reveal internal details.
- **Diagnose** runs a staged, raw-socket probe:
  - Stages: DNS, TCP, TLS, EHLO, AUTH, MAIL FROM, RCPT TO, DATA, then IMAP. Each stage gets 8 s,
    the whole probe 30 s, and the request 45 s.
  - It shows the server's own lines, with the credentials redacted.
  - It flags hosts behind Cloudflare's proxy.
  - When the configured TLS mode fails, it retries the other mode. If that works, the report
    suggests the `MAILCRM_SMTP_PORT` to set (465 for SSL, 587 for STARTTLS).
  - The report is stored, and a pass clears the mailbox's errors.
- **Send test email** sends a real message through the same path campaigns use.
- **A detached mailbox** (not in env) has no password to connect with. Test, Diagnose and test send
  answer 409 `MAILBOX_NOT_IN_ENV`.
- **Cooldowns:** 20 seconds between two Diagnose runs or two test sends of a mailbox. A second
  request within the cooldown gets 429 `COOLDOWN`, with `retryAfter` in its details; the dialog
  counts it down.
- **Network:**
  - MailCRM only connects to the servers in env, so the private-address check that guards
    user-typed hosts elsewhere doesn't apply.
  - TLS certificates are always verified.
  - SMTP without TLS is refused. The one exception is `MAILCRM_SMTP_ALLOW_PLAIN`: it is for tests
    only, and it only affects ports other than 465 and 587.
- **`MAILCRM_TEST_TO`** diverts every send, test sends included, to one address. The message gets an
  `X-MailCRM-Original-To` header naming the real recipient.

## 5. The clock and background jobs

- **One clock:** `mailcrmNow()` (`time.ts`) is the only "now" the engine uses. It applies the
  Settings → Dev time offset. Time zones are handled DST-safely.
- **Durable jobs:** `mailcrm_job` rows, claimed with `for update skip locked`.
  - Timing: a 90-second lease, a 20-second heartbeat, and a tick every 10 s that runs at most 500
    jobs or 8 s of work.
  - Retries back off at `30·2^min(n−1, 8)` s.
  - Dedupe: an advisory lock on the dedupe key, and a partial unique index over queued and running
    jobs. A duplicate of a running job gets `rerun_requested`.
  - Queue rebuilds (`recalculate%`) are claimed first.
  - Finished jobs are pruned after 7 days.
  - Kinds so far:
    - `recalculate_global`, `recalculate_campaign`, `recalculate_reserve` (places newly added leads
      only) and `queue_horizon_extend` (daily), all in `queue/recalc.ts`;
    - `queue_audit` (every 12 hours, `queue/audit.ts`, §5A.6);
    - `csv_import` and `detect_providers`, in `campaign-leads.service.ts`;
    - `notification_dispatch` (one per MailCRM event, 3 tries, `notifications.service.ts`, §5C.2);
    - `retention_sweep` (03:15 each night on the owner clock, one try, dedupe key
      `retention_sweep`, `retention.ts`, §5C.4);
    - `ai_classify_reply` (one per lead reply while the classifier is on, 2 tries,
      `ai/classifier.ts`, §5D.1);
    - `verify_leads` (up to 500 leads each; about 20 seconds of checks per run, then the rest
      queued again; `verification.ts`, §5D.2);
    - `webhook_delivery` (one per webhook per event, 5 tries: 30 s, then 1, 2 and 4 minutes apart;
      `webhooks.ts`, §5D.3).
  - The Inbox sync is not a job: a 30-second timer starts a run once the interval set in Settings
    has passed (§5B.1).
  - Each kind registers its handler in the module that owns it. A kind without a handler would be
    failed for good, so a unit test checks that every rebuild a route can request has one.

## 5A. Sending (Phase 3)

### 5A.1 The queue (`queue/placement.ts`, `queue/planner.ts`)

MailCRM plans every email ahead as a **slot** (`mailcrm_queue_slot`): one per lead per remaining
step, on one mailbox, at one second. The Queue tab and Schedule show these slots; the sender sends
them. A port of Quickly's `queue_logic.py`:
- **Window:** slots fall on the campaign's sending days and hours, in its time zone ("24:00" means
  23:59). Wait days count sending days only.
- **Mailbox:**
  - A lead keeps one mailbox: the one it was last sent from, else its first slot's. A new lead
    starts round-robin, and a multi-step lead looks up to 30 sending days ahead for a mailbox with
    room.
  - A mailbox holds at most its effective daily cap (warm-up included) per day.
  - Its slots are `wait` minutes apart (grid time = window start + (n−1)·wait), plus random jitter
    unless that would pass the window's end.
  - Today's slots start at the next free grid minute after now.
- **Follow-ups:** each follow-up goes `wait days` after the previous slot (or the last send). A full
  day moves it one sending day; it gives up after 365 tries.
- **Variants:** the variant (or the step itself) is picked when the slot is planned.
- **Personalized steps:** in `asap` mode a step is ready only once the lead's own copy is written.
- **Strategy (Settings):** `priority` fills campaigns in priority order; `round_robin` shares the
  capacity evenly in interleaved batches.
- **Modes:**
  - `v2` (the default): plans 45 days ahead, extended daily. A step that can't be placed stops that
    lead's later steps.
  - `legacy`: no horizon. A step that can't be placed is skipped.
- **Rebuilds:**
  - Global and per-campaign rebuilds run as durable jobs.
  - Every write that changes the plan requests one, the same triggers as Quickly (§13.2).
  - Adding leads places just those leads, once their batch has gone (§5A.7).
  - Rebuilds are serialized by the advisory lock `mailcrm:queue_recalculate`.
  - `POST /schedule/recalculate-all?sync=true` runs one inline.
- **Differences from Quickly:** slots key on the step's **position**, not an index into a filtered
  list, and placing new leads respects the horizon.

### 5A.2 The sender (`send-worker.ts`)

Every minute the sender takes the slots due in the next 60 seconds, upcoming ones first and then
overdue ones (500 at most), and starts a timer for each, so every email leaves at its planned
second.
- **Order:** a slot waits for its mailbox (one send at a time per mailbox, with an advisory lock
  across processes) and for one of 8 send places.
- **Checks**, in Quickly's order. "Keep" leaves the slot for a later pass; "drop" deletes it.

  | # | Check | Result |
  |---|---|---|
  | 1 | Mailbox paused, or its login refused in the last 15 minutes | keep |
  | 2 | Campaign paused | keep |
  | 3 | Lead can't be sent to (verification, status, interest, a pause) | drop |
  | 4 | Outside the window | keep |
  | 5 | Daily cap reached (the campaign's local day, since 2026-12-21) | keep, `daily_limit` |
  | 6 | Less than the mailbox's wait since its last send (20 s slack) | keep, `rate_limit` |
  | 7 | Stop on reply, and the lead replied | drop |
  | 8 | No password in `MAILCRM_MAILBOXES` | keep |
  | 9 | The pre-send hook says hold, or deny (§5A.4) | keep / pause and drop |

- **The email:**
  - Subject, body, preview text and sender name are rendered with the lead's fields, `{{random}}`
    choices and `{{signature}}` (the mailbox's signature, unless the lead has a field of that name).
  - A follow-up with an **empty subject** is a reply: "Re: <first subject>" in the same thread
    (`In-Reply-To`, `References`), with the earlier email quoted below it.
  - Tracking adds an open pixel and rewrites links, but never the unsubscribe link. Headers:
    `List-Unsubscribe` and, with one-click on, `List-Unsubscribe-Post`.
- **Log first:** the log row is committed **before** the network send, so it counts toward the cap
  and the gap for any other sender.
- **Outcomes:**
  - Success: the Message-ID is stored, the slot deleted, and the enrollment moves from active to
    "contacted", or to "completed" after the last step. `email.sent` fires.
  - A refused recipient: the enrollment becomes "bounced" and its slots go; `email.bounced` fires.
  - A refused login: the mailbox pauses itself; `token_expired` fires.
  - Anything else is transient: the slot stays. Three failures in a row fire
    `inbox.send_failing`.
- **Not in Quickly, on purpose:**
  - A step that already has a log row is never sent again. A send interrupted by a restart is
    settled at the next start, never resent.
  - Events fire only after the commit they describe.
  - `daily_limit` fires once per mailbox per day.
  - **The daily cap's day is the campaign's** (2026-12-21): Quickly counts the UTC day. The sends from
    local midnight to the next, in the campaign's zone (`sendDayBounds`, `time.ts`), with the warm-up
    limit of that local date, which is the day the planner fills (`preseed`). With the UTC day, a New
    York campaign's evening sends counted toward the next day, so the cap filled early and held mail
    the planner had put on that day. `daily_limit` is announced once per mailbox per local day.
- **Events** (`events.ts`): the list webhooks and notifications will subscribe to in Phases 5–6.

### 5A.3 Tracking and unsubscribe (`tracking.routes.ts`, public, rate-limited per IP)

| Path under `/api/v1/public/mailcrm` | What it does |
|---|---|
| `GET /o/:token` | Open pixel: always the GIF, never cached. Counted once per IP per 5 s; known IPs and Google's scanner are skipped (below). Sent with `Cross-Origin-Resource-Policy: cross-origin` (2026-12-11): the app's `helmet()` default, same-origin, made browsers refuse the image in a webmail page that loads it straight from the API, after the open was counted. |
| `GET /c/:token` | Click: recorded (same rules, and Zoho's servers are skipped too), then a 302 to the real link. An unknown token gives 404. |
| `GET /u/:token` | Unsubscribe page. The enrollment becomes "unsubscribed", interest is cleared, its slots go, and `lead.unsubscribed` and `lead.status_changed` fire. Answers "already" on a repeat and 404 for an invalid link. `/u/preview` (previews and test sends) changes nothing. |
| `POST /u/:token` | One-click unsubscribe from the mail app (RFC 8058) |
Every link points at `MAILCRM_PUBLIC_BASE_URL` (falling back to `APP_BASE_URL`), for every
mailbox (§5E.3).

**Mail scanners are not counted (owner, 2026-12-11; `mail-scanners.ts`).** The owner's live test
showed two mail services acting with nobody behind them. Quickly records every request, so each one
made an "Email opened" or "Link clicked" notification:

| Scanner | What it does | How it is recognised | Skipped for |
|---|---|---|---|
| Google's delivery-time scanner | Loads the pixel of an email arriving in Gmail about 18 s after the send, before anyone opens it | Its user agent: a 2015 Edge (`Edge/12.246`) followed by a second `Mozilla/5.0`, which no browser writes | Opens and clicks |
| Zoho, MailCRM's own mail provider | Follows every link in a message that lands in the mailbox, about 20 s after it lands. A lead's reply quotes our email with its tracked links, so each reply became a "Link clicked" the lead never made. In the test this happened 19 s and 20 s after the two replies that quoted our link; the one reply that didn't quote it had none. | Zoho's networks: every prefix announced on 2026-12-11 by AS2639, AS56201, AS205111, AS214227, AS397849 and AS401636, from RIPEstat (AS400780 announced none). The scanner was 103.89.75.x, outside the sending ranges spf.zoho.in lists, so the whole networks are used. | Clicks only |

- They still get the GIF or the 302, like anyone. Only the recording is skipped: no open or click
  row, no `opened` / `clicked`, and no `email.opened` / `email.clicked` event, so no notification,
  webhook or analytics. The API logs each skip at info ("a mail scanner … not counted").
- **A person's open in Gmail still counts.** It comes later through Google's image proxy
  (`… via ggpht.com GoogleImageProxy`).
- **An open from Zoho's network still counts.** Zoho Mail may load a reader's images through its own
  servers, as Gmail does through Google's. No Zoho open was seen in the test.
- **What it can cost:** if Gmail shows the reader the copy its scanner already fetched, that open
  never reaches the API, and the email reads as not opened.
- **Not recognised:** other companies' link scanners (Microsoft Safe Links, Mimecast, Proofpoint,
  Barracuda …) and the opens of Apple Mail Privacy Protection. A range Zoho adds later is counted
  until it is added to `mail-scanners.ts`.
- Opens and clicks recorded before the change stay as they are.

### 5A.4 Pre-send hook (`pre-send-hook.ts`, Settings → Pre-send hook)

Right before an email goes out, MailCRM can ask one endpoint of the owner's whether to go ahead. It
is a port of Quickly's hook.
- **When:** off until a URL is set, and never asked in test mode. Scope `first` (the default)
  checks only a lead's first email; `all` checks every one.
- **The request:** `POST` with
  `{event: "pre_send", version: 1, timestamp, lead: {id, email}, campaign: {id, name}}`. Fields
  `contact` adds `name`, `company` and `custom_data` to `lead`.
  - Headers: `User-Agent: MailCRM-PreSendHook/1`, `X-MailCRM-Event`, `X-MailCRM-Timestamp`, and with
    a secret, `X-MailCRM-Signature: v1=<hex HMAC-SHA256 of "<timestamp>.<body>">`.
  - It has a 3-second timeout and does not follow redirects. The address is checked against private
    ranges on every request.
- **The answer:** `{"decision": "allow" | "hold" | "deny", "reason"?, "reference"?, "retry_after_seconds"?}`.
  - `allow` sends.
  - `hold` keeps the email and asks again after `retry_after_seconds` (6 hours by default, at most
    7 days).
  - `deny` pauses the lead in that campaign, drops its queued emails, and fires
    `lead.status_changed` with the reason.
  - A hook that can't answer follows **on error**: `allow` sends (the default), `hold` waits for the
    next pass.
- **Memory:**
  - An allow or deny from the same host is reused for 30 days, and a hold until its retry time. An
    error is never reused.
  - The latest answer is kept on the lead (`pre_send_decision`, `pre_send_check`).
- **The hook is asked outside the send transaction**, so a slow hook holds no database locks.
- **Settings:**
  - The URL must be https, or plain http to localhost for a hook on the same machine. A private
    address is refused.
  - The secret is sealed. An empty URL turns the hook off.
  - Quickly's `PRE_SEND_HOOK_*` env overrides are dropped (owner, 2026-12-10).

### 5A.5 Test mode

**Switching it (2026-12-11):** Settings' Dev tab, which held the switch, was removed. Test mode
is switched on through the API (`POST /settings/test-mode`, also the n8n node's Set Test Mode).
While it is on, a banner at the top of every MailCRM page says so, and its button turns it off
after a confirm.

Every send is **simulated**: it is logged and planned exactly like a real one, but nothing is
delivered. The Message-ID ends in `@test.local` and the thread is `test-thread-…`. Each simulated
send also simulates engagement, as in Quickly:
- 40% are opened, and half of those clicked;
- 15% get a reply, which goes through the real reply handling.

Quickly still delivered when the mailbox had a password; MailCRM never does. `MAILCRM_TEST_TO`
(§4.4) is the other safety net: it delivers for real, but only to one address.

### 5A.6 Queue audit and self-repair (`queue/audit.ts`, `queue/validate.ts`)

A port of Quickly's `queue_audit.py` and `docs/QUEUE_FAILSAFE.md`.
- **The audit** (a `queue_audit` job every 12 hours, or Settings → Queue engine → Run audit now)
  checks the stored slots against the rules the planner and the sender follow. Reason codes:
  - slots: `duplicate_slot`, `slot_non_sending_day`, `slot_outside_hours`, `slot_in_past` (30-minute
    grace), `slot_inbox_unassigned`, `slot_inbox_paused`, `slot_campaign_paused`,
    `slot_beyond_horizon`;
  - capacity: `over_capacity`, `min_gap_violation`, `half_inbox_underuse` (3 days),
    `idle_capacity_with_demand` (at least 1000 eligible leads and under 50% of capacity used);
  - leads: `missing_next_step`;
  - rebuilds: `global_rebuild_failed`, `global_rebuild_stale` (48 hours);
  - the audit itself: `queue_audit_error` (an audit never throws) and `mode_switched_to_legacy`.
- **Incidents** (`mailcrm_queue_incident`): a finding opens one, the same codes update it in place,
  and a clean audit resolves the open ones. They are kept 30 days, 500 at most. Ids in an incident's
  sample are HMAC-hashed with a per-instance salt.
- **Modes** (Settings → Queue engine; a setting, not env):
  - `shadow` (the default) only reports.
  - `repair`: a v2 queue with findings gets a **trial** legacy rebuild, inside one transaction. It is
    kept only if it scores strictly better (violations, then unscheduled due steps, then placed
    slots; `slot_beyond_horizon` doesn't count), otherwise rolled back. It waits while a rebuild is
    queued or ran in the last 15 minutes, and tries at most every 30 minutes.
  - Three kept trials in 7 days, or a failed global rebuild with no later success, switch the engine
    to `legacy` for good ("latched"), with an incident. Only the owner switches back (Settings →
    Queue engine, or `POST /health/queue-mode`).
- **Fixes:** a switch of engine mode rebuilds the queue at once (Quickly waited for the next
  trigger), and the daily horizon extension counts the slots it adds.
- **Validate queue** (Schedule, `POST /schedule/validate-queue`): Quickly's on-demand
  EmailScheduleValidator, which names what it finds per campaign and mailbox:
  - each lead's steps spaced by their wait in sending days (a later follow-up only counts when its
    mailbox had room on the ideal day);
  - one mailbox per lead;
  - no mailbox planned past its daily limit, and its sends at least its wait apart;
  - jitter that looks uniform (a warning);
  - each mailbox's capacity against its planned sends.

  It reads the queue in a few bulk queries (Quickly read it lead by lead).

### 5A.7 Batches (`batches.service.ts`, `batch-schedule.ts`, 0060; owner 2026-12-14)

A campaign's leads are cut into **batches**, and each batch has its own date and time, as in WACRM
Campaigns (docs/wacrm.md §8a). The owner asked for it for a 32,824-lead list on one Zoho mailbox:
Start used to plan every lead at once.

> **Since 2026-12-21 a campaign's batches are planned automatically** (§5A.8), unless **Plan batches
> automatically** is off. This section is the rule with it off: the typed batch size, the default
> times and the time edits. Releasing, Send now, the statuses and the locks are the same either way.
- **What a batch is.** A slice of the campaign's leads, at most `batch_size` (default 500, 1–10,000,
  set on New campaign and on the Settings tab). Leads join batches in the order they were added
  (`mailcrm_campaign_lead.seq`, a CSV in its row order): new leads first fill the campaign's last
  batch not yet sent, then make new ones. Every way in does this (adding, CSV import inline or as a
  job, the API keys, MCP and n8n), because all of them go through `enrollBatch`.
- **Its time** (`scheduled_at`, in the campaign's zone; UTC when it has none):
  - Batch 1: today at the window start if today is a sending day and that time is still to come,
    else the next sending day at the window start.
  - A later batch: the next sending day after the batch before it, at that batch's time. After a
    batch that has already gone, the next sending day after the day it went. After a Manual batch, Manual too.
  - **Manual** (`scheduled_at` null): no time; the batch waits for **Send now**. The panel offers a
    suggested time to start from.
  - Times are edited one batch at a time (`PATCH …/batches/:batchId`), or with **Save and reschedule
    the rest**: every later batch not yet sent, Manual ones too, goes on the next sending days after
    it, one a day, at its time.
- **What its time means.** At its time a batch is **released** (`released_at`, `released_by`): its
  leads become schedulable and the planner gives them slots as usual, at the mailbox's pace (daily
  limit, gaps, window). A 500-lead batch on a 50-a-day mailbox takes about 10 sending days.
  Follow-ups keep their wait days. Until then its leads have no slot, so the sender needs no new
  check: `RELEASED_SQL` (`campaign-lead-status.ts`) sits in `schedulableIn` (`queue/planner.ts`), the
  one query every planner path reads, and beside `ELIGIBLE_SQL` in the audit's
  `missing_next_step` and `idle_capacity_with_demand`, `scheduleStatus.nextSendAt` and `afterEnroll`,
  so leads waiting for their batch are never reported missing.
- **Batches don't wait for each other** (as WACRM since 2026-12-14). When the mailbox has no room for
  every released lead, the planner places them in batch order (`b.batch_no nulls first, cl.seq`), so
  an earlier batch goes first.
- **Releasing:**
  - **By its time:** a timer every 60 s (only while MailCRM runs) checks, with the partial index
    `idx_mailcrm_campaign_batch_due`, for a due batch of a running campaign and enqueues the job
    `release_due_batches` (dedupe key of the same name). The job claims the due batches with one
    conditional `UPDATE … released_by = 'time'` under the campaign's batch lock, then asks the
    planner to place their leads (`requestReserveLeads`). It reads `mailcrmNow()`, so the dev time
    offset applies.
  - **Send now** (`POST …/batches/:batchId/send`): releases a Manual batch, or a timed one early
    (`released_by = 'manual'`), and returns `queued`, how many of its leads went to the planner. 409
    `BATCH_RELEASED` for a batch already gone; 409 `CAMPAIGN_NOT_RUNNING` while the campaign is not
    started ("Start it first") or paused ("Resume it first").
  - **Not started or paused:** nothing is released. Start and Resume (`paused: false`) ask for a
    release at once, so every batch whose time passed meanwhile goes then. A time set in the past
    while the campaign runs goes at once too.
- **Changing the batch size** cuts again only the leads of batches not yet sent, in their order. Those
  batches keep their numbers and times in order; extra batches get times by the rule above; batches
  left empty are deleted and the rest renumbered. Slots never point at a batch, so renumbering is
  safe. **A time-zone change** keeps every timed batch not yet sent at the same local date and time
  in the new zone. **Removing leads** deletes batches left empty and renumbers.
- **Status** (worked out when read, `mailcrmBatchStatus`): Scheduled (a time, not gone), Manual (no
  time, not gone), Sending (gone, some leads still to get their first email), Done, and Paused (the
  campaign is paused).
- **Locks:** `hashtext('mailcrm_batches:' || campaign_id)` per campaign, so two imports can't
  overfill a batch. Where the queue lock is held too, it is taken first.
- **The one behaviour change:** a lead added to a **running** campaign joins its open batch or a new
  one with a time ahead; it is no longer queued at once. Send now does that. `AddResult.queuedForScheduling`
  is therefore always 0; the API keeps the field for API-key, MCP and n8n clients.
- **Existing campaigns** (0060's backfill): each campaign that had leads got Batch 1, already gone
  (`released_by = 'existing'`), holding all of them, so it sends exactly as before. Leads added later
  make Batch 2 on.
- **Backups:** `mailcrm_campaign_batch` is a table like the others, ordered by its foreign keys, and
  `seq` is a sequence-backed column (`nextval`, not an identity) so a restore resets it with `setval`
  like every other serial column (§5E.5).

### 5A.8 Automatic batches (`batch-schedule.ts` `planAutoBatches`, `batches.service.ts` `replanAutoBatches`, 0064; owner 2026-12-21)

**Why.** With one batch a sending day, a campaign's steady load is **batch size × emails per lead** a
day: today's first emails plus the follow-ups of the batches before. The owner's "Multi Intro" (16,509
leads, 5 steps on Days 1/3/5/7/9, one mailbox at 990 a day) had batches of 500. That is 2,500 a day
against 990. The planner put follow-ups first (`partialsFirst`) and pushed the rest to later days, so
Batch 4 stalled at 443/500, Batch 5 at 0/500, and every new batch made it worse. Typing 180 as the
batch size helped only from Batch 6 on.

**The switch.** `mailcrm_campaign.batch_auto` (0064, default **on**, for existing campaigns too). The
API field is `batchAuto` (create, update, duplicate; the create default is `true`). The panel's
checkbox **Plan batches automatically** is on Settings and New campaign. While it is on:
- the batch size field is hidden, and a `batchSize` sent through the API is stored but cuts nothing;
- a batch's time can't be edited: `PATCH …/batches/:batchId` is 409 `BATCH_AUTO` ("Batch times are
  worked out automatically. Turn off 'Plan batches automatically' in the campaign's Settings to set
  them by hand."). The panel hides the pencil;
- **Send now still works**, on any batch not yet gone.

**The rule** (`planAutoBatches`, pure, no database):
- **A day's capacity** = the sum over the campaign's sending mailboxes (not paused, still attached) of
  min(the mailbox's daily limit on that date, warm-up included (`effectiveDailyLimit`), the sends its
  window holds at its wait: window minutes ÷ wait + 1 (`windowSends`)). On today, the window part is
  what was sent today plus the grid minutes still ahead.
- **Usable a day** = floor(capacity × 0.9) (`AUTO_BATCH_HEADROOM`). The 10% stays free for a follow-up
  that slips a day; a day planned at exactly the limit would push every slip on to the next day for
  ever.
- **A batch's chain:** its day, then each step's `wait_days` sending days after the one before
  (`batchChain`, on placement.ts's own `nextBusinessDate`, so the dates are the planner's).
- **Batch size** = floor(the least usable on its chain ÷ emails per lead): 990 → 891 → **178** for the
  owner's campaign. During warm-up it is smaller by itself, and grows as the limit does. The last
  batch holds what is left.
- **Each batch goes on the first sending day**, after the day of the batch before it, where the load
  already there + its size fits the usable room on **every** day of its chain. Its sends are then added
  to the load before the next batch is placed. So while older batches' follow-ups drain, new batches
  start later, and after that it is one batch a sending day.
- **Nothing fits** (capacity 0, every mailbox paused or detached), or no day within 366 sending days
  (`AUTO_SEARCH_SENDING_DAYS`): the rest go into **one Manual batch** rather than a made-up date.
- The owner's campaign: 93 batches, 92 of 178 and one of 133, one a day, never over 890 a day
  (`mailcrm-batches.test.ts`).

**The re-plan** (job `replan_auto_batches`, dedupe key of the same name, so a burst of asks is one
run). One transaction under the queue lock, over every campaign with `batch_auto`, by priority, then
age:
1. **Locks:** the campaign row (`for no key update`), then its batch lock, the order a campaign edit
   takes them in (its update, then the batch lock).
2. **Take-back:** a lead goes back into the plan, and its slots are deleted, when its batch went **by
   its time** (or was 0060's `existing` Batch 1) **on an earlier local day**, it can still be sent to,
   it has **no email sent** in this campaign, and it has **no slot due before the end of today**. A
   batch sent with Send now is left as it is. This re-batches Multi Intro's stalled Batch 4 (57) and
   Batch 5 (500), and pre-0060 campaigns' leads that never started. A batch emptied by it is deleted,
   and the rest renumbered.
3. **The load:** the queue slots already on the campaign's mailboxes per local date (an overdue one
   counts on today), today's sends since local midnight, and what higher-priority automatic campaigns
   on the same mailboxes planned earlier in this run (shared out by each mailbox's room). A paused or
   not-started campaign holds no room for itself; Start asks for a re-plan.
4. **The plan:** the taken-back leads and every lead of a batch not yet gone, in the order they were
   added (`seq`). Only leads that can be sent to count toward a batch's size; the others ride along in
   the batch they fall in. The first day is today while the window is still open, else tomorrow, and
   never before the day after the last batch went. Each batch is at the window start.
5. **The cut** (`recutOpenBatches`, shared with a manual size change): open batches keep their ids in
   order (the Leads tab's batch filter), only changed times are written, extra batches are added, and
   empty ones are deleted and renumbered.
6. **The batch size** a full day holds (the steady size, 178) is written to `batch_size`: Settings
   shows it, and it is the size kept if Auto is turned off.
7. **After the commit**, a batch whose time has come is released at once (`requestBatchRelease`).

**What asks for a re-plan:** the end of every queue rebuild (`recalculate_global`, `recalculate_campaign`
in `queue/recalc.ts`, which every change to steps, mailboxes, limits, warm-up, window, sending days,
zone, pause and Start already asks for); leads added (`afterEnroll`, after its commit); batches
released by the sweep; Auto switched on; MailCRM's start and then every hour. Until it runs, leads
added are cut at the stored `batch_size` with default times, which are always ahead.

**Auto off** keeps the size Auto last worked out (unless a new size is sent with it) and the batches as
they are; from then on §5A.7 applies and the times can be edited.

**The panel** (Batches tab): "Automatic batches of up to 178 leads: 990 emails a day, 10% kept free,
÷ 5 emails per lead · times in America/New_York", from `GET …/batches`' `auto`
(`{ on, batchSize, dailyLimit, usablePerDay, emailsPerLead }`). Notes for no steps ("Write the first
email on Sequences: automatic batches are planned from the steps.") and no capacity ("No mailbox of
this campaign can send, so no batch has a time. …"). The time pencil is hidden; Send now stays.

**On deploy** (0064 turns Auto on everywhere): the first re-plan re-cuts Multi Intro's batches not yet
gone to 178 and takes back the 557 stalled leads of Batches 4–5. While Batches 1–3's follow-ups still
fill the next days, the first new batch may start a few days out: on the first day its 5 emails fit.

## 5B. Replies and the Inbox (Phase 4)

### 5B.1 Reading the mailboxes (`unibox/sync.ts`)

Zoho over IMAP (Quickly's SMTP-inbox sync):
- **What is read:** INBOX only, opened read-only, so nothing is marked as read in Zoho. A mailbox is
  skipped when `MAILCRM_IMAP_HOST` is blank or it has left `MAILCRM_MAILBOXES`. A paused mailbox
  keeps syncing, because its replies still matter.
- **How much:** the first sync reads the last 7 days; after that, every UID above the cursor, at most
  200 messages a run, **oldest first**, so the next run carries on. (Quickly kept the newest 200 and
  moved its cursor past the rest, losing them.) A changed UIDVALIDITY resets the cursor. Mail from
  the mailbox's own address is skipped: MailCRM mirrors what it sends when it sends it.
- **When:** every N minutes (Settings → Inbox sync, 1–60, default 5), picked up without a restart (fix).
  "Sync now" starts a run at once. One run per mailbox at a time, four mailboxes at once.
- **Show older** reads the days before the oldest synced message: 7 by default, up to 60.
- **Failures** fire `token_expired` (`imap_auth_failed` or `imap_sync_failed`) only when the
  mailbox's state changes, not every run while it stays broken (fix). The error shows in the Inbox
  from the first failed run.
  - **A server out of reach** (`imap_sync_failed`, e.g. "Failed to establish connection in required
    time") is told **once nothing has synced for 30 minutes or three runs, whichever is longer**, once
    per outage (fix, 2026-12-14, `shouldNotifySyncFailure`). On 2026-12-13 Zoho's IMAP server timed out
    on and off for about an hour on production and preprod alike. Each good run in between cleared the
    error, so each failed one after it posted a new "Mailbox sync failed": three on production, for a
    blip that lost nothing, since the next good run reads every UID above the cursor.
  - **A refused login** (`imap_auth_failed`), and a mailbox that has **never synced** (a wrong host or
    port), are told at once: neither fixes itself.
  - The notice says how long nothing has synced and the last error (`down_minutes`, `error`). Its tag
    in the panel reads "Mailbox connection failed" (it read "Mailbox login failed", which was wrong for
    a timeout).
  - `535` counts as a refused login only as a code of its own: as a bare substring it matched the
    digits of an address in a connection error.
- **Parsing:** `mailparser`, keeping only a real text part (no text made from the HTML, which leaked
  hidden preview text into snippets). The snippet (180 characters) drops quotes, signatures and
  preview text.

### 5B.2 Replies and bounces (`unibox/inbound.ts`)

Each new message, in Quickly's order:
1. **Thread:** the In-Reply-To / References of a message MailCRM holds (a send or an earlier
   reply), else of a campaign send's Message-ID; otherwise the message starts its own thread.
2. **A bounce report** (from `mailer-daemon@` or `postmaster@`, with a bounce-like subject): the
   recipient is read from `Final-Recipient`, then `X-Failed-Recipients`, then an address near a 5xx
   code. That lead becomes "bounced" in every campaign (except where it unsubscribed: fix) and its
   planned sends are dropped. `email.bounced` and `lead.status_changed` fire with the real old
   status (fix). A bounce never counts as a reply (fix).
3. **From a lead** (by address, else the one lead and campaign the thread belongs to): the thread is
   flagged as an unread lead reply and as **needing a reply** (`needs_reply`, 0063, TSB-24), and a reply is recorded once per campaign (active → contacted,
   planned sends dropped). `lead.replied` fires per campaign with its id (fix), the Inbox updates
   live, and the reply hooks run (AI classification comes in Phase 6).
4. **Otherwise** a message to a lead still marks the thread as a lead thread.

Mail MailCRM sends (campaign steps and Inbox replies) is written to the mirror as it is sent
(`unibox/store.ts`, `local-{sha1}` keys), since the sync never reads the Sent folder.

### 5B.3 The Inbox (`unibox/unibox.service.ts`, `unibox/broker.ts`)

- **The list:** every mailbox's conversations, newest first, 25 at a time. Leads only (the default)
  or all mail, and a lead-status filter with 12 values: the enrollment statuses, "replied", and the
  interests. A thread's lead status is the enrollment of the first campaign email sent in it
  (Quickly's mapping), so the filter only matches threads that began with a campaign email.
- **A conversation:** its latest 200 messages, with the lead and campaign it belongs to. Opening one
  marks it read.
- **Replying** goes out from the conversation's mailbox, threaded (In-Reply-To and References found
  automatically), and is mirrored at once.
- **Needs reply** (0063, TSB-24, 2026-12-15). Opening a conversation clears its unread dot, so a lead's
  reply that nobody answered used to disappear among the read threads. `mailcrm_thread.needs_reply`
  keeps it:
  - **On** when a lead's reply arrives (§5B.2 step 3), and again on every newer reply. Never for a bounce
    report or for mail that is not from a lead.
  - **Off** when someone replies from the Inbox (`sendFromUnibox`), or says **No reply needed**
    (`POST /unibox/threads/:id/needs-reply {needsReply:false}`); `{needsReply:true}` puts it back. Only a
    lead's conversation can need a reply (400 otherwise).
  - A campaign's own follow-up in the thread does **not** clear it (`mirrorSent` leaves the flag), and
    neither does reading the thread.
  - The list takes `needsReply=true` (lead threads waiting, newest first), every row carries
    `needsReply`, and the list always returns `needsReplyCount`: every lead thread waiting, whatever the
    other filters. A conversation returns `needsReply`.
  - 0063 backfills once: a lead thread whose newest message from the lead's own address has nothing
    sent after it.
- **Live updates** (Server-Sent Events, `GET /unibox/events`, through the panel's BFF):
  `unibox.thread.updated`, `unibox.notification` (a lead replied), `unibox.notification.count` (the
  unread count) and `unibox.sync` (a mailbox sync started or finished).

### 5B.4 Leads across campaigns (`leads.service.ts`, `interactions.ts`)

- **Filters** (Quickly's): `q` (email or name); `status`, an enrollment status any campaign has, or
  `invalid` (the address check) or `replied`; `badOnly` (invalid or risky check, an old invalid or
  bounced mark, or any bounced enrollment); `interest`, with `unset` for none. Status and interest
  together must match the **same** enrollment.
- **Bulk actions** take a selection: ids, or "all matching" minus exclusions, resolved with the same
  filters in batches of 1000.
  - Delete removes everything of the lead: enrollments, send log, replies, unsubscribe tokens and
    notifications (a single delete too: Quickly left notifications and tokens behind). Its Inbox
    threads stay, without the lead.
  - Set enrollment applies one status to every campaign and rebuilds the queue.
- **Recover:** a corrected address. The lead gets it (a 409 if another lead has it), its provider and
  pre-send answers are cleared, and every enrollment becomes active with no interest and no pause.
  With verification set up and on (Phase 6) the address is checked first (`verification_status`
  pending); otherwise the queue is rebuilt at once. A recovery CSV has `id` (or `lead_id`) and
  `email` columns, or those as the first two columns.
- **Export:** id, email, name, verification, campaigns, enrollments (JSON), earliest enrollment,
  then every custom field. `leads_bounced_invalid.csv` for the bad list, else `leads_export.csv`.
- **A lead's interactions:** its campaign sends, reply marks, and **every message between it and the
  mailboxes** found in the mirror (sender, To or Cc), each linked to its Inbox conversation.

## 5C. Analytics, notifications and health (Phase 5)

### 5C.1 Analytics (`analytics.service.ts`)

What counts (Quickly's definitions):
- An email counts on the day it was sent, and an open or a click on the day it happened.
- "Unique" opens and clicks are distinct IP addresses per day. The chart shows them as dashed lines.
- A reply counts unless the lead's interest in that campaign is out-of-office or auto-reply.

Changes from Quickly:
- **Days are the owner's days (fix).** The panel sends the browser's time zone (`tz`), and days are
  cut at that midnight. Quickly cut at UTC midnight, so a morning in India showed under yesterday.
  Without `tz` the API uses `DEFAULT_TIMEZONE`.
- **Rates can't pass 100% (fix).** The open and click rates are the share of the emails sent in the
  range that were opened or clicked (`emailsOpened` / `emailsClicked`, from each email's flags),
  as Quickly's campaign stats do. Quickly's Analytics page divided every open and click by the
  emails sent, so a forwarded or re-read email could push it over 100%. The reply rate is the
  range's replies over its sends, as in Quickly.

The **Analytics page** (`/mailcrm`):
- **Date range:** Last 7 days (the default), Last week (Monday to Sunday), Last 30 days, Last month,
  Last 90 days, or Custom (from / to). "Today" is MailCRM's clock, so the Dev time offset moves the
  presets too.
- **Campaign picker:** a search box (250 ms) that picks up to 50 campaigns as chips, with the
  keyboard too (↑ ↓ Enter Esc). None picked means every campaign.
- **KPIs:** emails sent, reply rate and click rate.
- **Daily activity chart:** six lines.
  - The legend turns a line on or off, and a line that is zero all through starts off.
  - Ctrl or ⌘ + scroll zooms around the day under the pointer, down to 3 days; so do the + and −
    buttons. A plain scroll still scrolls the page (Quickly took every scroll over the chart).
  - "Daily figures" opens a table with every number, so nothing depends on hovering or on telling
    colours apart.
- **Campaign table:** the campaigns that sent in the range.
  - Search, sort (most sent, most replies, most clicks, name), 50 a page.
  - Columns: leads emailed, sent, still queued, progress (all-time sent over sent plus queued),
    replies, and the reply, open and click rates.
  - Each name opens that campaign's Analytics tab.

A **campaign's Analytics tab** has the same range picker and chart, plus:
- six KPIs: leads emailed, emails sent (and queued now), replies (with all-time bounced and
  unsubscribed), and the open, reply and click rates. A rate whose tracking is off says "Not tracked";
- **Step analytics:** each step's sent, opened, clicked and replied counts, and Opportunities (its
  emails to leads marked interested, as Quickly counts them). An A/B step expands into its own copy
  and each variant, and a variant can be turned on or off from there;
- **Sent emails:** 100 a page, with Quickly's 8 filters (all, opened, clicked, replied, interested,
  not opened, bounced, unsubscribed).

### 5C.2 Notifications (`notifications.service.ts`)

- **Delivery:** every MailCRM event (18 of them) except `email.sent` becomes a
  `notification_dispatch` job, so sending, tracking and syncing never wait for it, and a restart
  doesn't lose it. The job:
  - writes one in-app notification for each owner, in one transaction;
  - then emails each owner who turned email on, if the event is one they picked (none picked means
    all of them).
- **A sent email makes no notification** (owner, 2026-12-11), in the app or by email:
  - **Why:** a campaign of 50 emails made 50 "Email sent" notifications, one after another, and buried
    the ones that need a look.
  - **Where:** `SILENT_EVENTS` in `notifications.service.ts`. It is checked where the job is queued,
    and again in the job, so a job queued before the change writes nothing.
  - **Still sent:** webhooks still get `email.sent`.
  - **Where sends show:** Schedule and the campaign's Analytics list every send.
  - **Preferences:** the email preferences don't offer the event (they have no screen since later
    that day; see Emails below).
  - **Old rows:** "Email sent" notifications made before the change stay in the list, under the Email
    category, until they are deleted or reach 90 days.
- **Emails:**
  - **No screen since 2026-12-11 (owner):** the Notifications page's Preferences tab and Settings'
    Notifications card went with the Features tab (§1, §8). The emails, their settings and
    `GET|PUT /notifications/config` are unchanged, and stay off unless switched on through the API
    (preprod: off). What follows is what the API still does.
  - Each owner sets the address, since admins sign in with a mobile number.
  - At most N an hour (1–100, default 10). A send that fails doesn't use one of the N.
  - They are sent from the mailbox the owner picks, or the first mailbox that can send. Quickly
    used the owner's Google or Microsoft login, which MailCRM doesn't have.
  - They are plain text, with a link into the panel when `MAILCRM_PANEL_URL` is set (§10).
  - A failed email is logged and not retried, so a retry can never write the in-app rows twice.
- **Texts:** Quickly's, with its slips fixed:
  - `email.sent` said "a campaign" even when it knew the name;
  - a status change read keys no sender filled ("from — to —");
  - `lead.verification_changed` read as an AI label;
  - opens and clicks named the lead by its id instead of its address.
- **Categories:** Email (4 events, `email.sent` only for rows made before 2026-12-11), Leads (9,
  including `lead.verification_changed`) and System (5, including `feature.error`). Quickly couldn't pick those last two events in its preferences.
  The API still filters by them (`category`), for API keys and n8n. The page doesn't since 2026-12-15:
  it is split by type (below).
- **The Notifications page** (All · Unread, kept in `?tab=`; Preferences went on 2026-12-11, and an
  old `?tab=preferences` opens All):
  - search, the type pills, 50 at a time with "Load more", and a refresh every 30 s while the
    tab is visible;
  - **split by type** (owner, 2026-12-15). A campaign of 1,000 emails made hundreds of "Email opened"
    notifications, and the replies were lost among them.
    - **The pills:** one per type ("Email opened", "Link clicked", "Lead replied", "Mailbox connection
      failed", …), each with its count, after "All". They replaced the Email / Leads / System pills.
      A type with none has no pill. The order is fixed, most-used first (`EVENT_FILTER_ORDER` in
      `notification-utils.tsx`); a type it doesn't know goes last.
    - **The counts** (`byEvent` on `GET /notifications`) follow the tab and the search, but not the
      picked type: picking one never zeroes the others. On Unread they count unread ones.
    - **"Mark these as read"**, shown while the picked type has unread ones, marks that type read
      within the search (`POST /notifications/read-all` with `event` and `q`).
    - **"Delete these"** asks first ("4 "Link clicked" notifications will be deleted…"), then deletes
      what the list shows: that type, within the search, and on Unread only the unread ones
      (`POST /notifications/bulk-delete`). The page then goes back to All. The API refuses a bulk
      delete without a type, so no request can empty the whole list.
    - With no type picked, "Mark all as read" marks everything read, as before.
    - Both act on exactly what the list shows, because the list, the counts and both actions build
      their filter in one place (`matchSql` in `notifications.service.ts`).
  - clicking one marks it read and opens its lead, campaign or mailbox (fix: Quickly's link went
    to a page that doesn't exist). A feature error opened Settings → AI or Settings → Email
    verification (Phase 6); since those went (2026-12-11) it opens nothing, and the notification
    says what failed. Each one can be deleted, and "Mark all as read" clears them all;
  - `**bold**` and `*italic*` in a message are shown as such (Quickly showed the asterisks). Nothing
    else in a message is read as markup, so a lead's name or a subject line can't inject any;
  - the unread count shows on the Notifications tab and in the sidebar badge, and updates as soon
    as something is read.
- **Retention:** notifications older than 90 days are deleted (§5C.4).

### 5C.3 Health (`health.service.ts`, the panel's `health-checks.ts`)

- **The API:** `GET /health` returns raw facts, cached for 15 seconds (`?refresh=true` skips the
  cache). The panel turns them into check cards, as Quickly does, so a wording change never needs
  an API deploy.
- **The checks:** 5, where Quickly had 11. Google OAuth and Microsoft OAuth are gone with the Zoho
  decision (§1); custom tracking domains and Beacon relays went with those features (§5E.3), and
  AI features and email address checks with their screens (2026-12-11, §1). `GET /health` still
  reports the AI features and verification (`aiFeatures`, `emailVerification`); the panel doesn't
  show them.

  | Check | Warning or error when |
  |---|---|
  | Sending (SMTP) | No mailbox; a mailbox failing to send, or with a last send error (error); one whose health is unknown or whose last test failed (warning). A mailbox never tested shows "Not checked yet", not "failed" (fix). |
  | Mailbox status | A mailbox paused, or no longer in `MAILCRM_MAILBOXES` |
  | Inbox and replies | IMAP not set up; a mailbox's last sync failed (error); a first sync still running |
  | Active settings | Test mode on (no link since 2026-12-11: the banner turns it off), or `MAILCRM_TEST_TO` diverting every send |
  | Scheduling engine | The fallback planner in use, or unresolved queue incidents |

- **On the page:**
  - each card lists its issues with a fix and a "Fix it" link: the mailbox (`?mailbox=`) or the
    Settings section (`?section=`). Fix: Quickly's deep links lost the section;
  - a check can be muted, and the mutes are kept in this browser (`localStorage`). The overall
    banner and the Health tab's dot show the worst check that isn't muted;
  - the data refreshes every 5 minutes while the tab is visible, and on "Refresh".

### 5C.4 Retention (`retention.ts`)

Quickly's bounded sweep, nightly at 03:15 on the owner clock:
- opens and clicks older than 365 days, and notifications older than 90 days, are deleted;
- deletes run in batches of 5000, each its own statement, so a big table never holds one long
  transaction;
- the windows are code constants. A window of 0 turns that part off.

## 5D. AI, email verification, webhooks and known IPs (Phase 6)

### 5D.1 AI reply classification (`ai/providers.ts`, `ai/classifier.ts`)

- **What it does:** when a lead replies, the reply is labelled interested, not interested,
  unsubscribed, out of office, wrong person or auto-reply. This is Quickly's "Reply Interest
  Classifier". It runs as a job once the reply is stored, so the sync never waits for the
  provider.
- **The provider, model and key come from the backend env (owner, 2026-12-11):**
  - Groq, with `AUTOFILL_API_KEY` and `AUTOFILL_MODEL` (default `openai/gpt-oss-120b`): the key the
    platform already holds for the admin store autofill
    ([store-autofill-from-link.md](./store-autofill-from-link.md)).
  - Settings has no provider, model or key inputs any more. Changing them means editing the env and
    restarting the backend.
  - `AUTOFILL_ENABLED` is the store autofill's switch and doesn't gate the classifier. The classifier's
    own switch is its setting (`POST /settings/ai/:id`), and switching it on doesn't turn the autofill
    on.
  - With the key blank, the classifier can't be switched on, and one already on does nothing.
  - **Why:** the owner didn't want a second key typed into the panel when the backend already has one.
  - **Before:** Quickly's provider picker (19 providers), model list and a sealed key per feature,
    built in Phase 6. Those settings are no longer read; the feature's next save drops them from its
    row. The provider registry (`ai/providers.ts`, all 19 request shapes) stays, so moving to another
    provider later is an env change plus a line in `AI_ENV` (`classifier.ts`).
- **No screen since 2026-12-11 (owner):** the AI card went with Settings' Features tab, and Health's
  AI check with it (§1). What stays:
  - the routes (§7: `GET /settings/ai`, `POST /settings/ai/:id`, `POST /settings/ai/:id/verify`),
    their place in the API keys' `settings` area and the n8n node's AI operations;
  - the classifier itself, which runs only while switched on. Preprod has it off. Switching on and
    the test still work as below, through the API.
- **Settings → Features → AI (removed)** was:
  - A card per feature: the on switch, then Provider (Groq), Model (`AUTOFILL_MODEL`'s value) and API
    key ("Set" or "Not set"), read-only, each naming its env variable. The key itself never reaches
    the panel, masked or not; the API says only `apiKeySet`.
  - **Switching on** runs **Test connection** first (one short prompt, "Say 'Hello'") unless the env's
    current settings already passed one, and refuses with the provider's error (400) when it fails.
    Switching off never calls the provider. (The API still does this.)
  - **Test connection** can also be run by itself. What passed is remembered as a keyed fingerprint
    of the env settings, so a changed `AUTOFILL_MODEL` or key reads as "not tested" until the next
    test.
- **The call:**
  - The system prompt is Quickly's, word for word.
  - The user message follows Quickly's layout:
    - the conversation's last 50 messages, oldest first, each cut at 1500 characters;
    - without a conversation, the first campaign email (2000 characters);
    - then the reply (4000 characters).
  - It is sent at temperature 0. A model that refuses a temperature is asked again without one,
    and remembered.
- **Reading the answer:**
  - The labels are checked in Quickly's order, so "not_interested" is never read as "interested".
  - Also accepted (fix): spaces or hyphens instead of the underscores, "uninterested", and a
    `<think>` block before the answer.
  - An answer with no label changes nothing.
- **Effects,** in each campaign the reply belongs to:
  - **unsubscribed or wrong person:** the enrollment takes that status, its interest is cleared,
    and its planned emails are dropped. A bounced or unsubscribed enrollment keeps its status;
  - **any other label** sets the interest. Not interested and out of office stop the sending
    (§5A);
  - then the enrollments are planned again and `lead.<label>` fires for each campaign.
    `lead.status_changed` fires too when an enrollment ended (new: Quickly fired only the label).
- **Errors:**
  - The provider's error is kept as the feature's last error, at most 500 characters, with the key
    replaced by `***`. Settings and Health show it.
  - `feature.error` fires.
  - The reply itself was already handled, so the job doesn't retry. The next success clears the
    error.

### 5D.2 Email verification (`verification.ts`)

- **What it does:** a lead's address can be checked before it is emailed. The result is kept on the
  lead:
  - **valid, catch-all or unknown:** sent as usual;
  - **invalid or risky:** never sent, and its planned emails are dropped;
  - **pending:** waiting for its check, so not sent yet.
- **Provider: Mailtester Ninja only, with the key from env (owner, 2026-12-11):**
  - The key is `MAILCRM_MAILTESTER_API_KEY` (§10), read on every use, like the AI classifier's Groq
    key. It is never stored, shown or logged. `MAILCRM_MAILTESTER_URL` points verification at a
    stand-in, in tests only.
  - 15 s per request and 3 tries; a 429 waits 3, then 6, then 9 s.
  - Quickly's mapping: Catch-All is catch-all; ok, Accepted or Limited is valid; Low Quality or
    Low Deliverability is risky; anything else is invalid.
  - **Fix:** an answer without a verdict, or one about the key or credits, is "unknown". Quickly
    marked those leads invalid, so one bad key blocked a whole list.
  - **Removed (2026-12-11):** Quickly's custom API ("My own API"), with
    `/settings/email-verification/test-custom`. It took a URL with `{email}`, a dot path to the
    result and the good and bad values, set up in a five-step wizard with a test of up to 20
    addresses. A settings row saved before keeps its provider, its key and the custom URL (both
    sealed) until the next save, which drops them. Nothing reads them.
- **No screen since 2026-12-11 (owner):** the panel no longer shows email verification anywhere (§1):
  - gone: the Settings card (with the Features tab), Health's check, and on the leads screens Verify
    all, "Verify emails after adding", the Verified filter pills and the result badge on each lead
    (a campaign's Leads tab, the Leads list and a lead's page);
  - the panel never asks for a check: an add or import sends no `verifyEmails`, and a recovery sends
    `verifyEmail: false` (the API's own default for a recovery is a check);
  - what stays: the routes (§7), their place in the API keys' `settings` and `campaigns` areas, the n8n
    node's verification operations, the job and the result on each lead. A lead marked invalid still
    counts as bad (Leads → Bounced & invalid), for instance from a CSV's
    `email_verification_status` column. Preprod has verification off and no lead checked.
- **Settings → Features → Email verification (removed)** was:
  - **What it shows:**
    - the on switch and the service (Mailtester Ninja);
    - the key's state: "Set from `MAILCRM_MAILTESTER_API_KEY`", or a warning that it isn't set;
    - Test connection and the last error.

    It has no key or URL input.
  - **Switching on** runs the connection test first, on one known address, unless this key already
    passed one. The pass is kept as a fingerprint of the key (`testedFp`), never the key itself. A
    test passes only when the answer has a verdict.
  - **No key:** switching on and Test answer 400 and name the variable.
  - **A key removed after switching on:** verification counts as off. Nothing is checked, and
    Health warns.
  - **A new key** shows as untested until Test connection passes. It doesn't switch verification
    off.
  - **A campaign's Verify** showed only when verification was on and the key set.
- **When leads are checked** (through the API since 2026-12-11; the panel's buttons are named as they
  were):
  - **Campaign → Leads → Verify all** (`POST /campaigns/:id/leads/verify`) checks the leads never
    checked. When there are none, the panel offered to check them all again (`?reverify=true`). A
    re-check writes only a changed result, and fires `lead.verification_changed` for each change
    (Quickly fires it only on a re-check too).
  - **"Verify emails after adding"** (`verifyEmails=true`), on a manual add or an import.
  - **Recovering a lead** with a new address (§5B.4), unless the request says `verifyEmail: false`
    (the panel does): the new address waits as pending until it is checked.
  - While verification is off, or on without a key, Verify all answers 409 `VERIFICATION_OFF`. Its
    message says which of the two it is, and names the route that switches it on, since it has no
    screen (2026-12-11). A lead that arrives as pending goes back to unverified
    (fix: nothing would ever check it, and pending is never sent).
- **The run:**
  - One lead at a time, in jobs of about 20 seconds each. The job runner does one job at a time,
    so a long list can't hold up webhooks or queue rebuilds.
  - Each job plans the leads it found sendable, so the first results go out without waiting for
    the whole list (Quickly flushed every 60 seconds).
  - **Fix:** after 5 failed checks in a row (the provider is down, or the key stopped working), the
    run stops. The leads not checked yet go back to unverified and are sent as usual. The error is
    kept as the last error, and `feature.error` fires once. Quickly kept trying every lead.

### 5D.3 Webhooks (`webhooks.ts`)

- **What it does:** every MailCRM event (the same 18 as notifications) can be sent to the owner's
  own endpoints. A webhook gets every event, or the ones picked. A webhook set to every event also
  gets events added later.
- **The request:** a POST of `{"event", "data", "timestamp", "delivery_id"}`, with these headers:
  - `Authorization: Bearer <secret>` (Quickly's), when a secret is set;
  - `X-MailCRM-Signature: v1=<hex HMAC-SHA256 of "<timestamp>.<body>">`, with the same secret
    (new, the same scheme as the pre-send hook);
  - `X-MailCRM-Timestamp` (Unix seconds), `X-MailCRM-Event` and `X-MailCRM-Delivery`.

  `<` and `>` are removed from every string, as in Quickly.
- **Delivery:**
  - One job per webhook per event, with a 10 s timeout.
  - Only a 2xx answer counts (fix: Quickly counted a redirect); redirects aren't followed.
  - A failure is retried, up to 5 tries, with the same `delivery_id`, so a receiver can drop a
    repeat.
  - A webhook switched off or deleted in the meantime gets nothing.
- **Addresses:**
  - https only.
  - Checked when saved: a name that doesn't resolve yet is accepted, as in Quickly. Checked again
    on every request.
  - An address on the API's own machine is allowed only in development mode.
- **No screen since 2026-12-11 (owner):** Settings no longer shows webhooks. What stays:
  - the routes (§7), their place in the API keys' `settings` area and the n8n node's Webhook
    resource;
  - deliveries to any webhook made before. Preprod had none.

  The bullet below is what the screen did.
- **Settings → Integrating → Webhooks (removed):**
  - **Add:** URL, secret, description, and every event or a picked set. The events are grouped as
    in the notification preferences, with a select-all per group. An empty pick is refused.
  - **Each webhook** shows an on/off dot and its events, with these actions:
    - Enable / Disable, labelled by what it does (fix: Quickly's always said "Enable");
    - Edit in place (the secret is kept unless replaced or removed);
    - **Test:** a `test` event, showing what the receiver answered;
    - **Simulate:** any event's sample payload, marked `test: true`, with the payload shown;
    - Delete.
  - The secret is stored sealed and never returned (fix: Quickly returned it with every webhook).
  - An example of the request, with the headers and how to check the signature.

### 5D.4 Known IPs (`known-ips.ts`)

- Opens and clicks from the owner's own addresses aren't counted (§5A.3).
- **The heartbeat:** while the owner uses MailCRM, the panel registers their address, at most once
  every 15 minutes per tab. It lasts 7 days from the last visit. A permanent entry stays permanent.
- **Which address:** the API only sees the panel's server, so the panel passes the browser's
  address in `X-MailCRM-Client-IP` (§3). It only decides which entry is "you" and what the
  heartbeat registers, which the owner could add by hand anyway.
- **No screen since 2026-12-11 (owner):** the list is no longer on Settings. The heartbeat (in
  `McTabs.tsx`) and the skip both stay, so the owner's own opens and clicks are still left out. The
  list can still be read and edited through the API (§7) and the n8n node.
- **Settings → General → Known IPs (removed)** opened the list:
  - add a permanent address (IPv4 or IPv6), checked in the browser and again on the server, and
    written one way so it matches its opens;
  - "(you)" marks the current one, and automatic entries show when they expire;
  - remove.

## 5E. Operations (Phase 7)

### 5E.1 API keys (`api-keys.ts`, `api-mount.ts`)

Scripts, the n8n node (§5E.6) and MCP clients (§5E.2) reach MailCRM with an API key instead of an
owner session.

- **The mount:** `/api/v1/mailcrm-api/*` answers the same routes as the panel's
  `/api/v1/admin/mailcrm/*`, with the same bodies and answers. A request goes through, in order:
  - the limit on rejected keys;
  - the key check;
  - the per-key limit;
  - the scope check.

  `GET /me` and `/mcp` come before the scope check (`/me` works for any valid key; each MCP tool
  checks its own scope).
- **The key:** `mc_` followed by 48 random bytes in base64url (67 characters).
  - It is shown once, in the answer to Create.
  - Only its first 12 characters (the prefix, for the list) and an HMAC-SHA256 of it are stored.
    The HMAC key is derived from `ENCRYPTION_DATA_KEY`.
- **Sending it:** `X-API-Key: mc_…`, or `Authorization: Bearer mc_…`.
  - No key, an unknown one, or a revoked or expired one: 401.
  - A panel token in place of a key gets a 401 that says so.
- **Who it acts as:** the admin who created it, and only while that admin is active and an owner.
  A removed or demoted admin's keys stop working on the next request.
- **Scopes** (fix: Quickly stored scopes and never checked them). There are 18 scopes in 10 areas:
  - campaigns, leads, mailboxes, unibox, schedule, notifications, settings and backup have
    `:read` and `:write`;
  - analytics and health are read only.

  How a request is matched:
  - The area is the first part of the path; `smtp/…` counts as mailboxes.
  - GET, HEAD and OPTIONS need `:read`; any other method needs `:write`.
  - Two exceptions: `POST /health/queue-mode` needs `settings:write`, and
    `POST /settings/backup/download` needs only `backup:read`.
  - A key lacking the scope gets 403 `MISSING_SCOPE`.
  - Some paths no key can reach (403 `FORBIDDEN`), whatever its scopes:
    - the key routes themselves, so a key can't make more keys;
    - the three restore steps, and staging a stored copy for a restore: only the owner, signed in,
      can do those, and the 403 says so. Until 2026-12-11 it said "done from the panel", but the
      panel has had no restore screen since then (the key form's Backups area followed);
    - any path not in the map, so a route added later is closed to keys until it is mapped.
- **Limits:**
  - at most 50 active keys per admin (409 `API_KEY_LIMIT`);
  - an expiry of 1–3650 days, or none. An expired key stays in the list, marked expired;
  - 30 rejected attempts per 10 minutes per address;
  - 600 requests a minute per key, on top of each route's own limit.
- **The list:** name, prefix, scopes, created, expires and last used (written at most once a
  minute). Revoke is soft: the row stays, marked revoked.
- **Settings → Integrating → API keys:** create, with a name, an expiry, and None / Read /
  Read & write per area (or a preset). The key is shown once with Copy. The list has Revoke.
  - Since 2026-12-11 Integrating holds only API keys and the pre-send hook.
  - The "MCP tools" preset is gone with the MCP section; ticking `leads` and `campaigns` gives the
    same.
  - The example address comes from `/settings/server-info` (`<baseUrl>/api/v1/mailcrm-api`).
- `GET /me` describes the key making the request: id, name, prefix, scopes, created, expires,
  last used, revoked and expired. The n8n credential test uses it.

### 5E.2 MCP (`mcp.ts`)

Quickly's MCP server for leads, for AI tools such as Cursor or Claude.

- **Endpoint:** `POST /api/v1/mailcrm-api/mcp`, behind the API key.
  - Streamable HTTP, without sessions or a server-sent stream: each POST gets a plain JSON
    answer. GET and DELETE get 405.
  - The server is named `mailcrm-leads`. It speaks protocol versions 2025-11-25, 2025-06-18,
    2025-03-26 and 2024-11-05; an unknown version asked for is answered with the newest.
  - When `CORS_ALLOWED_ORIGINS` is set, a request whose `Origin` isn't in it is refused (403). This
    is the transport's guard against DNS rebinding. Clients outside a browser send no `Origin`.
  - Batches of up to 50 messages. The methods are `initialize`, `ping`, `tools/list` and
    `tools/call`.
- **Tools** (Quickly's five). `tools/list` shows only the ones the key's scopes allow:

  | Tool | Scope | Input |
  |---|---|---|
  | `list_leads` | `leads:read` | `q`, `status`, `bad_only`, `interest`, `page`, `page_size` (≤500) |
  | `get_lead` | `leads:read` | `lead_id` |
  | `update_lead` | `leads:write` | `lead_id`, and `name`, `enrollment_status` or `custom_data` |
  | `delete_lead` | `leads:write` | `lead_id` |
  | `add_campaign_leads` | `campaigns:write` | `campaign_id`, `leads` (1–10,000 of `{email, name?, custom_data?}`), `skip_duplicates`, `verify_emails` |

  A failing tool, or one the key's scopes don't allow, answers with `isError: true`.
- **No screen since 2026-12-11 (owner):** Settings no longer shows the MCP setup. The endpoint
  works as before with an API key, and `GET /settings/mcp-setup` still returns the endpoint, the
  tools and the client configurations.
- **Settings → Integrating → MCP (removed)** showed the endpoint, the tools, and a Cursor
  configuration to copy. It came either direct (the URL with an `X-API-Key` header) or through
  `mcp-remote`.

### 5E.3 Where tracking links point (`config.ts`)

Every email's open pixel, tracked links and unsubscribe link (and its `List-Unsubscribe` header)
use the API's own public address: `MAILCRM_PUBLIC_BASE_URL`, else `APP_BASE_URL`, plus
`/api/v1/public/mailcrm` (`trackingBase()`). **Settings → Mailbox → Edit → Tracking** only shows
that address; there is nothing to choose.

- **Removed (owner, 2026-12-11):** Quickly's two other choices.
  - **Beacon relay:** a small server the owner would run on a hostname of their own, answering the
    pixel and links itself and posting each event back, signed.
  - **DNS setup:** a hostname of their own (`track.brand.com`) with a CNAME to the API, which then
    needed a certificate for that name from a proxy that asks `tls-ask` first.
  - **Why:** both exist so that a shared app's address doesn't carry its customers' links. Here the
    emails come from `support@tejotime.com` and the links from `api.tejotime.com`, the same domain,
    already public on HTTPS. A separate hostname would add a server or a certificate setup and gain
    little: domain blocklists judge `tejotime.com` as a whole.
- **What went with them:**
  - the setup routes: `/mailboxes/:id/beacon/*`, `/settings/register-tracking-domain-pending` and
    `/settings/verify-tracking-domain`;
  - the public routes: `tls-ask`, `tracking-probe` and the Beacon intake (`/api/beacon/ingest`), all
    404 now;
  - the guard that answered only tracking links on a tracking hostname;
  - the links registered with a relay before each send;
  - Health's two cards;
  - `trackingDomain` on a mailbox edit (now a 400) and on the mailbox answer, `MAILCRM_TRACKING_CNAME_UI`,
    and the n8n node's Verify Tracking Domain.
- **What stays:** the columns (`mailcrm_mailbox.tracking_domain`, `beacon_*`, and 0057's
  `beacon_inbox_id`) and the table `mailcrm_tracking_domain_pending`.
  - Preprod already has them, so no migration drops them.
  - Nothing reads them: a mailbox set up before the removal simply uses the app address. The
    tracking smoke proves this with both columns filled in.
- **On a local API** the address is `http://localhost:8080`, which no mail app can reach, so
  opens and clicks are only counted once the API is public (§14).

### 5E.4 Addresses behind proxies (`client-ip.ts`)

The address of the person opening an email or clicking a link decides two things: whether a known
IP is skipped (§5D.4), and the public routes' per-address limits.
- **`MAILCRM_TRUSTED_PROXIES` blank** (the default): Express's `req.ip`, with `trust proxy` set to
  one hop.
- **Set** (comma-separated IPs or CIDRs): the headers are believed only on a connection from one of
  those addresses. They are read in Quickly's order:
  1. `CF-Connecting-IP`;
  2. `True-Client-IP`;
  3. `X-Forwarded-For`, read from the right past the listed proxies;
  4. `X-Real-IP`;
  5. `Forwarded` `for=`, read from the right.

  Without any of them, the connection's own address is used. An entry that isn't an IP or a CIDR
  is ignored, with a warning in the log.
- The panel's own `X-MailCRM-Client-IP` (§3) is separate: it reaches the admin routes only, and an
  API-key request has it removed.

### 5E.5 Backups (`backup.ts`, `backup-format.ts`, `backup-cron.ts`)

Quickly's Settings → Backup & restore, for MailCRM's own data.

- **What is in a backup:** every `mailcrm_*` table except the job queue and the import files.
  - The rows are read as JSON lines from one snapshot, then gzipped.
  - `pg_dump` isn't used: the database is shared with the rest of TejoTime.
  - Mailbox passwords are never in a backup, since they live in env.
- **The file** (`.mcbk`, Quickly's `.qbk` layout):
  - The header holds the magic `MAILCRMBK\x01`, a flag for whether it is encrypted, and a password
    hint of up to 200 characters.
  - **Plain:** a manifest (table counts) and the body.
  - **Encrypted** (a password of at least 8 characters):
    - The manifest and body are encrypted with AES-256-GCM (12-byte nonce, 16-byte tag), under a
      key from PBKDF2-SHA256 with 390,000 iterations and a 16-byte salt. Everything before the
      salt is bound in as additional data.
    - An unencrypted preview is kept for the restore summary, with the mailbox addresses masked.
- **No screen since 2026-12-11 (owner).** Settings no longer shows Backups or its encryption card.
  The routes (§7) and `backup-cron.ts` stay.
  - **Backups:** an API key with the `backup` scopes can still change the settings, run a backup,
    and list, download and delete copies. A schedule set before keeps running. Preprod had none:
    no `backup` setting.
  - **Restore** now has no screen at all. Its three steps, and staging a stored copy for them,
    answer only to the owner's own sign-in (the admin token), never an API key. A key gets 403
    `FORBIDDEN`, "Only the owner, signed in, can restore a backup; an API key cannot do it".

  The bullets below are what the screen did.
- **Settings → Setup → Backups (removed):**
  - **Schedule:** a 5-field cron (default `0 3 * * *`) on `DEFAULT_TIMEZONE`.
  - **Keep copies:** the newest 10 are kept in the private bucket (`S3_*`) under
    `mailcrm/backups/`. They can be listed, downloaded and deleted. There is no copy on local
    disk: the API hosts wipe their disk on every deploy.
  - **Send to a webhook:** a multipart POST with the file in the `file` field and the saved
    `Authorization` header (stored sealed), 120 s timeout. The address is checked like every
    owner-typed URL (§9).
  - **Encryption:** the password (stored sealed) and its hint.
  - **Run now:** one backup at a time (409 `BACKUP_RUNNING`). A failed scheduled run fires
    `feature.error`.
  - **Download:** with a one-off password, with the saved password, or plain.
- **Restore,** in three steps (the panel only, never with an API key):
  1. **Upload** the file (1 GB at most), or pick a stored copy. The answer is a summary of the
     backup beside the current data, readable without the password.
  2. **Check:** the password, if the file has one. Every line is decrypted and parsed. The answer
     is a confirmation token.
  3. **Execute:** the token works once, and tokens last 15 minutes. Then, in one transaction:
     - every MailCRM table is replaced (the backup settings themselves are kept);
     - waiting jobs are dropped.

     After the commit, the env mailboxes are synced again and a queue rebuild is requested. The
     panel reloads.

     The transaction waits up to 15 seconds for a queue rebuild or a send to finish; past that,
     409 `MAILCRM_BUSY`.

### 5E.6 The n8n node (`n8n-nodes-mailcrm/`)

A community node for n8n, on the API-key mount. Its README is written for the people who install
it.
- 15 resources and 123 operations. The parity table maps 101 of Quickly's 111 operations, leaves
  out 10 with a reason, and adds 23 of its own. Two of the 10 were dropped on 2026-12-11: Verify
  Tracking Domain (§5E.3) and Test Custom Verification (§5D.2). It can be used as an AI-agent tool.
- **The credential:** the API's address (`/api/v1/mailcrm-api` is added) and an API key, sent as
  `X-API-Key`. Its test is `GET /me`.
- It has no backup or API-key operations. Keys are made in the panel. Backups have had no screen
  since 2026-12-11 (§5E.5).
- **Its checks:**
  - `test/static.mjs` checks that the node's description holds together and that the parity table
    is complete;
  - `test/live.mjs` runs every resource against a running API (`MAILCRM_TEST_URL`,
    `MAILCRM_TEST_KEY`).

### 5E.7 Help, tour and deliverability tips (panel)

- **Help menu** in the MailCRM header, on every page:
  - **App tour:** starts the tour again;
  - **Deliverability tips;**
  - **About & docs:** the version and mode, where this guide is, and a button that copies those
    details for a report. Quickly's "Report a bug" opened an issue on its author's GitHub.
- **The tour:** seven steps (welcome, mailboxes, campaigns, leads, scheduling, tracking,
  analytics), each with its highlights and a tip.
  - It has progress dots that can be clicked, and Skip, Back, Next and "Get started".
  - The keys ←, →, Enter and Escape work.
  - It opens by itself the first time MailCRM is used in a browser. Finishing or skipping it is
    remembered there (`localStorage`).
  - Since 2026-12-11 it doesn't mention email verification or AI reply labels, which the panel no
    longer shows (§1): the Leads step lost its verification highlight and its tip says to clean the
    list, and the last step lost "AI labels replies".
- **Deliverability tips** (`/mailcrm/deliverability-tips`): 4 topics with 17 numbered rules, as an
  accordion, and a quick-reference table of safe and dangerous levels (bounce rate, complaint
  rate, sends per day, follow-ups, warm-up). The page is static, with no API call. The rule "Clean
  the list before the first send" no longer points at Settings → Features → Email verification
  (2026-12-11): it says to take dead addresses out before importing.
- **The test-mode banner:** shown on every MailCRM page while test mode is on (fix: Quickly's read
  the wrong field).

## 6. Data and secrets

### 6.1 Tables (0053, 0055, 0056, 0057, 0060, 0063)

| Area | Tables |
|---|---|
| Settings | `mailcrm_setting` |
| Mailboxes | `mailcrm_mailbox`, `mailcrm_mailbox_health`, `mailcrm_sync_state` (IMAP cursor per folder: UIDVALIDITY, last UID) |
| Leads and campaigns | `mailcrm_lead`, `mailcrm_campaign`, `mailcrm_campaign_mailbox`, `mailcrm_step`, `mailcrm_step_variant`, `mailcrm_campaign_lead`, `mailcrm_custom_email` |
| Queue and sending | `mailcrm_queue_slot`, `mailcrm_email_log`, `mailcrm_job`, `mailcrm_queue_incident` |
| Tracking | `mailcrm_tracked_link`, `mailcrm_email_open`, `mailcrm_email_click`, `mailcrm_unsub_token`, `mailcrm_known_ip`; `mailcrm_tracking_domain_pending` is unused since 2026-12-11 (§5E.3) |
| Replies and Inbox | `mailcrm_lead_reply`, `mailcrm_thread` (`thread_key`; `needs_reply`, 0063, with a partial index on `last_message_at` where it is on), `mailcrm_message` (`message_key`: `{folder}:{uidvalidity}:{uid}`, or `local-{sha1}` for sent mail mirrored locally), `mailcrm_attachment` (`part_id`) |
| Integrations | `mailcrm_webhook`, `mailcrm_notification`, `mailcrm_notification_config`, `mailcrm_api_key` |
| CSV import (0055) | `mailcrm_import_file`: a background import's file, kept in the database while its job runs (the API hosts wipe their disk on deploy), deleted when it finishes, swept after 48 hours |
| Inbox indexes (0056) | GIN indexes on `mailcrm_message.to_addresses` and `cc_addresses`, for a lead page's mail |
| Batches (0060, 2026-12-14) | `mailcrm_campaign_batch` (`batch_no`, unique per campaign; `scheduled_at`, null = Manual; `released_at`, `released_by` time \| manual \| existing); `mailcrm_campaign.batch_size` (default 500, 1–10,000); `mailcrm_campaign_lead.batch_id` (on delete set null) and `seq` (the order leads were added, from the sequence `mailcrm_campaign_lead_seq_seq`). Backfill: each campaign with leads gets a Batch 1 already gone (§5A.7) |
| Beacon (0057) | `mailcrm_mailbox.beacon_inbox_id` (unique, from the sequence `mailcrm_beacon_inbox_seq`): the number a Beacon relay knows the mailbox by, since relays number their mailboxes; and an index on when a pending tracking domain expires. The other Beacon columns, the pending-domain table and `mailcrm_api_key` were already in 0053. **Unused since 2026-12-11**, with the other Beacon and tracking-domain columns (§5E.3) |

0053 created every phase's tables at once. The later migrations only add what building a phase
showed was missing: the staged import files, two indexes, the Beacon mailbox number, (0060) the
batches and (0063) the Inbox's "Needs reply" flag. Every
write sets `updated_at` itself; there are no triggers. 0053 was edited in place for the Zoho
change (provider, OAuth and stored-credential tables and columns removed), which was safe because
it had not been applied to any shared database.

### 6.2 Secrets

- **Mailbox passwords:** only in env (`MAILCRM_MAILBOXES`), read on every use. They are never
  written to the database, never in an API answer (the settings answer says `inEnv`), and never in a
  log.
- **Other secrets are sealed** with `seal` / `unseal` (`domain/customer-data.ts`, AES-256-GCM,
  `ENCRYPTION_DATA_KEY`):
  - the pre-send hook secret (Phase 3);
  - webhook secrets (Phase 6). AI keys, the Mailtester key and the custom verification URL were
    sealed here too until 2026-12-11. The AI key is now `AUTOFILL_API_KEY` in env (§5D.1), the
    Mailtester key is `MAILCRM_MAILTESTER_API_KEY` (§5D.2), and the custom API is gone;
  - the backup password and the backup webhook's `Authorization` header (Phase 7). A Beacon relay's
    setup token and webhook secret were sealed here too, until the Beacon was removed (§5E.3).
- **API keys** are never stored: only their 12-character prefix and an HMAC-SHA256 of the key,
  under a key derived from `ENCRYPTION_DATA_KEY` (§5E.1).

  Answers never contain a secret: they say whether one is set (`secretSet`, `apiKeySet`). A secret
  that can't be unsealed (after `ENCRYPTION_DATA_KEY` changed) counts as not set and must be saved
  again.
- **Lead data is not sealed.** That covers lead email addresses, names and custom fields. The
  reasoning:
  - They are the owner's own B2B prospects, not store customers.
  - [customer-data-encryption.md](./customer-data-encryption.md) covers store customers' names and
    phones.
  - MailCRM must search, sort, deduplicate (`unique lower(email)`) and filter leads in SQL, which
    sealed columns forbid.
  - **Owner to confirm.** Sealing them later would mean a deterministic seal for `email` and
    in-memory search.

## 7. API

All under `/api/v1/admin/mailcrm`, owner only. Bodies and answers are camelCase. Lists are plain
arrays unless paging is asked for (`page` / `pageSize`), as in Quickly.

**Mailboxes (Phase 1)**

| Method and path | What it does |
|---|---|
| `GET /mailboxes` | Every mailbox: limits, today's sent count and effective cap, scheduled sends, warm-up day, health, last test and send, and the flags `connected` (in env), `imapConfigured` and `detached` |
| `GET` / `PATCH` / `DELETE /mailboxes/:id` | Read; edit (limits, warm-up, name, signature; a `trackingDomain` is a 400 since 2026-12-11); delete a detached mailbox (`?reassign=true`). Deleting one still in env gives 409 `MAILBOX_IN_ENV` |
| `GET /mailboxes/:id/usage` | Campaigns using it, leads and sends scheduled on it |
| `POST /mailboxes/:id/pause` | `{ action: "pause_leads" \| "reassign" }` |
| `POST /mailboxes/:id/unpause` | Resume |
| `POST /mailboxes/:id/test` | Connection test: SMTP login, and IMAP login with INBOX selected |
| `POST /mailboxes/:id/send-test` | A real test email (`{ toEmail }`) |
| `GET /smtp/accounts` | Every mailbox's Zoho settings: servers, ports, TLS, login (the address), `inEnv`. Never a password |
| `GET /smtp/mailboxes/:id` | One mailbox's settings, with its last test, last send error and last Diagnose report |
| `POST /smtp/mailboxes/:id/diagnose` | Diagnose (`{ toEmail? }`) |

Test, Diagnose and test send give 409 `MAILBOX_NOT_IN_ENV` for a detached mailbox.

**Campaigns, steps and leads (Phase 2)**

| Method and path | What it does |
|---|---|
| `GET /campaigns` · `POST /campaigns` | List (optional `page`, `pageSize`, `search`, `sort` priority \| name \| created); create |
| `GET /campaigns/options` · `GET /campaigns/has-leads` | Names for pickers; whether any campaign has leads (the strategy-change warning) |
| `POST /campaigns/reorder` | Priority order (`{ campaignIds }`) |
| `GET` / `PATCH` / `DELETE /campaigns/:id` · `POST /campaigns/:id/duplicate` | Read with stats; edit (`paused: false` is the panel's Start; `batchSize` cuts the batches not yet sent again, a time-zone change keeps their local times); delete; copy as "<name> (Copy)", not started (paused), with the same batch size |
| `GET` / `POST /campaigns/:id/steps` · `PATCH` / `DELETE …/steps/:stepId` | Steps (standard or personalized, wait days, HTML, preview text, fallback copy) |
| `POST …/steps/:stepId/use-fallback` | Use the fallback copy for every lead still unwritten |
| `GET` / `POST …/steps/:stepId/variants` · `PATCH` / `DELETE …/variants/:variantId` | A/B variants (400 on a personalized step) |
| `POST /campaigns/:id/reconcile-personalized` · `PATCH /campaigns/:id/leads/:leadId/custom-email/:stepId` | Personalized steps: recompute who needs writing; write one lead's copy |
| `POST /campaigns/:id/preview` · `POST /campaigns/:id/send-test` | Preview as a lead (with unsaved overrides); a "[TEST]" send from the first mailbox, no log |
| `GET /campaigns/:id/leads` · `GET …/leads/page` · `GET …/leads/counts` | The campaign's leads (filters: q, status, interest, opened, clicked, replied, verification, `batchId`); each row has `batchNo` |
| `POST /campaigns/:id/leads` | Add leads (`skipDuplicates`, `verifyEmails`, `confirmOnly` for the review). They join batches (§5A.7); `queuedForScheduling` is always 0 |
| `GET /campaigns/:id/batches` | The Batches tab: `batchSize`, `timezone`, `campaignState` (not_started \| paused \| running), `next`, `waitingLeads`, and each batch's number, leads, first emails sent, leads waiting, time (`scheduledAt`, local `date` and `time`), `releasedAt`, `releasedBy`, status and, for a Manual batch, a `suggested` time |
| `PATCH /campaigns/:id/batches/:batchId` | `{ date, time, rest? }` (both null = Manual; `rest`: reschedule the later batches not yet sent). 400 for half a time or an impossible date; 404 for another campaign's batch; 409 `BATCH_RELEASED` |
| `POST /campaigns/:id/batches/:batchId/send` | Send now → the batch list and `queued`. 409 `BATCH_RELEASED`, 409 `CAMPAIGN_NOT_RUNNING` |
| `POST …/leads/import` · `POST …/leads/import/async` · `GET …/leads/import/:jobId` | CSV import (raw `text/csv` body, 25 MB), inline or as a resumable job |
| `GET …/leads/export` · `GET …/leads/verification-status` · `POST …/leads/detect-providers` | CSV export; verification counts; MX provider detection |
| `PATCH` / `DELETE /campaigns/:id/leads/:leadId` · `POST …/leads/bulk-remove` | Status, interest, pause; remove from the campaign (the lead is kept) |
| `PATCH /leads/:id` | A lead across campaigns: `name`, `customData` (replaces the set), `enrollmentStatus` (every campaign; rebuilds the queue; an unknown status is refused). Used by the Leads tab's in-place edits and the Leads page. |

**Schedule and queue (Phase 3)**

| Method and path | What it does |
|---|---|
| `GET /schedule/sent` · `GET /schedule/sent/:id` | Sent emails (`daysBack` 0 = all, default 30; `limit` ≤ 5000; `offset`, `includeBody`, `includeEvents`, `campaignId`, `q`); one with its body, opens and clicks |
| `GET /schedule/scheduled` · `GET /schedule/scheduled/:id` | Planned emails of unpaused active or contacted leads (`daysAhead`, same filters); one with its resolved copy |
| `GET /schedule/stats` · `GET /schedule/status` | Counts; test mode, server time, offset, the **real** next send, the sender's state, strategy, queue mode, last rebuild, rebuild pending |
| `POST /schedule/recalculate-all` | Rebuild the whole queue: 202 queued, or `?sync=true` to wait for it |
| `POST /schedule/sent/:id/open` · `…/click` | Development mode: record an open or click by hand |
| `GET /campaigns/:id/queue` · `GET …/queue/summary` · `POST …/recalculate-queue` | The Queue tab: slots (optional paging, `leadEmail`); totals per day and mailbox, leads missing a step; rebuild this campaign (202) |
| `GET` / `POST /settings/test-mode` | `{ testMode }` (§5A.5) |
| `GET /settings/time-offset` · `POST` (development mode) | `{ timeOffsetDays }`: moves MailCRM's clock by whole days |
| `GET` / `POST /settings/scheduling-strategy` | `{ schedulingStrategy: "priority" \| "round_robin" }`; saving rebuilds the queue |
| `GET` / `POST /settings/pre-send-hook` | `{ url, secret?, clearSecret?, onError, scope, fields }`; the answer has `secretSet`, never the secret (§5A.4) |
| `POST /settings/add-opens` | Development mode: one open on every sent email |
| `POST /schedule/validate-queue` | Validate queue (§5A.6): totals, per-mailbox load and capacity, issues |
| `GET` / `PUT /settings/queue-engine` | The engine mode, latch, last audit and incidents; `PUT { auditMode: "shadow" \| "repair" }` |
| `POST /settings/queue-engine/audit` | Run the audit now and return its report |
| `POST /health/queue-mode` | `{ mode: "v2" \| "legacy" }`; v2 clears the latch and rebuilds |

**Inbox and leads (Phase 4)**

| Method and path | What it does |
|---|---|
| `GET /unibox` | Conversations (`page`, `pageSize` ≤ 200, default 25; `leadsOnly`, default true; `leadStatus`; `needsReply`, default false, §5B.3). Each item has `needsReply`; the answer has `needsReplyCount` |
| `GET /unibox/status` · `GET /unibox/notifications` | IMAP on or off, sync interval, first sync in progress, each mailbox's last sync and error; `{ count }` of unread lead replies |
| `GET /unibox/events` | The live stream (SSE) |
| `GET /unibox/threads/:id` · `POST …/mark-read` | A conversation's latest 200 messages, its lead and `needsReply`; mark it read |
| `POST /unibox/threads/:id/needs-reply` | `{ needsReply }` (strict): "No reply needed" (false) or putting it back (true). 400 for a thread that is not a lead's, 404 for an unknown one. Answers `{ ok, threadId, needsReply, needsReplyCount }` (0063, §5B.3; API-key scope `unibox`) |
| `POST /unibox/sync` · `POST /unibox/load-more` | 202: sync now (`{ mailboxId? }`); read older mail (`{ mailboxId?, windowDays }`, 1–60, default 7). 404 for an unknown mailbox |
| `POST /unibox/send` | Reply or write from a mailbox (`{ mailboxId, toEmail, subject, body, isHtml, threadId?, inReplyTo?, references? }`) |
| `GET` / `PUT /settings/unibox` | `{ syncIntervalMinutes }`, 1–60 |
| `GET /leads` · `GET /leads/page` · `GET /leads/counts` | Every lead (`fields=full \| lean`, `limit` ≤ 1000); a page (`pageSize` ≤ 500, default 100); counts by status and interest, and the bad-list total. Filters: `q`, `status`, `badOnly`, `interest` (§5B.4) |
| `GET /leads/export` | CSV of the filtered leads |
| `POST /leads/bulk-delete` · `…/bulk-delete-selection` · `…/bulk-status` | Delete by ids; delete a selection; set an enrollment status on a selection (`{ allSelected, leadIds, excludedIds, filters }`) |
| `POST /leads/bulk-recover` · `POST /leads/recover-import` | Recover `{ items: [{ leadId, email }] }`; recover from a CSV (raw `text/csv`, `?verifyEmails`). Both answer `{ recovered, errors, recoveredIds, verificationQueued }` |
| `POST /leads/mark-replied` | `{ leadId, campaignId }`: records a reply if there is none |
| `GET` / `DELETE /leads/:id` · `POST /leads/:id/recover` | A lead with its campaigns and interactions; delete it; recover it (`{ email }`: 400 when empty, 409 `DUPLICATE_EMAIL`) |
| `GET /leads/:id/history` · `GET /leads/:id/replies` | Its sends; its replies with the AI label |

`POST /leads` answers 405: leads are added to a campaign (§1).

**Analytics, notifications and health (Phase 5)**

The analytics routes take `startDate` and `endDate` (`YYYY-MM-DD`, in order), `tz` (an IANA zone;
`DEFAULT_TIMEZONE` without it) and `campaignId` (repeated or comma-separated; at most 50 on the
summary and leads).

| Method and path | What it does |
|---|---|
| `GET /analytics/summary` | One row per day with activity: `sent`, `emailsOpened`, `emailsClicked`, `totalOpens`, `uniqueOpens`, `totalClicks`, `uniqueClicks`, `totalReplies` (§5C.1) |
| `GET /analytics/daily` | The same, split by campaign, with its name |
| `GET /analytics/leads` | `{ leads }`: distinct leads emailed in the range |
| `GET /analytics/campaigns` | The campaign table (`page`, `pageSize` ≤ 200, `search`, `sort` sent \| replies \| clicks \| name): `{ items, total, page, pageSize }`, each row with all-time sent and pending sends |
| `GET /campaigns/:id/analytics/steps` | Per step and per variant: sent, opened, clicked, replied, opportunities |
| `GET /campaigns/:id/sent` · `GET …/sent/page` | The campaign's sent emails: a plain list, or a page (`page`, `pageSize` ≤ 500, `leadEmail`, `filter` of §5C.1) as `{ items, total, page, pageSize, hasMore }` |
| `GET /notifications` | `unreadOnly`, `limit` ≤ 200, `offset`, `q`, `category` email \| lead \| system, `event` (one of the 18; 2026-12-15): `{ items, total, unread, matching, byEvent }`. `byEvent` is `[{ event, count, unread }]` under the tab and search, not the type or category |
| `GET /notifications/unread-count` | `{ unread }` |
| `PATCH /notifications/:id/read` · `DELETE /notifications/:id` · `POST /notifications/read-all` | Mark one read; delete one (404 for another admin's); mark read every unread one the optional body `{ event?, q?, category? }` matches, all of them with no body (`{ updated }`) |
| `POST /notifications/bulk-delete` | `{ event, q?, unreadOnly? }`, `event` required (400 without): deletes the caller's notifications of that type the filters match (`{ deleted }`; 2026-12-15) |
| `GET` / `PUT /notifications/config` | `{ enabled, notificationEmail, events, rateLimitPerHour, senderMailboxId }`. On needs an address; `events` `[]` = all; the rate is 1–100; `senderMailboxId` null = the first mailbox that can send |
| `GET /settings/webhooks/events` | `{ events }`: the 18 event names notifications and (Phase 6) webhooks choose from |
| `GET /health` | The health snapshot (§5C.3); `?refresh=true` skips the 15-second cache |

**AI, verification, webhooks and known IPs (Phase 6)**

| Method and path | What it does |
|---|---|
| `GET /settings/ai` | `{ features }`, each with enabled, `provider` (`groq`), `providerLabel`, `model` (`AUTOFILL_MODEL`), `apiKeySet` (`AUTOFILL_API_KEY` is set), `keyVar`, `modelVar`, `connectionTested` (the env's current settings passed a test) and the last error. Since 2026-12-11 the provider and model lists are gone: `GET /settings/ai/providers` is an unknown feature (404) |
| `GET` / `POST /settings/ai/:featureId` | Read; save `{ enabled }` only (a `provider`, `model`, `apiKey` or `endpoint` is a 400) → `{ ok, feature }`. Switching on without `AUTOFILL_API_KEY`, or when the connection test it runs fails, gives 400 with the reason |
| `POST /settings/ai/:featureId/verify` | Test connection with the env's settings, body `{}` → `{ ok, error?, connectionTested }` |
| `GET` / `POST /settings/email-verification` | Read: `{ enabled, provider, providerLabel, apiKeySet, keyVar, connectionTested, lastError, lastErrorAt }`, never the key. `provider` is `mailtester`, `apiKeySet` says whether `MAILCRM_MAILTESTER_API_KEY` is set, and `connectionTested` whether this key passed a test. Save `{ enabled }` only, strict (since 2026-12-11 a `provider`, `apiKey` or custom field is a 400) → `{ ok, …the same }`. Switching on with no key, or when the connection test it runs fails, gives 400 with the reason |
| `POST /settings/email-verification/test` | Test connection with the env's key, body `{}` (strict): one known address → `{ ok, status, message, connectionTested }`. No key → 400 naming the variable. `…/test-custom` was removed on 2026-12-11 (404) |
| `POST /campaigns/:id/leads/verify` | Verify all; `?reverify=true` checks every lead again. → `{ ok, queued, needsReverify, totalVerified, message? }`; 409 `VERIFICATION_OFF` while verification is off or has no key |
| `GET` · `POST /settings/webhooks` | The list (a plain array with `secretSet`, never the secret); add `{ url, secret?, events, active, description }`, where `events` `[]` = every event |
| `PATCH` / `DELETE /settings/webhooks/:id` | Edit only what is given: `secret` replaces, `clearSecret` removes, a blank secret keeps it. Delete (404 when unknown) |
| `POST /settings/webhooks/:id/test` · `…/test-event` | Send a `test` event now, even to a webhook that is off; send `{ event }`'s sample payload. Both → `{ ok, status, error, payloadPreview }` |
| `GET` · `POST /settings/known-ips` | `{ knownIps, currentIp }` (expired automatic entries left out; `isCurrent`); add `{ ipAddress, permanent }` (an address already listed is updated) |
| `POST /settings/known-ips/heartbeat` · `DELETE /settings/known-ips/:id` | Register the caller's address for 7 days; remove one (404 when unknown) |

**Operations (Phase 7)**

| Method and path | What it does |
|---|---|
| `GET` · `POST /settings/api-keys` · `DELETE /settings/api-keys/:id` | The owner's keys (prefix, scopes, created, expires, last used, revoked, expired; never the key); create `{ name, scopes, expiresInDays }` → 201 with the key, shown this once; revoke (404 for another admin's key). Never reachable with a key (§5E.1) |
| `GET /settings/api-keys/scopes` | `{ areas, scopes }`: the scope catalogue the panel's grid is drawn from |
| `GET /settings/mcp-setup` | The MCP endpoint, server name, tools with their scopes, and the two Cursor configurations (§5E.2) |
| `GET /settings/about` | Version and mode, for Help → About |
| `GET /settings/server-info` | `{ version, mode, baseUrl, trackingBaseUrl }`: the address every tracking link uses (§5E.3) |
| `GET` / `PUT /settings/backup/config` | `{ scheduleEnabled, cron, keepCopies, sendWebhook, webhookUrl, webhookAuthHeader }`. A blank header keeps the saved one, and turning the webhook off drops it; answers show it masked. The answer adds `nextRunAt`, `keepCount` and the last run (§5E.5) |
| `PUT /settings/backup/encryption` | `{ encrypt, password, hint }`: a password of at least 8 characters, stored sealed; a hint of up to 200 characters |
| `POST /settings/backup/run` | Run a backup now (409 `BACKUP_RUNNING` while one runs) |
| `POST /settings/backup/download` | `{ encrypt, password, hint, useSavedEncryption }` → the `.mcbk` file, `mailcrm-backup-<UTC time>.mcbk` |
| `GET /settings/backup/copies` · `GET` / `DELETE …/copies/:name` | The stored copies (newest 10); download one; delete one |
| `POST …/copies/:name/stage` · `POST /settings/backup/restore/metadata` | Restore step 1: a stored copy, or the uploaded file (raw bytes, 1 GB at most, else 413) → `{ uploadToken }` and the summary beside the current counts |
| `POST /settings/backup/restore/preview` · `…/restore/execute` | Step 2 `{ uploadToken, password }` → `{ restoreToken }` (a wrong password is a 400); step 3 `{ restoreToken }`, once, within 15 minutes (409 `MAILCRM_BUSY` when it can't take the tables within 15 seconds) |

The API-key mount (§5E.1) adds `GET /api/v1/mailcrm-api/me` and `POST /api/v1/mailcrm-api/mcp`.

**Uploads:** a CSV over 25 MB (both imports and the recovery CSV) is a 413 `PAYLOAD_TOO_LARGE`,
"CSV is larger than 25 MB; split the file", and a backup file over 1 GB is a 413 too. A body that
can't be read is a 400. Until the parity gate, a CSV over the limit was answered with a 500. A
background import's job id (`GET …/leads/import/:jobId`) is a number.

Rate limits (`middleware/rate-limit.ts`), per admin:
- reads 600 a minute;
- writes 120 a minute;
- probes (test / Diagnose) 30 per 10 minutes;
- sends 60 a minute;
- uploads 60 an hour;
- tracking setup (Phase 7) 120 per 10 minutes;
- backups (Phase 7) 20 per 10 minutes, and 30 password checks an hour.

The public routes (§5A.3) are limited per IP.
API keys add their own limits (§5E.1).

## 8. The admin panel

- **Layout:**
  - The **MailCRM** page head, then the section tabs and the page.
  - Tabs are links, one route per section; each phase adds its own. The full set is Analytics ·
    Campaigns · Leads · Inbox · Schedule · Notifications · Settings · Health.
  - There is no Mailboxes tab (owner, 2026-12-11): MailCRM sends from one address, so the mailbox
    moved into **Settings → Mailbox**. `/mailcrm/mailboxes` still answers, as a redirect to
    `/mailcrm/settings?section=mailbox` that keeps `?mailbox=`, so bookmarks and old links land.
  - Toasts in the alert colours come from `McToastProvider`.
  - The Notifications tab shows the unread count, and the Health tab a dot in the colour of the
    worst check that isn't muted.
  - The tabs send the known-IP heartbeat (§5D.4).
  - The Help menu, the test-mode banner and the tour are on every MailCRM page (§5E.7, Phase 7).
- **Analytics** (`/mailcrm`): the range presets and custom dates, the campaign picker, three KPIs,
  the daily activity chart with its table, and the campaign table (§5C.1). It renders only in the
  browser, since the days are the browser's.
- **Settings → Mailbox** (the first Settings tab, and the one Settings opens on; it was the
  Mailboxes page until 2026-12-11):
  - **One mailbox** (the usual case) fills the section: its details, or its Edit form.
  - **More than one** in `MAILCRM_MAILBOXES` brings back the summary bar and the mailbox cards on
    the left, with the chosen mailbox on the right.
  - There is no Add button. An empty list explains how to add an entry to `MAILCRM_MAILBOXES`.
  - `/mailcrm/settings?section=mailbox&mailbox=<id>` opens that mailbox (Health's "Fix it" and
    notifications; a bare `?mailbox=` also opens the tab).
  - **Cards:** the address's initial, status (Active / Paused / Failing / Not tested), detached,
    warm-up day, and sent today against the cap. A mailbox that isn't in env counts as failing.
  - **Detail:**
    - "Zoho Mail" under the address.
    - Banners for a detached mailbox and for the last send error.
    - Today's progress, settings, reply sync (IMAP) on or off, warm-up and the last test.
    - Actions: Edit, Pause, Resume, Test connection, Send test email, Diagnose, Delete (only
      when detached).
    - **Pause** offers two choices (pause the leads, or move them to other mailboxes) only while
      another mailbox that isn't paused exists. With one mailbox it just says the leads wait for it.
  - **Edit:**
    - Editable: sender name, signature, limits and warm-up.
    - Tracking: one read-only line naming the address the links use (§5E.3).
    - The Zoho connection, read-only from env:
      - the SMTP server with its port and TLS mode, and the IMAP server;
      - the login, and whether the password is in env;
      - the last send error, with Diagnose and Send test.
    - Leaving with unsaved changes asks: Keep editing / Discard / Save.
- **Campaigns page** (`/mailcrm/campaigns`):
  - Search, sort (priority, name, newest) and pages of 25.
  - The scheduling strategy is shown above the table, with a link to change it.
  - Under the priority strategy, sorted by priority with no search, the rows can be dragged (mouse
    or keyboard). "Save priority order" sends the whole order.
  - Each row: status (Not started, then Paused, Completed, Needs writing, Draft, Active by Quickly's
    rules), progress with the reasons leads stopped, replies, and Start (a campaign not started) or
    Pause/Resume, Duplicate and Delete, each confirmed.
- **New campaign** (`/mailcrm/campaigns/new`):
  - Fields: name, the mailboxes to send from (with their daily cap), sending days, window and time
    zone (searchable, the browser's zone by default), leads per batch (500 by default, also on the
    Settings tab), and the options.
  - **One sending address (owner, 2026-12-11):** with a single mailbox, "Send from" is that address
    as plain text with its daily cap, not a checkbox, here and on the campaign's Settings tab. Every
    campaign is pinned to it: a new one is created with it, and an older one without it gets it at
    its next save. Two or more mailboxes bring the checkboxes back.
  - The options keep Quickly's dependencies and its three warnings about plain text and tracking.
  - It opens the new campaign on Sequences, since writing the emails comes next. The form renders
    only in the browser, because the default zone is the browser's.
- **Not started and Start (owner, 2026-12-11):**
  - New campaign creates the campaign paused. Duplicate makes its copy the same way.
  - **Not started** is paused with no email ever sent (`notStarted` in `campaign-utils.ts`; the
    campaign picker's `notStarted` from `GET /campaigns/options`). A campaign paused before its
    first email reads "Not started" too.
  - While not started:
    - the campaign page's top right has **Start** where Pause is (disabled until a step is written),
      with a banner saying nothing is queued or sent;
    - added leads get no queue slot, and the add toast says they wait for Start;
    - the Queue tab says the campaign hasn't started;
    - the Settings tab has no "Pause this campaign" box, whose untick would start it unconfirmed.
  - **Start** asks first, then sends `paused: false`, the same change as Resume. The rebuild it asks
    for (`campaign_resumed`) and the batch release it asks for queue every lead whose batch's time
    has come. From then on the header has Pause/Resume.
  - Once started, an added lead waits for its batch (§5A.7); before 2026-12-14 it was queued
    straight away.
  - The API is unchanged: `POST /campaigns` without `paused` still creates a running campaign
    (Quickly's default), so an integration that creates and fills a campaign keeps working.
- **Campaign page** (`/mailcrm/campaigns/[id]`), with the tab kept in `?tab=`:
  - **Analytics:** six KPIs, the range picker and chart, then Step analytics (expand an A/B step
    for its variants and turn one on or off) and Sent emails (8 filters, 100 a page) (§5C.1).
  - **Sequences:**
    - Step cards: the day each step goes out, the subject ("Reply in thread" when empty), and
      HTML, Personalized and variant badges.
    - Step form:
      - standard or personalized, and wait days;
      - subject, then the body in the rich-text editor or as plain text;
      - preview text (≤150) and click-to-copy variables, custom fields included;
      - the campaign's format overrides spelled out;
      - a "discard changes?" guard.
    - Variants: enable switch, preview, edit and delete.
    - Preview as a lead, with unsaved edits, and a test send.
    - Personalized steps list each lead's progress, with "Use fallback for remaining".
  - **Leads:**
    - Adding: one lead, or a pasted list (a header row is detected). Every add is reviewed first:
      valid count, providers, invalid addresses and repeats.
    - The review's providers come from MX lookups: the busiest domains first, 20 at a time, for at
      most 15 seconds (`providerCounts`, fix 2026-12-14). Leads on domains not reached count as
      "Not checked yet", and the import still queues their lookup (`detect_providers`). They used to
      be one lookup per domain, one after another: a 32,824-lead CSV (9,506 domains, about 37
      minutes) never got a review, and the panel showed "Could not reach the backend API … (fetch
      failed)".
    - CSV import: sent through directly under 1 MB, in the background above (polled), 25 MB at most.
      A file can be dropped anywhere on the tab.
    - Finding: search, status pills with counts, and interest, opened, clicked and replied filters.
      All filtering happens on the server.
    - Bulk: select all matching, with exclusions, then bulk remove.
    - Per lead: the provider pill, every custom field (click to edit; Enter or leaving saves,
      Escape cancels), the sending switch, the interest select and remove. Clicking an email
      opens that lead's queue.
    - The table scrolls inside a box held to the window's height (`.mc-table-scroll`, 2026-12-14),
      with the heading row pinned and the sideways scrollbar always drawn. With a page of 100 rows
      it used to sit under the last row, and macOS hid it, so columns past the page's width (a
      campaign's City and Company, then Added, Sending, Interest) looked cut off. The Leads page's
      table does the same.
    - A **Batch** column and a Batch filter (shown once there are two batches, or when opened from
      the Batches tab with `?tab=leads&batch=<id>`). The add toast says the leads are queued when
      their batch goes.
    - Export of the filtered list.
    - Verification (§5D.2): not shown since 2026-12-11 (owner), and adding or importing never asks
      for a check. Before, while it was on, the tab had "Verify all emails" (asking before checking
      every lead again when none was new), a notice and a toast per result while they came in (read
      every 5 s), the Verified filter pills with their counts, a badge on each lead, and "Verify
      emails after adding" on the add card and in the review.
  - **Batches** (2026-12-14, `CampaignBatches.tsx`, between Leads and Queue):
    - The batch size and zone (Change size opens Settings), and "Next: Batch N, <date, time>" or
      "Next: Batch N, Manual (Send now)".
    - A note while the campaign is not started or paused.
    - One row per batch: number, leads, when it goes (or how it went: by its time, with Send now, or
      already in the campaign before batches), status, first emails sent of its leads, and the
      actions: **Send now** (asks first; disabled until the campaign runs), the pencil (batches not
      yet sent) and View leads.
    - The pencil's dialog: date and time in the campaign's zone, "Manual: this batch waits for Send
      now", Save, and Save and reschedule the rest (when later batches are still to go).
    - It reloads every 30 s while visible, so a batch going at its time shows without a click.
    - With no leads: "Leads you add are cut into batches of N".
  - **Queue:**
    - Recalculate, and a filter for one lead.
    - Warnings when the campaign is paused or leads are missing a step, and a line with how many
      leads wait in batches not yet sent, linking to Batches.
    - The range, with the load per day and per mailbox.
    - Upcoming sends grouped by day (Today and Tomorrow tagged), in the campaign's zone, 100 a page.
    - The sent list.
  - **Settings:** the same form as New campaign, plus sequence mode, priority and pause, and a
    danger zone to delete.
- **Schedule** (`/mailcrm/schedule`):
  - Status bar: sender running, test mode, next send, last scan, server time and offset, strategy.
  - Four figures.
  - Filters: campaign, sent/scheduled, search, days back and ahead (Quickly had no controls for
    these).
  - Sent and scheduled lists, grouped by day. Each row expands, and opens a full preview. Lists
    load more 200 at a time.
  - Recalculate all, which waits up to two minutes for the rebuild. The page refreshes every 30 s.
- **Schedule → Validate queue** opens the report: what was checked, issues by campaign or mailbox,
  each mailbox's load against its capacity, and what passed.
- **Settings** (`/mailcrm/settings`), in Quickly's tabs (Phase 6) after **Mailbox** (above). Since
  2026-12-11 the tabs are Mailbox, General, Setup and Integrating:
  - **Navigation:**
    - The open tab is the URL's hash (`#general` …), so it survives a reload.
    - `?section=<id>` opens that section's tab and scrolls to it. Health's "Fix it" links,
      notifications and the strategy links use it.
    - "On this page" lists the open tab's sections and marks the one being read. A section that
      isn't shown isn't listed (fix).
  - **Mailbox:** the mailbox, as described above. Settings opens on it when the URL names no tab,
    or an old `#dev` or `#features`, or a section that is gone (`?section=ai`, `verification` or
    `notifications`).
  - **General:**
    - scheduling strategy (confirmed when campaigns have leads);
    - **Queue engine:** the mode (v2 or legacy, and whether it was switched automatically), the
      audit mode (shadow or repair), the last audit and its incidents, "Run audit now", and the
      switch between engines (confirmed);
    - **About** (Phase 7): the version and mode.
  - **Setup:** **Inbox sync**: minutes between IMAP reads, 1–60 (applies from the next run).
  - **Integrating:** (Phase 7) **API keys** (§5E.1), and the pre-send hook with an example of its
    request.
  - **Left out on 2026-12-11 (owner, screens only):**
    - **Webhooks** (§5D.3), **MCP** (§5E.2), **Backups** with its encryption card (§5E.5) and
      **Known IPs** (§5D.4);
    - the **Dev** tab: test mode and the time offset (development mode only);
    - later that day, the whole **Features** tab:
      - **AI** (§5D.1): a card per feature with the on switch (which tested the connection first),
        the provider, model and whether the key was set, read-only from env, and Test connection;
      - **Notifications** (Quickly's Notification center card): whether notifications were also
        emailed, with links to the list and to Email preferences;
      - **Email verification** (§5D.2): the on switch (which tested the connection first),
        Mailtester Ninja and whether `MAILCRM_MAILTESTER_API_KEY` was set, read-only from env, Test
        connection and the last error.

    Their routes stay. Test mode is turned off from its banner (§5A.5). The time offset has no
    screen: one set earlier still applies, and Schedule shows "offset N days". Reset it with
    `POST /settings/time-offset` `{ "timeOffsetDays": 0 }` on a development-mode API.
- **Leads** (`/mailcrm/leads`, `?tab=bad` for Bounced & invalid):
  - Tabs with their counts; export of the current list; import a recovery CSV (confirmed).
  - Status pills with counts (the enrollment statuses, "Invalid address", "Has a reply") on the All
    tab, interest pills, and search (350 ms), all on the server.
  - Select the page, or every matching lead, with exclusions. Bulk: delete, set an enrollment status,
    and re-enroll, which recovers the selected bounced or invalid leads with the addresses typed in
    their rows (not with "select all": each lead needs its own address). Each is confirmed.
  - Columns: email (to the lead page), name, up to three enrollment statuses (+N; the address
    check's badge went on 2026-12-11, §5D.2), campaign chips (to each campaign's Leads tab), the
    mailbox per campaign, and the earliest enrollment.
  - Bounced & invalid adds a New email box, "Save & recover" (Enter works too) and "Active only".
- **A lead** (`/mailcrm/leads/[id]`): breadcrumb, the mail provider (the address check's badge went on
  2026-12-11), a card per
  campaign (status, interest, opened / clicked / replied, paused, enrolled, mailbox), the custom
  fields, and the interactions: each row opens to its channel, campaign, time, Message-ID and
  snippet, with "Open in Inbox".
- **Inbox** (`/mailcrm/inbox`, `?thread=` opens one; the old `/mailcrm/unibox` address redirects here, with its query):
  - The list: the total, Leads / All mail / **Needs reply · N** (2026-12-15, TSB-24: the lead replies
    nobody has answered; "Every reply has an answer." when there are none), the lead-status filter,
    "Sync now", "Show older" (7 days), notices for IMAP off, the first sync and a mailbox's sync error,
    and infinite scroll by 25. Each row: mailbox, status chip, an amber "Needs reply" chip, unread dot,
    subject, lead and snippet, time.
  - An empty Inbox syncs once by itself; while the first sync runs, the page re-reads every 2 s.
  - The conversation: each message in a sandboxed frame sized to its content. Scripts, forms and
    frames are removed, MailCRM's own pixel and click links are taken out (reading a thread must not
    count as an open), and quoted text folds behind "⋯". Attachments are listed.
  - Reply: To is whoever wrote last from the other side, the subject gets "Re:", and the newest
    received email can be quoted Gmail-style underneath (on by default; it then goes as HTML).
    Ctrl+Enter sends, Escape closes. Sending takes the conversation off "Needs reply".
  - Beside Reply, a waiting conversation has **No reply needed** (off the list, with a toast); one that
    is not waiting has **Needs a reply**, which puts it back (the undo).
  - Live: the event stream refreshes the list and the open conversation (bursts folded into one
    refresh a second later), with a once-a-minute re-read in case the stream drops.
- **Notifications** (`/mailcrm/notifications`, `?tab=all|unread`): §5C.2. The Preferences tab went
  on 2026-12-11 (owner); an old `?tab=preferences` opens All. It had email on or off, the address,
  the hourly limit, the sending mailbox (plain text when there was one mailbox), and every event or
  a picked set (grouped, with a select-all per group).
- **Health** (`/mailcrm/health`): the overall banner with "Checked … ago" and Refresh, then the
  check cards, each with its issues, fixes, "Fix it" links and a mute switch (§5C.3). It renders
  only in the browser (times and mutes are the browser's).
- **Deliverability tips** (`/mailcrm/deliverability-tips`, from the Help menu): §5E.7.
- **Sidebar badge:** unread lead replies plus unread notifications on the MailCRM item ("99+" past
  99), read every minute, and at once when the Inbox or the Notifications page changes them.
- **Components:**
  - `McModal` (stacked Escape: only the top dialog closes) and `McConfirm` for every confirmation.
  - `useVisibleInterval` (polling stops while the tab is hidden).
  - `useInBrowser`: times are shown in the browser's time zone, so they're written only after
    hydration; the server can't know the zone.
  - The step editor is in-house (`RichTextEditor`, `contentEditable`). Pasted HTML is cleaned of
    scripts, frames, forms, event handlers and `javascript:` links.
  - Email bodies are shown in a sandboxed `iframe`: `sandbox=""` for previews; the Inbox's
    `EmailFrame` adds only same-origin (to size the frame) and popups (links open in a new tab),
    never scripts, plus a Content-Security-Policy that blocks everything but images, inline styles
    and fonts.
  - The mailbox list refreshes every minute.
  - The shared `Icon` (`components/icons.tsx`) keeps one `{ __html }` object per glyph. With a new
    object each render, React 19 rewrote the SVG on every re-render, and a click whose press itself
    caused one (an input's blur, for instance) was lost.
- **Data:**
  - The page loads on the server through `getMailcrm()` in `lib/server-api.ts`, never cached. It
    shows the backend's error instead of an empty list when the read fails.
  - The browser calls the BFF through `mcFetch` (`components/mailcrm/mc-api.ts`).

## 9. Security summary

- **Access:** owner-only on the backend; proxy 403 and layout `notFound()` as backstops.
- **API keys** (Phase 7, §5E.1): only the hash is stored. A key acts as its owner for as long as
  that admin is an active owner, and only within its scopes. No key can make keys or restore a
  backup. Rejected keys are limited per address.
- **MCP:** behind a key. Each tool checks its own scope, and a browser `Origin` outside
  `CORS_ALLOWED_ORIGINS` (when set) is refused.
- **Writes and limits:** same-origin writes only; rate limits per admin (and per IP for the public
  routes, from Phase 3).
- **Tracking links:** only the API's own address, with no Beacon intake and no tracking hostnames
  (§5E.3), so there is no event route from outside and no extra name to guard.
- **Client addresses:** forwarding headers are believed only from `MAILCRM_TRUSTED_PROXIES`
  (§5E.4).
- **Backups:**
  - They hold no mailbox password.
  - An encrypted file needs its password even to be checked; only the summary (counts and masked
    addresses) is readable without it.
  - Restore needs the owner's own sign-in, never an API key, and a token that works once. It has
    had no screen since 2026-12-11.
- **Secrets:**
  - Zoho app passwords exist only in env. They are never stored, never in an answer, and never in a
    log: env errors name the entry, and Diagnose redacts the credentials.
  - The other secrets are sealed (§6.2). An AI provider's error is shown and logged with the key
    replaced by `***`. The Mailtester URL, which carries the key, is never logged.
- **Outbound connections:**
  - **Mail:** only the env servers. TLS certificates are verified, and plain SMTP is refused
    (§4.4).
  - **Addresses the owner types in** (the pre-send hook, webhooks, the backup webhook) go through
    `safe-fetch`:
    - every address a request connects to is checked, and private ones are refused;
    - redirects aren't followed;
    - https only. An address on the API's own machine is allowed only in development mode; the
      pre-send hook keeps Quickly's http://localhost.
  - **Fixed hosts:** Groq's API for the reply classifier (the only provider in use since 2026-12-11)
    and Mailtester Ninja.
- **Test sends:** `MAILCRM_TEST_TO` diverts every send.
- **Local runs:** `backend/.env` points at the live preprod database. Never run the smoke test
  against it; the smoke script refuses that database. Run the migration against it only when the
  owner asks for it.

## 10. Environment

See [14-environment-variables.md](./14-environment-variables.md#mailcrm-mailcrm) and the commented
list in `backend/.env.example`:
- `MAILCRM_MAILBOXES`, the four `MAILCRM_SMTP_*` / `MAILCRM_IMAP_*` server variables,
  `MAILCRM_TEST_TO`, `MAILCRM_PUBLIC_BASE_URL` and `MAILCRM_MODE`;
- `MAILCRM_PANEL_URL` (Phase 5): the admin panel's address, for the "View in MailCRM" links in
  notification emails. Blank sends them without links;
- plus the test-only `MAILCRM_SMTP_ALLOW_PLAIN`.

Phase 6 added none at first:
- webhooks are set through the API (Settings showed them until 2026-12-11), and their secrets are
  sealed with the existing `ENCRYPTION_DATA_KEY`;
- the AI reply classifier reads the existing Groq `AUTOFILL_API_KEY` and `AUTOFILL_MODEL` (since
  2026-12-11; before, its provider, model and key were set in Settings). `AUTOFILL_ENABLED` doesn't
  gate it (§5D.1);
- `MAILCRM_MODE=development` is what allows a webhook on the API's own machine (Quickly's
  `QUICKLY_WEBHOOK_ALLOW_LOCALHOST`).

Since 2026-12-11 email verification has one: `MAILCRM_MAILTESTER_API_KEY` (default blank), the
Mailtester Ninja key, read on every use and never stored (§5D.2). Before, the key or a custom API's
URL was typed in Settings and sealed. The test-only `MAILCRM_MAILTESTER_URL` points verification at
a stand-in.

Phase 7 adds `MAILCRM_TRUSTED_PROXIES` (default blank): the proxies allowed to report a client's
address (§5E.4). It also added `MAILCRM_TRACKING_CNAME_UI`, which went with DNS setup on 2026-12-11
(§5E.3); a value left in an env file is ignored.

Backups use the existing private bucket (`S3_*`), `ENCRYPTION_DATA_KEY` and `DEFAULT_TIMEZONE`.
API keys and MCP need nothing new (the MCP origin check reads `CORS_ALLOWED_ORIGINS`).

The admin panel needs nothing new (`BACKEND_API_BASE_URL` as before).

## 11. Tests

- **Backend unit tests** (`npm test`; mocked queries or fakes, never a database):
  - `tests/unit/mailcrm-routes.test.ts`:
    - every route is 401 without a token and 403 for an employee;
    - the route table has the Phase 1 areas and no add, credential or OAuth route (the 401/403
      checks walk every route the router has, so later phases are covered too; each walk builds the
      app once);
    - the mailbox list, connected and detached flags, and Zoho settings without a password;
    - validation, and a mailbox still in env refused for delete (409);
    - (2026-12-15, TSB-24) the Inbox's "Needs reply": the list's `needsReply` filter and `needsReplyCount`, a
      bad value 400, `POST /unibox/threads/:id/needs-reply` strict (400), 404, 400 for a thread that is not a
      lead's, the update and its undo;
    - a detached mailbox refused for tests (409), and its delete releasing its leads;
    - every queue rebuild a route can request has a job handler;
    - the public router: no OAuth pages, and `htmlPage` escapes its title;
    - (parity gate) every delete whose cascade reaches planned emails takes the queue lock first:
      campaign, lead in a campaign, bulk remove, lead, bulk delete, step, variant and mailbox;
    - (parity gate) a CSV over 25 MB is a 413 on both imports and the recovery CSV, and the raw-body
      limit is exact;
    - (parity gate) asking again for a rebuild that ends at that moment is never lost: a new job
      is queued, or the requeued one kept.
  - `tests/unit/mailcrm-mail.test.ts`:
    - the `MAILCRM_MAILBOXES` schema (Zoho format, strict, duplicates, errors without values);
    - the port → TLS rule, warm-up and SMTP rules;
    - SMTP error mapping, MIME, job backoff and time zones;
    - against a fake SMTP server: Diagnose passing every stage, auth and MAIL FROM failures, a real
      send, and its bounce and auth failures.
  - `tests/unit/mailcrm-batches.test.ts` (2026-12-14, 15 tests, §5A.7; its route tests freeze the clock
    at Mon 2026-12-14 08:00 IST, because a date that passed broke CI on 2026-12-18): the pure rules (Batch 1 today
    or the next sending day, Mon–Sat skipping Sunday, the next batch after a timed, Manual or gone
    one, New York across 2027-03-14, reschedule the rest, `planBatches` filling the open batch then
    500s and 32,824 leads making 66 batches, the statuses, `parseSlot`) and the routes with the
    database stubbed (strict bodies, half a time 400, another campaign's batch 404, `BATCH_RELEASED`,
    `CAMPAIGN_NOT_RUNNING` with its not started and paused messages, Send now's `manual` release and
    reserve job, reschedule the rest on Friday, Monday, Tuesday in IST, Manual saved as null).
    (2026-12-21, now 30 tests, §5A.8) Automatic batches: 990 → 891 usable → 178; the owner's campaign
    (16,509 leads, 5 steps two days apart) making 93 batches one a day, never over 890 a day, where
    500s would have; Mon–Fri chains; older batches' load pushing the first batch later; warm-up making
    the first batch 18 and growing; capacity 0 making one Manual batch; the remainder; a 0-day wait;
    `cutByEligible`; `windowSends`; the schema defaults; a time edit 409 `BATCH_AUTO` while Send now
    works; `GET …/batches`' `auto`. And the sender's day (`sendDayBounds`): 20:30 in New York is that
    day, not the next UTC one, and a 23-hour day across daylight saving.
  - `tests/unit/mailcrm-content.test.ts` (Phase 2): rendering and `{{random}}`, format choice,
    preheader and HTML clean-up, the quote, tracking rewrites, CSV reading, MX providers, and who
    can be sent to. The parity gate added the address limits (255 characters, no NUL byte), the
    number of a row the parser can't read, and the import job id being a number.
  - `tests/unit/mailcrm-placement.test.ts` (Phase 3): the planner's placement.
    - Time parsing and the grid; sending days.
    - The next free minute; packing to the cap; today's sends.
    - Nothing in the past; the inclusive window end; a non-UTC time zone; jitter.
    - Sticky and spread mailboxes; continuing after the last sent step; ASAP by position.
    - The horizon; v2 against legacy; variants.
  - `tests/unit/mailcrm-pre-send-hook.test.ts` (Phase 3): the guarded POST and the hook.
    - The POST: private and loopback targets refused, a name resolving privately refused, no
      redirects, timeout, size cap.
    - The hook: URL rules, scope, summary, payload fields, signature, answer parsing with Quickly's
      error texts, the signed request to a local hook, the reuse rules.
  - `tests/unit/mailcrm-queue-audit.test.ts` (Phase 3): the audit's score (broken rules, then
    unscheduled sends, then placed sends; `slot_beyond_horizon` left out; a tie is no improvement),
    Quickly's codes and critical set, and Validate queue's sending-day count and jitter test.
  - `tests/unit/mailcrm-unibox.test.ts` (Phase 4): addresses and Message-IDs, snippets (new text
    only, 180 characters, HTML without styles or preview text), bounce reports (what counts as one,
    the recipient in Quickly's order, never the daemon itself), the recovery CSV, and the Leads page
    filters (status and interest on one enrollment, `invalid`, `replied`, `unset`, bad-only).
  - `tests/unit/mailcrm-insight.test.ts` (Phase 5):
    - the notification texts, with Quickly's slips fixed: the campaign name on a sent email, the lead
      by address on opens and clicks, either spelling of a status change, verification changes kept
      apart from AI labels, SMTP and IMAP login failures told apart;
    - the 18 events, each in exactly one category; every event has a title;
    - notification emails: plain text, with panel links when `MAILCRM_PANEL_URL` is set;
    - analytics ranges cut at the owner's midnight, across a daylight-saving change;
    - the query rules: dates in order, campaign ids repeated or comma-separated (50 at most for the
      summary), real time zones only, the paging limits, and the eight Sent emails filters;
    - the retention run at 03:15 on the owner clock.
  - `tests/unit/mailcrm-extras.test.ts` (Phase 6, 41 tests; the AI settings and verification blocks rewritten 2026-12-11):
    - the reply classifier: labels in Quickly's order, the accepted spellings and `<think>`, the
      system prompt word for word, and the user message's layout and cuts;
    - the 19 providers: each request shape (OpenAI-compatible, Anthropic, Gemini and Vertex AI,
      Cohere, Bedrock, and Azure on Azure hosts only), error names without the key, model lists,
      and the temperature retry;
    - the AI settings from env (2026-12-11): Groq and `AUTOFILL_MODEL` shown, never the key;
      switching on runs the test once with the env key and then classifies with it; refused
      without `AUTOFILL_API_KEY` or when the test fails (key hidden in the error); a changed model
      reads as not tested; a provider and key saved earlier are ignored and dropped; a typed
      provider, model, key or endpoint is a 400;
    - Mailtester: the mapping, the "unknown" fix, the retries, and the address from
      `MAILCRM_MAILTESTER_URL`;
    - the verification settings from env (2026-12-11):
      - without `MAILCRM_MAILTESTER_API_KEY`, switching on and Test name the variable and call
        nobody;
      - switching on runs the test first, and the key is never stored or shown;
      - a changed key reads as untested;
      - a row saved before 2026-12-11 is dropped on the next save;
      - the bodies are strict;
      - Verify all while it is off is a 409 whose message names `POST /settings/email-verification`,
        with or without the key, and never "Settings →" (added when the screen went; it failed on
        the old wording);
    - webhooks: `<` and `>` stripped, the address rules, a sample for every event, a signed delivery
      to a local receiver, only a 2xx delivered, this machine refused outside development mode;
    - known IPs: one spelling per address, the browser's address from the panel, and the URL check
      at save time.
  - `tests/unit/mailcrm-api.test.ts` (Phase 7): every route of the router walked to its scope (a
    route added later is refused until mapped), the key format and hashing, the 401s, the 429
    after 30 rejected keys, `/me`, and MCP (initialize, the tools filtered by scope, calls, the
    origin and version checks). Since 2026-12-11 it also checks that a key with every scope gets
    403 "Only the owner, signed in, can restore a backup…" on the four restore paths. Run against
    the old "done from the panel" message, that check failed; the file passes 13/13.
  - `tests/unit/mailcrm-backup.test.ts` (Phase 7): plain and encrypted files round-trip byte for
    byte, and the summary is readable without the password, with addresses masked. A wrong
    password, a changed hint, a flipped byte or a cut-off file all fail. Also the cron schedule, the
    masked webhook header, and the restore window: an uploaded backup is kept 15 minutes for the
    admin who sent it, and a new upload replaces it.
  - `tests/unit/mailcrm-client-ip.test.ts` (Phase 7): a blank and a set proxy list, the header
    order, chains read from the right, and the forms an address can take.
  - `tests/unit/mailcrm-tracking.test.ts` (rewritten 2026-12-11, when the Beacon relay and DNS
    setup were removed, §5E.3; 5 tests):
    - every link and the preview's unsubscribe link on the app address;
    - the pixel, a tracked link and the unsubscribe page answering, and the Beacon intake, `tls-ask`
      and the tracking probe gone (404);
    - the open pixel allowed inside another site's page (`Cross-Origin-Resource-Policy`).
  - `tests/unit/mailcrm-scanners.test.ts` (2026-12-11, mail scanners not counted, §5A.3; 12 tests):
    - Google's scanner known by its user agent on a pixel or a link, from any address, whatever its
      EdgeHTML build;
    - a click from Zoho's network known however the address is written (IPv4, IPv4 inside IPv6,
      IPv6, upper case), and the edges of 103.89.74.0/23;
    - an open from Zoho's network still counted;
    - no mail app or browser taken for a scanner: Gmail's image proxy, Chrome, Chromium Edge, a real
      legacy Edge, Outlook for Windows, Apple Mail, Yahoo's proxy and iPhone Safari;
    - a missing or odd address or user agent doesn't throw;
    - `recordOpen` / `recordClick` write nothing and emit no event for a scanner but still return the
      link, and record a person's open and click as before.
  - `tests/unit/mailcrm-routes.test.ts` also checks (2026-12-11) that the route table has no
    Beacon or tracking-domain route, that server info has only its four fields, that a mailbox
    whose old columns are filled in shows none of them, and that `trackingDomain` is a 400. It also
    checks that email verification takes its key from env:
    - `/test` exists and `/test-custom` doesn't;
    - the bodies are strict, and nothing is written;
    - with no key, the answers are 400s naming the variable;
    - with a key, the view shows `apiKeySet` but never the key.

    18 tests.
  - Last run on 2026-12-11, after the verification change: `npx vitest run tests/unit/mailcrm-`,
    14 files, 249 tests passed (extras −1, routes +1).
  - **The whole backend suite** (`npx vitest run`, 2026-12-11, after the verification change):
    88 files, 1380 tests passed. After the `VERIFICATION_OFF` wording (the same day): 88 files, 1381
    tests passed on the second run. The first run had two stray 404s, the collision below, in
    `mailcrm-routes` and `public-chat`; both files pass alone (29/29). After the collision's fix
    and the restore message (the same day): 89 files, 1384 tests passed, both with `backend/.env`
    and without one (`DOTENV_CONFIG_PATH=/nonexistent/.env`, as in CI).
    - **Parallel files could collide, which showed as a stray 404 (fixed 2026-12-11).** A supertest
      request sometimes got a 404 from an unrelated route: 1 full run in 3, and 4 runs in 6 of the
      MailCRM files alone (`login-rate-limit`, `mailcrm-routes`, `mailcrm-api`). Each file passed
      alone.
    - **Cause,** shown on macOS with two node processes:
      - supertest listens on all interfaces, at a port the OS picks;
      - other files keep stand-ins open on `127.0.0.1`;
      - the OS can hand an all-interfaces listen a port such a stand-in holds (200 times in 200 in
        a trial; a `127.0.0.1` listen got such a port 0 times), and the stand-in then answers
        requests to `127.0.0.1:<port>`.
    - **Fix:** `tests/setup/loopback-servers.ts`, a setup file in `vitest.config.mts`, makes every
      server a test starts without a host listen on `127.0.0.1`. There the OS never hands out a port
      another `127.0.0.1` listener holds.
      - It wraps Node's `net.Server#_listen2`, which binds at once, so supertest still reads its port
        straight after `listen`.
      - If a later Node drops `_listen2`, the setup file fails the run rather than losing the fix
        quietly.
    - **Regression test:** `tests/unit/test-servers.test.ts`, 3 tests.
      - A listen with no host binds `127.0.0.1` and knows its port at once.
      - It is refused (`EADDRINUSE`) a port a `127.0.0.1` stand-in holds.
      - supertest still works.

      Without the setup file the first two fail on macOS: the listen binds `::`, and no error comes.
      On Linux the second passes either way, because there the two binds always clash.
    - **Under load** (2026-12-11, macOS): a helper process held 1,000 ports on `127.0.0.1`,
      answering `STRAY`, and kept listening on more.
      - With the setup file, 3 full runs all passed, 1384/1384.
      - Without it, 3 runs alternated with those each had 3 or 4 stray answers: 11 in all, in 10
        files, besides the regression test's two designed failures. One answer was the helper's own
        body (`expected 'STRAY' to be 'NOT_FOUND'`).
    - A WhatsApp webhook test (`whatsapp-webhook.test.ts`, not MailCRM) can time out when the
      machine is busy: its first case builds the whole app inside a 30-second limit. It did so
      after Phase 6, and in an earlier Phase 7 run with the test servers still up. Run alone, the
      file passes 20/20.
  - **Lint:** `npm run lint` is clean. The last finding was a literal byte-order mark in a
    `mailcrm-unibox.test.ts` string, now written as `﻿`.
  - **Type check:** `npm run typecheck` reports 4 errors, all in two test files outside MailCRM
    (`message-routing.test.ts`, `store-drafts.test.ts`): calls read from untyped `vi.fn()` mocks.
    Both files are unchanged since October, and the TypeScript and vitest versions are the
    committed ones. MailCRM's code type-checks clean.
- **Smoke test** (`scripts/smoke-mailcrm.mjs`): real HTTP against a running API on a **throwaway**
  migrated database. A stand-in SMTP server plays Zoho, so nothing leaves the machine. The header
  explains how to run it. What it proves:
  - the gate;
  - env mailboxes listed with the env servers, and no password in any answer or in the database;
  - the removed routes are gone;
  - the connection test, a wrong password, and the test send with its cooldown;
  - Diagnose;
  - warm-up and pause;
  - a detached mailbox (409 on test, then delete), and delete refused while a mailbox is in env.

  Last run on 2026-12-11, after the Beacon and DNS removal: 39/39. With batches (2026-12-14): 39/39.
- **Sending smoke test** (`scripts/smoke-mailcrm-send.mjs`, Phase 3): same setup, plus
  `MAILCRM_MODE=development` and `MAILCRM_PUBLIC_BASE_URL=http://localhost:8081`. It takes about
  12 minutes, because the sender works in real time. What it proves:
  - planning (a slot per step, a minute apart, today, follow-ups on a later day) and rebuilds without
    duplicates;
  - real sends through the stand-in SMTP server: subject and custom fields, preview text, pixel,
    tracked links but not the unsubscribe link, `List-Unsubscribe` (+ one-click), and the logged
    Message-ID;
  - a refused recipient becomes "bounced"; a refused login pauses its mailbox;
  - an open counted once, a click redirected, and unsubscribe by link and by one-click POST dropping
    the next email;
  - the threaded "Re:" follow-up with In-Reply-To, References and the quote, which completes the
    lead;
  - the Schedule and Queue APIs, and the sending settings;
  - the pre-send hook allowing, denying and holding (signed requests, contact fields, a hold not
    asked again);
  - test mode simulating without delivering.

  - (2026-12-11) a NOTIFICATIONS section: the sent emails make no notification and no
    notification job, while the open and the bounce of the same campaign still make theirs.
  - (2026-12-21, §5A.2 check 5) THE SENDER'S DAY: five sends logged on the mailbox between 00:00 and
    01:00 UTC today, and its daily limit set just above what it sent since 01:00, so the UTC day is
    full while a campaign on `Etc/GMT+1` (whose day began at 01:00 UTC) has room. That campaign's
    lead's email goes and reaches the SMTP stand-in. It runs right after SETUP, before any other
    campaign plans on the mailbox: in a later place the run's UTC campaigns' sends from 00:00 UTC
    tomorrow (23:00 today on UTC−1) took its room and it failed. `SMOKE_ONLY=sender-day` runs only
    this part. It needs the clock past 01:05 UTC. Against the old sender (UTC day) it failed, 6 passed and 2 failed;
    with the fix 8/8 (2026-12-21). Its campaigns, like the other smokes', are made with `batchAuto: false`.
    The whole script on 2026-12-21, on a freshly started API (throwaway Docker Postgres, all 64
    migrations): 101/101.

  Last run on 2026-12-11 (throwaway database, its own API on another port), after the Beacon and DNS
  removal: 95/95. Run it alone: a panel sign-in during the run (its known-IP heartbeat adds `::1`)
  makes the smoke's own opens and clicks count as the owner's, and five checks fail (seen that day).
  Nor beside or straight after the campaigns smoke: its test send from `wrongpw@fake.test` puts that
  mailbox into the 15-minute login cooldown (any refused login does, `transport.ts`), so the refused
  login is never tried and SENDING times out (19 passed, 2 failed, seen 2026-12-14). With batches, on
  a freshly started API (2026-12-14): 96/96.
- **AI settings smoke** (`scripts/smoke-mailcrm-ai.mjs`, 2026-12-11): same setup as the smoke test
  above, with `AUTOFILL_API_KEY=` on the command line so nothing reaches Groq (the script refuses
  an API that reports a key). It proves:
  - owner-only; the view shows Groq, `AUTOFILL_MODEL`'s value and the two variable names, with no
    key, masked key or endpoint;
  - a typed provider, model, key or endpoint is a 400, and the provider and model routes are 404;
  - without `AUTOFILL_API_KEY`, switching on is a 400 naming it, Test connection says so, and
    Health reads "no key";
  - a provider and sealed key saved before the change are ignored, and the next save leaves the
    row with only `enabled`, `testedFp`, `lastError` and `lastErrorAt`.

  About 15 seconds. Switching on with a real key and classifying with it are unit-tested against a
  stubbed provider (`mailcrm-extras.test.ts`); no real Groq call has been made. Last run on
  2026-12-11: 21/21.

  The shared parts of both smoke scripts (the database guard, the stand-in server) are in
  `scripts/smoke-mailcrm-lib.mjs`.
- **Queue audit check** (Phase 3, 2026-12-10, throwaway database, a scratch script not kept in the
  repo): six leads planned into a clean queue that audits and validates clean, then the queue
  damaged in the database (a duplicate slot, a weekend slot, a slot outside the hours). It proved:
  - the audit and Validate queue both find the damage, and an incident opens;
  - the same codes update that incident, and shadow mode changes nothing;
  - in repair mode the trial rebuild is kept, the incident records it, and the next clean audit
    resolves it; one kept trial doesn't latch;
  - a trial that isn't better is rolled back;
  - three kept trials latch the engine to legacy, recorded with their trigger, and the owner's
    switch back clears the latch.

  18/18.
- **Inbox and Leads smoke** (Phase 4, 2026-12-10, throwaway database, scratch scripts: the API
  had no IMAP server, so inbound mail was handed to the real inbound code by a small script). It
  proved:
  - sending from a mailbox, pushed live over the event stream to a lead thread;
  - a reply joining that thread as an unread lead reply, stored once, with a snippet without the
    quote; the lead becoming contacted, with a reply row and its planned sends dropped;
  - the status filter reading the campaign email a thread began with; a reply answering the newest
    message; 404 for an unknown thread, a refused bad recipient;
  - mark read clearing the count, pushed live;
  - a bounce report bouncing the lead it names, and not counting as a reply; other mail under All
    only;
  - Sync now and Show older accepted (Show older at most 60 days); the sync interval setting;
  - the Leads API: paging and search, the bad list, `status=replied` and status + interest on one
    enrollment, lean and full lists, counts, export, recover (409 for a taken address, 400 for an
    empty one), the recovery CSV with its errors, bulk status with an exclusion, mark replied once,
    bulk delete leaving nothing behind but the Inbox thread, 405 on `POST /leads`;
  - the lead page: its mailbox mail and reply, each linked to its Inbox thread; its campaign card;
    history and replies; 404 for an unknown lead.

  44/44.
- **Browser check of the panel pages** (Phases 2–3, 2026-12-10): headless Chrome against a
  production build of the panel (`next build` + `next start`), the API and a stand-in SMTP server,
  on the throwaway database. It was driven by a scratch Playwright script, which isn't kept in the
  repo because the panel has no browser-test setup. Every page was loaded, and the run failed on
  any console error, page error or failed BFF call. It covered:
  - **Campaigns list:**
    - the status badges, including "Needs writing";
    - keyboard reorder and "Save priority order";
    - pause and resume, duplicate, delete, each confirmed;
    - search.
  - **New campaign:** the name check, the browser's time zone, landing on Sequences.
  - **Sequences:**
    - a rich-text step (bold kept), a follow-up replying in thread;
    - preview and a test send, a variant;
    - a personalized step: one lead's custom email (reopened with its text), "Use fallback for
      remaining".
  - **Leads:**
    - a pasted list through the review, a single lead with JSON fields, a CSV through the file
      input;
    - search, a status filter carried into the export link;
    - select the page, exclude one, bulk remove;
    - the sending switch, the interest select, a custom field edited in place (Enter saves, Escape
      cancels);
    - clicking an email to open that lead's queue.
  - **Queue:** the lead's slots, in the campaign's time zone.
  - **Campaign Settings:** a save, and delete from the danger zone.
  - **Schedule:** campaign filter and search, a row's detail, the full preview, clear filters.
  - **Settings:**
    - strategy change with its confirmation, and back;
    - test mode on and off;
    - the pre-send hook saved (the secret never comes back), then off;
    - the time offset;
    - the table of contents.

  The first runs found and fixed three hydration mismatches: dates formatted in different locales
  on the server and in the browser, local times rendered on the server, and dnd-kit's generated
  ids. Last run: 23/23 and 23/23 in the browser, plus 48/48 API calls the screens make, with no
  console errors.
- **Browser check, Phase 4** (2026-12-10, the same setup):
  - **Sidebar and tabs:** the tab order; the unread badge on MailCRM, cleared when the conversation
    is opened.
  - **Inbox:**
    - the IMAP-off notice with Sync now and Show older disabled;
    - Leads / All mail, and a status filter re-reading the list;
    - opening a conversation marks it read and puts it in the URL; a deep link opens it;
    - the email shown safely: no script, the quote folded, the pixel removed, the page title
      untouched; the quote opens and the frame grows;
    - the lead card's link;
    - a reply with To, "Re:" and the quote, sent with Ctrl+Enter as HTML with `gmail_quote`;
    - a live update from another send.
  - **A lead:** breadcrumb, campaign, custom fields, the interaction labels, a row opened to "Open in
    Inbox"; an unknown lead shows Not found.
  - **Leads:**
    - search, the Bounced pill, the links;
    - the Bounced & invalid tab, with `?tab=bad` and its export link;
    - Save & recover, Active only, the toast for a taken address;
    - the recovery CSV;
    - setting an enrollment on three leads, the re-enroll refusal with "select all", and bulk delete
      with an exclusion.

  28/28, with no console errors other than the deliberate 409.
- **Insight smoke** (Phase 5, 2026-12-11, throwaway database, a scratch script): campaigns, leads,
  sends, opens, clicks and replies written into the database, then read back through the API. It
  proved:
  - Analytics by day in the owner's time zone: emails sent, total and unique opens and clicks
    (unique = one address a day), replies; the emails opened and clicked behind the rates; the
    campaign include list;
  - the campaign table: leads, sent, pending, replies, rates, sorting and paging; the per-campaign
    figures and step table, variants included; the Sent emails filters;
  - notifications: one per event for the owner, unread count, read, read all, delete, the
    preferences (event list, hourly cap, sender mailbox) and the emailed copy through the stand-in
    SMTP server, capped per hour;
  - Health: the nine checks, their states, the 15-second cache and `?refresh`;
  - retention deleting only what is past its age.

  77/77.
- **Browser check, Phase 5** (2026-12-11, the same setup as the earlier browser checks):
  - **Analytics** (`/mailcrm`): the KPIs, the date presets and a custom range, the chart legend
    toggles, the campaign picker (search, chips, Escape closes then clears), and the campaign table's
    search, sort and paging;
  - **a campaign's Analytics tab:** the six KPIs, the step table with a variant row, the Sent emails
    pills and their rows;
  - **Notifications:** the list, the category pills and search, a click going to its page and
    marking it read, delete, mark all read; Preferences saved, with its checks;
  - **Health:** the overall banner, the cards with "Fix it" links, mute and Unmute all; the dot on
    the Health tab;
  - **Settings:** the Notifications section and its links;
  - the sidebar badge counting unread replies and notifications.

  The first runs found and fixed four bugs: icon buttons dropping clicks (React re-wrote the SVG on
  each render), the campaign picker's list anchored below its chips, Escape in the picker reopening
  the list, and the Sent emails table misaligned. Last run: 52/52, with no console errors and no
  failed BFF calls.

  Run again on the Phase 6 build: 52/52. The first re-run had 4 failures, all from the tests, not
  from MailCRM:
  - three came from the extras smoke's leftover campaign, whose sent email changed the 7-day
    figures. The smoke now removes its campaigns at the end;
  - one came from the Inbox section, now alone on its Settings tab. The page is too short to
    scroll it to the top, so the check now also accepts the page scrolled to the bottom with the
    whole section in view.
- **Extras smoke** (Phase 6, 2026-12-11, throwaway database, a scratch script). A local webhook
  receiver and a stand-in verification API answered, so nothing left the machine. It proved:
  - **known IPs through the panel:** the heartbeat with the browser's address, "(you)", the 7-day
    expiry, a permanent entry (kept permanent by a later heartbeat), IPv6 written one way, an
    invalid address refused;
  - **webhooks:**
    - the checks on save (an unknown event, a remote http address), the secret sealed and never
      returned;
    - Test with its headers, signature and timestamp, a failing receiver, and Simulate;
    - a real open from an unknown address delivered as `email.opened`, signed and with its
      delivery id; an open from a known IP neither counted nor sent;
    - a failing webhook retried after about 30 s, with 5 tries, and nothing sent once it was
      switched off;
    - edits: every event, the secret cleared, then kept, and a remote http address refused;
  - **verification:**
    - the test gate; the wizard's probe and test (decisions, field values, sources); a changed
      mapping needing a new test; the URL sealed;
    - Verify all: 1 valid, 1 invalid and 1 unknown; the invalid lead unplanned and the valid one
      planned; the counts and the Verified filter; the offer to check again;
    - a re-check firing `lead.verification_changed` (a webhook and a notification) for the one
      changed result only;
    - verify after adding, and a recovered lead's new address checked before it is planned;
    - five failed checks in a row stopping the run: four unknown, three let through, all seven
      planned; the error recorded once, on Health and as `feature.error`;
    - 409 while off, and no lead left pending;
  - **AI settings:** the test gate, missing fields, the key masked and sealed, a saved key not
    offered to another provider, and a switch of provider dropping it;
  - Health's AI and verification facts, the Settings page rendering every section, the deletes
    (404 the second time), and the run cleaning up after itself.

  100/100.
- **AI engine check** (Phase 6, 2026-12-11, throwaway database, a scratch script). The test API
  was stopped and the real code ran in one process, with a stand-in for the provider. The lead's
  replies were fed to the inbound code, as the IMAP sync would. It proved:
  - **off:** the reply is handled (contacted, its planned emails dropped) and nothing is
    classified;
  - **on:**
    - one classify job per reply, sent to the provider's own host with the unsealed key;
    - Quickly's prompt, with the conversation oldest first and then the reply;
    - a model refusing temperature 0 asked again without it, and remembered;
  - **the labels:**
    - "interested" setting the interest and the reply's label, with `lead.interested` at a webhook
      (with the campaign and the reply) and a notification;
    - "Not interested" with a space, after a `<think>` block;
    - "unsubscribed" ending the enrollment, with `lead.status_changed` giving the real old status;
  - **errors:** a provider error kept with the key as `***`, `feature.error` and its notification,
    and no retry; an answer with no label changing nothing; the next success clearing the error.

  27/27.
- **Browser check, Phase 6** (2026-12-11, the same setup as the earlier browser checks, plus a
  local webhook receiver and a stand-in verification API):
  - **Settings:** the five tabs, the hash kept on reload, `?section=` opening the right tab, and
    the scroll-spy and table of contents of each tab;
  - **Known IPs:** one heartbeat per tab; the dialog (add with the format check, "(you)", remove,
    Escape);
  - **AI:** the card, the test gate, the provider picker, a provider that lists no models, the key
    kept out of the page, and no call to any provider;
  - **Email verification:** the five steps from the URL to the test table, then switched on;
  - **Webhooks:** the event groups, an empty pick refused, add, Enable/Disable, edit, Test,
    Simulate with its payload, the request example, delete;
  - **Campaign leads:** Verify all with a toast per result, the badges and the Verified pills, the
    re-check confirm, "Verify emails after adding", everything hidden while verification is off;
  - a `feature.error` notification opening its Settings section, and the campaign list's "Change
    strategy" link.

  48/48, with no console errors and no failed BFF calls.
- **Tracking smoke** (`scripts/smoke-mailcrm-tracking.mjs`, rewritten 2026-12-11 for the removal of
  the Beacon relay and DNS setup, §5E.3). The stand-in SMTP server only, so nothing leaves the
  machine; about two minutes. Its mailbox starts with the old columns filled in (a tracking domain
  and a "connected" Beacon), as a mailbox set up earlier would be. It proves:
  - server info gives the one tracking address and nothing about DNS;
  - the six Beacon and DNS setup routes, the Beacon intake, `tls-ask` and the tracking probe all
    answer 404, and `trackingDomain` on a mailbox edit is a 400 that changes nothing;
  - the mailbox and Health answers carry no Beacon or tracking-domain fields;
  - a request on the old tracking hostname is answered normally (the guard is gone);
  - the preview, and a real send, put the pixel, the tracked link and the unsubscribe link and
    header on the app address, with no trace of the old hostname or relay;
  - the pixel answers as an image webmail may show, and the link redirects;
  - (2026-12-11) mail scanners are not counted (§5A.3), replaying what the owner's live test
    recorded:
    - Google's scanner gets the pixel, and Zoho's servers (IPv4 and IPv6) and Google's scanner are
      sent on to the page, with no open, no click and no notification job;
    - a person opening the email through Gmail's image proxy, and a person's click, each count once
      and make their notification;
    - an open from Zoho's network still counts.

  The scanners and the stand-in people come in through `X-Forwarded-For` (the API trusts one proxy).
  Last run on 2026-12-11: 29/29 (with batches, 2026-12-14: 29/29). Before the fix,
  on the old code, the scanner part failed 5 of its 9 checks (24 passed, 5 failed): the scanner's
  load was an open, the three scanner requests were clicks, and they queued 4 notification jobs.
- **Operations smoke** (`scripts/smoke-mailcrm-ops.mjs`, Phase 7). A stand-in S3 bucket and a
  stand-in webhook receiver on 127.0.0.1. Its restore replaces every MailCRM table of the
  throwaway database. It proves:
  - **API keys:** created once (the key is never stored), listed without the key, reaching only
    their scopes and never the key routes or the restore, and stopping when revoked. On the four
    restore paths (staging a copy and the three steps) a key gets 403 "Only the owner, signed in,
    can restore a backup…" (since 2026-12-11; it checked for "panel" before);
  - **MCP over a key:** initialize, `tools/list` filtered by scope, and `tools/call`;
  - **backup settings:** the cron and webhook checks, with the header and password stored sealed;
  - **Run now:** a copy in the bucket, and the same bytes posted to the webhook; only the newest
    10 copies kept; copies listed, downloaded and deleted;
  - **downloads:** plain, with a one-off password, with the saved password, and refused without
    one;
  - **restore:**
    - the summary without the password, a wrong password refused, a confirmation that works once;
    - the data back as it was, with the backup settings kept, the env mailbox still there and a
      queue rebuild requested;
    - a plain file and a stored copy restoring too.

  Last run on 2026-12-11 (after the queue-lock change): 69/69. After the restore message, on a
  throwaway Docker Postgres and an API on port 8081 (the same day): 72/72. The same script against
  the code just before (commit `f6e1b73`, same database and settings): 68 passed, 4 failed, the four
  restore checks. Since 2026-12-14 its campaign has a batch size of 1, and the restore checks that its
  two batches come back as they were (numbers, times, each lead in its batch in its old order) and that
  the lead-order sequence goes on after the restored rows: 75/75.
- **Campaigns smoke** (`scripts/smoke-mailcrm-campaigns.mjs`, the parity gate). Every §13.2
  campaign and lead rule, over real HTTP. A stand-in Mailtester Ninja and the stand-in SMTP server
  answer, and every campaign sends only on the day after tomorrow, so nothing is due during the
  run. It takes about two minutes. Since 2026-12-11 start its API with
  `MAILCRM_MAILTESTER_API_KEY=smoke-mailtester-key MAILCRM_MAILTESTER_URL=http://127.0.0.1:9197/ninja`;
  without the key it stops and says so. It proves:
  - campaign defaults;
  - adding leads by hand: dedupe, skip duplicates, find-or-create, per-row values, the review's
    shape, replied leads skipped;
  - email verification from env (2026-12-11):
    - the view shows that the key is set, but never the key;
    - the old body, a typed key and `/test-custom` are refused;
    - switching on runs the connection test, and an answer without a verdict keeps it off;
    - while it is off, Verify all is a 409 `VERIFICATION_OFF` whose message names
      `POST /settings/email-verification`, not a screen (it has none since 2026-12-11);
    - the env key is the one used, and Test passes;
  - verify after adding;
  - CSV imports:
    - the dialects and reserved columns, merges, the dry run;
    - an empty file, a file without an email column, and the 25 MB limit (413);
    - the background import, its number job id, the resume from a row offset, and staged files
      deleted after 48 hours;
  - the Leads-tab rows and their stages;
  - personalized steps in both modes, and variants refused on them;
  - search and bulk remove;
  - export;
  - stats;
  - duplicate (a copy is not started) and delete;
  - not started, then Start (2026-12-11): a lead added before Start gets no slot, the picker says
    "not started", Start asks for the `campaign_resumed` rebuild and queues the waiting lead, a lead
    added after Start is queued at once, and a campaign paused after it has sent is Paused, not
    "Not started". 195/195 on 2026-12-11. Since 2026-12-14 (batches): Send now before Start is 409,
    a batch whose time passed before Start goes at Start, and a lead added after Start waits in its
    batch until Send now;
  - preview and test send;
  - every edit that asks for a queue rebuild, and the ones that don't;
  - nine deletes at once beside the rebuilds they ask for, all succeeding with no rebuild failing.

  Its cleanup now fails if any campaign it made can't be deleted. The first run (179 passed,
  3 failed) found two bugs, both fixed:
  - **Deletes deadlocked with queue rebuilds:** bulk remove and campaign deletes against a running
    rebuild sometimes died with "deadlock detected", a 500. Every delete whose cascade reaches the
    slots now takes the rebuild's lock first (`queue/lock.ts`). Those are deletes of campaigns,
    enrollments, leads, mailboxes, steps and variants, and the restore.
  - **Over-limit uploads gave a 500:** a CSV over 25 MB was answered with a 500 instead of a 413.

  While fixing them, two smaller bugs were found and fixed:
  - a rebuild asked for at the moment the running one finished could be lost;
  - a CSV row the parser couldn't read was always reported as row 2.

  Last run on 2026-12-11, after the verification change: 201/201 (throwaway database, its own API).
  (2026-12-21) A new campaign plans its batches automatically (`batchAuto: true`, §5A.8); the
  script's own campaigns are made with `batchAuto: false`, so its batch checks are of the typed size.
  209/209 that day (throwaway Docker Postgres, all 64 migrations, API on 8081).
  With the `VERIFICATION_OFF` check, the same day: 202/202. With batches (2026-12-14): 208/208.
- **Batches smoke** (`scripts/smoke-mailcrm-batches.mjs`, 2026-12-14, §5A.7): the campaigns smoke's
  setup (its API's stand-in SMTP and Mailtester environment). It takes about three minutes, because
  the release sweep runs on the real clock. It proves:
  - the batch size's limits and its default of 500;
  - 5 leads at size 2 make Batches 1–3 (2, 2, 1) at the window start on sending days, with each lead's
    `batchNo` and the batch filter;
  - nothing is planned before Start, and Start releases no batch before its time;
  - a Manual batch has a suggested time; two batches timed a minute ahead are released by the sweep,
    the Manual one between them is not;
  - Send now on the Manual batch queues its leads; again, or a time change on a batch gone, is 409;
    another campaign's batch is 404; half a time is 400;
  - later leads fill the open batch, then make new ones; reschedule the rest; a new size (3) cuts
    only the batches not yet sent again; a time-zone change keeps local times;
  - a paused campaign's due batch waits through a sweep and goes on Resume;
  - a released lead's first email really goes through the stand-in SMTP and is logged;
  - (2026-12-21, §5A.8) **automatic batches**, first, on a campaign left on the default: on the mailbox
    allowed 50 a day, 3 steps a day apart make batches of 15 (`auto` = 50 a day, 45 usable, 3 emails a
    lead), 40 leads are 15, 15, 10 one a sending day at the window start, and the campaign's batch size
    reads 15; a 4th step cuts them again to 11, 11, 11, 7; every day is checked against 45 with what is
    planned on the mailbox, today's sends and the batches still to go; a time edit is 409 `BATCH_AUTO`;
    after Start, Batch 1 is backdated to yesterday with its slots gone (`SMOKE_DATABASE_URL`), and the
    next lead added takes all 11 back into a new batch, with no duplicate slot; turned off, the
    campaign keeps 11 and a time edit is 200. The manual-batch checks above run with `batchAuto: false`.

  Last run on 2026-12-14 (throwaway Docker Postgres, its own API on port 8081): 36/36. With automatic
  batches, on 2026-12-21 (throwaway Docker Postgres `postgres:16-alpine`, all 64 migrations, API on
  8081): 54/54, about six minutes. 0060 itself was
  also tried on a database holding campaigns and leads from before it: each campaign with leads got a
  released Batch 1 holding them, one without leads got none, `seq` followed `enrolled_at`, and running
  the file again changed nothing.

  The other smokes now release batches where they used to rely on an added lead being queued at
  once (`releaseBatches` in `smoke-mailcrm-lib.mjs`: Send now on every batch of a running
  campaign). The campaigns smoke's "not started" section was rewritten for batches.
- **Notifications smoke** (`scripts/smoke-mailcrm-notifications.mjs`, 2026-12-15, §5C.2): a running
  API and a migrated throwaway database it also writes (no SMTP stand-in needed); seconds, one admin
  login, re-runnable. It writes tagged notifications straight into the table (5 opens, 3 unread; 2
  clicks; a reply; a read sync failure), plus one outside the search and one for a temporary second
  admin, and proves:
  - `?event=` lists one type; `byEvent` counts every type, the same whichever is picked, and unread
    ones on the Unread tab; an unknown type is 400; `category` still works;
  - "Mark these as read" marks only that type within the search: the other types, the one outside
    the search and the other admin's stay unread;
  - "Delete these" without a type (or with a bad one, or with `category`) is 400 and deletes nothing;
    with one it deletes only that type within the search, and on the Unread tab only unread ones;
  - `read-all` with no body still marks all of the caller's, and none of the other admin's.

  Last run on 2026-12-15 (throwaway Docker Postgres, its own API on port 8081): 30/30, twice in a row,
  with nothing left behind.
- **Needs reply smoke** (`scripts/smoke-mailcrm-needs-reply.ts`, 2026-12-15, TSB-24, §5B.3): run with
  `DATABASE_URL=<throwaway> SMOKE_BASE_URL=… npx tsx scripts/smoke-mailcrm-needs-reply.ts` against an
  API on the same throwaway database with the smoke mailbox (smoke-mailcrm.mjs's header). It starts the
  SMTP stand-in itself and feeds mail through the REAL `processInbound` (the code the IMAP sync calls),
  everything else over HTTP; seconds, one admin login, re-runnable, and it deletes its threads, messages
  and lead. It proves:
  - a lead's reply is on `?needsReply=true`, `needsReplyCount` goes up by one, and the row and the
    conversation say `needsReply`; reading it (mark-read) keeps it waiting;
  - a bounce report and mail from someone who is not a lead are not listed and leave the count alone;
    "Needs a reply" on such a thread is 400 and the flag stays off;
  - "No reply needed" takes it off (count back), putting it back works, the same value twice changes
    nothing; a newer reply after "No reply needed" puts it back;
  - a reply sent through `POST /unibox/send` reaches the SMTP stand-in and takes it off;
  - no token is 401 on the list and the button; an unknown body field is 400, an unknown thread 404.

  Last run on 2026-12-15 (throwaway Docker Postgres, its own API on port 8081): 31/31. The notifications
  smoke ran again after it: 30/30. A headless Chrome check of the production build the same day showed
  the "Needs reply · 1" pill, the row on it, "No reply needed" beside Reply, and after a click "Needs a
  reply" with the pill at 0.
- **Browser check, notifications split by type** (2026-12-15, headless Chrome and a scratch script,
  the production build of the panel against the same API, 19 notifications written in: 12 opens,
  4 clicks, 2 replies, a sync failure; 14 unread):
  - the pills read All 19 · Email opened 12 · Link clicked 4 · Lead replied 2 · Mailbox connection
    failed 1, with no Email / Leads / System pills and no pill for a type with none;
  - picking Email opened lists the 12, the other pills keep their numbers, and the actions become
    Mark these as read and Delete these;
  - Mark these as read: the toast says 8, Unread drops to 6, the sidebar badge follows, and the button
    goes;
  - the Unread tab's pills count unread ones; a search narrows the pills (All 3, one of each);
  - Delete these: Cancel deletes nothing; the question names 4 "Link clicked"; after it, back on All
    with 15 and no Link clicked pill;
  - Mark all as read with no type picked clears everything and the badge; a reload agrees;
  - no console errors and no failed MailCRM calls.

  30/30. The first runs failed only in the check itself: the login's country picker starts on +1, and
  in a fresh browser the first-visit tour sits over the page and caught the clicks (Esc closes it).
- **Browser check, Phase 7** (2026-12-11, the same setup, plus a stand-in Beacon relay; its
  mailbox-tracking part checked screens removed later that day, §5E.3):
  - **the tour:** opening on the first visit, keys, focus kept in the card, not again after a
    reload, restarted from Help;
  - **the Help menu:** keyboard, About with Copy details;
  - **Deliverability tips:** 4 topics, 17 rules, the table;
  - **the test-mode banner** following Settings → Dev;
  - **mailbox tracking:**
    - the three choices; Beacon connect (a URL without a token and a wrong token refused),
      blocked choices while connected, reuse from another mailbox, disconnect;
    - DNS setup's Verify (5 tries, 8 s apart, with the reason), an unverified hostname refused;
  - **API keys:** a key shown once and working on `/me`, unable to write, revoked;
  - **MCP:** the card;
  - **backups:** a short password refused, an encrypted download, the restore card reading it with
    a wrong and then the right password.

  30/30. The only failed calls were the deliberate ones (the wrong Beacon token and the wrong
  password). The Phase 4, 5 and 6 browser checks were run again on the Phase 7 build: 28/28,
  52/52 and 48/48.
- **Browser check, one sending address** (2026-12-11, the same setup, one mailbox in env). It runs
  the owner's whole path, from sign-in to the analytics:
  - **Settings → Mailbox:**
    - `/mailcrm/mailboxes` redirects to it, and Settings opens on it;
    - a mailbox taken out of env is shown in a list and deleted with Delete;
    - with one mailbox there is no list and the heading reads "Mailbox";
    - Test connection, an Edit of the limits (checked in the database), and Pause with no "move the
      leads" choice.
  - **The campaign:**
    - New campaign shows the address as text, pinned in the database, with tracking on;
    - a step with a link, then a lead added on the campaign's Leads tab.
  - **Not started, then Start:**
    - the new campaign reads "Not started", with Start (disabled until the step) and no Pause;
    - the added lead gets no slot, and the toast says it waits;
    - the Queue tab says so, Settings has no "Pause this campaign" box, and the list shows Start;
    - nothing is sent through a whole sender round;
    - Start asks, sends `paused: false`, reads "Active" with Pause, and queues the lead;
    - at the end, a lead added to the started campaign is queued at once.
  - **The send:** the real sender sends it once a minute to the stand-in Zoho, with `{{name}}` filled
    and the pixel and link rewritten.
  - **Opens, clicks and the reply:**
    - an open from the browser's own known IP isn't counted;
    - an open and a click from another address are counted, and the link 302s to the page;
    - a reply threaded on the sent Message-ID goes through the inbound code (IMAP is off there).
  - **What the owner sees:**
    - the campaign's Analytics reads 100% open, click and reply, and the lead's row shows the three
      flags;
    - the Inbox shows the reply;
    - Analytics, Leads, Notifications → Preferences (the address as text once emails are on),
      Schedule, Health, Queue, campaign Settings and Tips all load.
  - **Errors:** none on any page, no console errors and no failed panel calls.

  55/55, and the delete step 4/4 on the run that had the leftover mailbox. With Not started and Start
  added: 76/76, and 76/76 again after the Beacon and DNS removal. A focused check of the screens that
  removal changed (the mailbox details and Edit form showing one Tracking line, no radio buttons,
  Save untouched by tracking, and no Beacon or tracking-domain card on Health, all for a mailbox whose
  old columns were filled in): 13/13.
- **Browser check, the Inbox name** (2026-12-11, the same setup, with one lead reply handed to the
  inbound code; §1 "Inbox"):
  - `/mailcrm/unibox` and `/mailcrm/unibox?thread=…` answer 307 to `/mailcrm/inbox` with the query
    kept, before signing in and after, and an old link lands on the open conversation;
  - the tab reads "Inbox", links to `/mailcrm/inbox` and shows as open; opening a conversation puts
    `/mailcrm/inbox?thread=…` in the address bar;
  - the lead page's mail reads "Inbox ↗" and "Open in Inbox →", links to the new address and opens
    that conversation, and its hint names the Inbox;
  - Settings → Setup has "Inbox sync", the API-key form's areas include "Inbox", and Health has
    "Inbox and replies";
  - "Unibox" appears on no page: Analytics, Campaigns, Leads, Inbox, Schedule, Notifications, every
    Settings tab, Health and the lead page;
  - no page, console or panel-call errors.

  34/34. A first run got 33/34 because the check read the Inbox while its loading skeleton was still
  showing (fixed in the check). The n8n static checks pass with the new names, and the built node
  lists the resource as "Inbox" (value `unibox`).
- **Browser check, AI, verification and notification emails off the panel** (2026-12-11, the same
  setup, with a feature-error and a reply notification, and two leads marked in the database as
  checked, one invalid and one valid; §1 "AI, verification, notification emails"):
  - **Settings:**
    - the tabs are Mailbox, General, Setup and Integrating, and no tab has an AI, verification or
      notifications section;
    - an old `#features` link and `?section=ai`, `verification` or `notifications` open Mailbox, with
      the query dropped; `?section=api-keys` still opens Integrating.
  - **Notifications:**
    - the tabs are All and Unread only, and an old `?tab=preferences` shows All;
    - a feature error's notification opens nothing and is marked read: in the database too, and the
      Unread count drops;
    - a reply's still opens its lead.
  - **Health:** five checks: Sending (SMTP), Inbox and replies, Mailbox status, Active settings and
    Scheduling engine.
  - **A campaign's Leads tab:**
    - no Verified filter row, no Verify button, and no result on the two checked leads;
    - neither the add card nor the review has "Verify emails after adding";
    - adding a lead sends no `verifyEmails`, and the lead is not set to pending.
  - **Leads:**
    - the column reads "Enrollments", and Bounced & invalid still lists the invalid lead;
    - Save & recover sends `verifyEmail: false`; the lead gets its new address with
      `verification_status` null, and the toast says nothing about a check;
    - the lead page shows no result.
  - **The tour,** in a browser that has never seen it: the Leads step has no verification line and
    its tip says to clean the list; the last step has no AI labels.
  - **Tips:** the list-cleaning rule no longer points at Settings → Features.
  - **Words:** the removed screens' words (Email verification, AI features, Verify all, Email
    notifications, Events to email, Preferences, Features, the env key names and more) are on no
    MailCRM page, shown or hidden. The one exception is the API-key form's Settings area (§1).
  - **Calls:** in 247 calls, neither the browser nor the panel's server asked the API for
    `settings/ai`, `settings/email-verification`, `notifications/config` or a check (read from the
    test API's log).
  - no page, console or panel-call errors.

  62/62. The first run got 56/62. Two failures were bugs in the check: `/AI/i` matched "Mailbox", and
  the column headings are upper-cased by CSS. The other four were the API-key area text above, found
  on each Settings tab. The panel's `npx tsc --noEmit`, eslint on the MailCRM files, `npm run build`
  and `npm run check:wacrm` pass.
- **n8n node** (`n8n-nodes-mailcrm/`):
  - `node test/static.mjs`: every static check passed, and the parity table covers Quickly's 111
    operations (101 mapped, 10 left out since 2026-12-11);
  - `test/live.mjs` against the test API, with keys of different scopes and a mail sink on the
    mailboxes' SMTP: 64/64, in 169 API calls (2026-12-11, after the verification change).
    - The first run that day got 61 passed and 3 failed. Two steps still asked for the AI provider
      list, removed with the AI-from-env change; they now check the env-based settings instead.
    - The third failure, Inbox → Send Email, failed for want of a mail sink. Test mode never
      simulates an Inbox reply, so that step always needs a mail server.
- **By hand** (Phase 1, on preprod; its migrations are applied there since 2026-12-11):
  1. Create a Zoho app password for the address and turn on IMAP Access (§4.2).
  2. Set `MAILCRM_TEST_TO=<your address>` and the address in `MAILCRM_MAILBOXES`, plus the server
     variables if the account isn't in Zoho's India data centre. Restart.
  3. Log in as the owner. MailCRM shows under WACRM; an employee gets 403 at `/mailcrm`.
  4. Settings → Mailbox shows the address as Zoho Mail.
     - Test connection passes SMTP and IMAP.
     - Send test arrives at `MAILCRM_TEST_TO`.
     - Diagnose shows every stage passing.
  5. Edit its limits and switch warm-up on: today's cap becomes the start value. Pause, then resume.
  6. Remove it from env and restart: it shows as detached and paused. Put it back and restart.

## 12. Build phases

| Phase | Contents | Status |
|---|---|---|
| 1. Foundation | Env and migration, durable job runner, the Zoho SMTP transport and Diagnose, env-mailbox sync, owner gating, sidebar, BFF, the Mailboxes page | **Built 2026-12-10**, Zoho only (migrated and smoke-tested on a throwaway database only) |
| 2. Leads and campaigns | Leads, CSV (sync and async), campaigns, steps, variants, personalized steps, rendering, preview and test | **Built 2026-12-10**, backend and panel (smoke- and browser-checked on a throwaway database) |
| 3. Queue engine | Projection, strategies, recalculation, horizon, audit, send worker, pre-send hook, tracking and unsubscribe, bounces, Schedule, the campaign Queue tab | **Built 2026-12-10**, backend and panel (smoke- and browser-checked on a throwaway database) |
| 4. Inbound | IMAP sync of the Zoho mailboxes; reply and bounce detection; Inbox with live updates; lead timeline; Leads page and recovery | **Built 2026-12-10**, backend and panel (smoke- and browser-checked on a throwaway database; IMAP not yet tried against Zoho) |
| 5. Insight | Analytics (the account and each campaign), the 9 health checks (Quickly's 11 without the Google and Microsoft OAuth ones; 5 on the panel since 2026-12-11, §5C.3), notifications and their preferences (and emails from a chosen mailbox; the preferences' screen removed 2026-12-11), sidebar badges, the retention sweep | **Built 2026-12-11**, backend and panel (smoke- and browser-checked on a throwaway database) |
| 6. Extras | AI classification (provider registry), email verification (built-in and custom; custom removed 2026-12-11, §5D.2), webhooks, known IPs (their screens removed 2026-12-11, and the AI and verification screens later that day, §1); Settings in Quickly's five tabs (four since 2026-12-11) | **Built 2026-12-11**, backend and panel (smoke-, engine- and browser-checked on a throwaway database; no real AI provider or Mailtester call yet) |
| Batches (beyond Quickly) | Campaign batches, each with its own date and time or Manual, Send now, the Batches tab, batch size, WACRM's "By hand" renamed Manual (§5A.7) | **Built 2026-12-14**, backend and panel (unit- and smoke-checked on a throwaway database; the panel type-checked, linted and built, not yet tried in a browser) |
| 7. Operations | Tracking domains and Beacon (removed 2026-12-11, §5E.3), backups, API keys, MCP, n8n, test mode and time offset (the Backups, MCP and Dev screens removed 2026-12-11), onboarding, deliverability tips, Help menu | **Built 2026-12-11**, backend, panel and n8n node (smoke-, browser- and n8n-checked on a throwaway database, with stand-ins for the Beacon relay and the S3 bucket) |

## 13. Parity checklist

Every Quickly capability and where it lands. Ticked rows are built **and** covered by a test or
checked by hand. "(fix)" marks a Quickly bug corrected rather than copied. `[–]` marks a capability
the owner dropped on 2026-12-10 with the move to Zoho Mail only: other providers, OAuth, and
mailboxes added or credentials edited in the panel.

### 13.1 Quickly bugs fixed (whole module)
- [x] Test-mode banner reads the right field (Phase 7) · [x] no blank toasts · [x] no undefined button variants
- [x] Deep links keep the section (`?section=`, `?mailbox=`, `?tab=`; Phase 5) · [x] hidden sections left out of the table of contents (Phase 6)
- [x] Webhook toggle labelled by state (Phase 6) · [x] AI key never in a URL: the model list is a POST (Phase 6) · [x] real `nextSendAt` (Phase 3)
- [x] Rate limits on every route · [x] `lead.verification_changed` and `feature.error` subscribable (the event list and notification preferences, Phase 5; the preferences have no screen since 2026-12-11, and the API keeps them)
- [–] Office 365 disconnect keeps the provider (no Office 365) · [x] unpause releases only the mailbox's own pauses
- [x] Single lead delete removes notifications and unsubscribe tokens (Phase 4) · [x] secrets masked in answers (none in them at all)
- [x] API-key scopes enforced (Phase 7) · [x] webhook HMAC `X-MailCRM-Signature` (Phase 6) · [x] notification click routes exist (Phase 5; a feature error opened its Settings section, Phase 6, and opens nothing since those sections went, 2026-12-11)
- [x] A saved AI key is sent only to its own provider · [x] webhook secrets never returned · [x] only a 2xx counts as a delivered webhook (Quickly counted a redirect) (Phase 6)
- [x] Verification: an answer without a verdict is unknown, not invalid · [x] five failures in a row stop the run · [x] no lead left pending while verification is off · [–] a custom test passes only with a real verdict (Phase 6; the custom API was removed on 2026-12-11, §5D.2)
- [x] AI labels written with a space ("not interested") or after a `<think>` block are read (Phase 6)
- [x] Lead filters on the server (select-all with filters) · [x] `ConfirmDialog` / `McModal`, never `window.confirm`
- [x] "Needs writing" reachable: Quickly compared two counts that never overlap (sendable leads vs leads waiting for writing)
- [x] The custom-email editor opens with what was written (Quickly's opened blank)

### 13.2 API behaviour
**Mailboxes** (Phase 1)
- [x] Ramp clock resets when warm-up is enabled, or start/step change while on
- [x] Pausing freezes the ramp clock; unpausing shifts its start by the paused time
- [x] Warm-up switches itself off once the cap reaches the max
- [x] Pause `pause_leads` pauses the enrollments (marked as paused by this mailbox) and deletes their slots; unpause clears only those
- [x] Delete removes campaign links, keeps the send log (mailbox emptied), reassigns with `?reassign`
- [–] Add a mailbox in the panel; connect URL (single use, 15 minutes, signed connected page): mailboxes come from env only

**OAuth connect**
- [–] State nonce, callbacks, disconnect, permissions and token status: no OAuth provider

**SMTP** (Phase 1)
- [x] Diagnose stages DNS…IMAP, stored report, errors and auth cooldown cleared on success, 45 s timeout, 20 s cooldown (429 + `retryAfter`)
- [x] TLS mode inferred from the port
- [–] Saving SMTP settings, and an empty password keeping the stored one: the settings and password are env only

**Recalculation triggers** (Phase 1 requests them; the rebuild itself is Phase 3)
- [x] Mailbox: limits, jitter or warm-up change; pause with `reassign`; unpause; delete with `reassign`; env sync
- [x] Campaign, step, enrollment, lead and strategy triggers, and the edits that need none (Phases 2–3; `match_lead_provider` dropped; the campaigns smoke)

**Campaigns, personalized steps, previews, leads, import, verification, export** (Phase 2; proved over HTTP by the campaigns smoke in §11, unless a row names another phase)
- [x] Campaign stats (total_leads schedule-eligible, sent, scheduled, open/click rates of sent, replies without OOO/auto-reply, sequences, bounced, unsubscribed, needs_custom_email)
- [x] Duplicate: "<name> (Copy)" with settings, mailboxes and steps; no variants, priority or leads. Unlike Quickly the copy is paused, i.e. not started (owner, 2026-12-11)
- [x] Delete: unsubscribe tokens and cascades, then orphan leads with their logs and replies
- [x] Custom email write: 400 on a terminal enrollment; `wait_for_all` activates when all are written; `asap` on the first write; each write recalculates
- [x] Variant endpoints refuse personalized steps (400)
- [x] Preview: `variant_id` beats overrides; placeholders without a lead; HTML normalized; tracking injected with log 0 and a `tracking_note`
- [x] Send-test: "[TEST] " prefix, from the campaign's first mailbox, no log row
- [x] Add leads: batch dedupe; `skipDuplicates` across all campaigns / this one; find-or-create filling only empty fields; per-row status, interest, verification; `needs_custom_email` unless asap; `verifyEmails` pending + background; replied leads skipped with stop-on-reply; `confirmOnly` shape `{preview, total_valid, providers, flagged: {invalid_format, duplicates_in_batch}}` (the lead's MX provider is still detected and shown; matching leads to mailboxes by provider is dropped)
- [x] CSV: 25 MB, dialect sniffing, reserved columns email/name/status/interest/email_verification_status, dry run (first 100 invalid + count), async resumable by `row_offset`, 5 attempts
- [x] Campaign-lead rows: stage ("—" / "Step N" / "Complete"), opened/clicked/replied, provider (MX), from_inbox_email, interactions, needs_custom_email, `personalized[]` {written, already_sent}
- [x] Search over email, name, `custom_data.company`, `custom_data.domain`; bulk remove keeps the lead
- [x] Verification: background, `?reverify`, a blocking result deletes the lead's slots, sendable leads planned as each part of about 20 s finishes (Quickly: 60 s batches), `lead.verification_changed` on a re-check, `feature.error` with the last error (Phase 6)
- [x] Campaign export columns and `leads_<name30>.csv`
- [x] Global leads filters (`q`, status incl. invalid/replied, `bad_only`, interest incl. none, status+interest on one enrollment) (Phase 4)
- [x] Global export columns; bulk delete in batches of 1000 across notifications, tokens, logs, replies, slots, enrollments (Phase 4)
- [x] Recover: new email, MX provider reset, every enrollment active, verification pending once verification exists (Phase 6); codes not_found / empty_email / duplicate_email (409); recovery CSV; mark replied (Phase 4)

**Schedule, Inbox, analytics, settings, backups, webhooks, health, API keys** (Phases 3–7)
- [x] Schedule sent/scheduled filters (`days_back`, `days_ahead`, limit ≤5000, offset, include_body/events, campaign, q); scheduled = unpaused active/contacted; detail content resolution and events (Phase 3)
- [x] Campaign queue, queue summary (per day, per mailbox, leads missing a step) and per-campaign recalculation; recalculate-all queued or `?sync`; test mode, time offset (writes in development mode only), scheduling strategy (rebuilds) (Phase 3)
- [x] Inbox send with In-Reply-To, mirrored, SSE `unibox.thread.updated` (Phase 4)
- [–] Gmail push (Pub/Sub) and Graph change notifications: IMAP polling only
- [x] Analytics summary per day (in the owner's time zone: fix); campaigns table and sorts; open and click rates from opened and clicked emails, so never over 100% (fix) (Phase 5)
- [x] AI and verification refuse enabling until tested; changed settings need a new test (Phase 6; since 2026-12-11 both read their key from env, and a changed env key needs a new test) · [–] verification test-custom (≤20, sampling, result fields; the test didn't save the mapping): removed with the custom API on 2026-12-11 (§5D.2)
- [x] Known IPs (upsert, 7-day expiry, `is_current`, the heartbeat with the browser's address) (Phase 6)
- [x] Pre-send hook URL rules (https, or http to localhost), SSRF check at save and per request, sealed secret, `clearSecret`, empty URL = off (Phase 3; the env override is dropped)
- [x] Backups: config (cron, copies kept in the private S3 bucket with the newest 10 kept, rather than on the server's disk, webhook), encryption (≥8 chars, hint ≤200), download modes, restore metadata → preview (15 minutes, for the admin who uploaded) → execute (once) (Phase 7; the operations smoke and `mailcrm-backup.test.ts`)
- [x] Webhook delivery (payload, Bearer + HMAC + `X-MailCRM-Delivery`, `<`/`>` stripped, SSRF re-check, notification dispatch) (Phase 6)
- [x] Health payload (version, queue, backlog, pool, SMTP, mailboxes, sync, AI, verification, test mode; no OAuth tokens), 15 s cache and `?refresh` (Phase 5; no tracking-domain or Beacon fields since 2026-12-11, §5E.3)
- [x] API keys `mc_` + 48-byte token, 12-char prefix, hash only, shown once, soft revoke

### 13.3 UI
**Shell**
- [x] Sidebar badges: unread lead replies (Phase 4), "99+", unread notifications (Phase 5) · [x] health dot on the Health tab (Phase 5) · [x] Help menu: App tour, Deliverability tips, "About & docs" (Phase 7)
- [x] Polling pauses while the tab is hidden · [x] toasts: error, success, info, warning · [x] all confirmations in-app dialogs · [x] Escape closes the top dialog only
- [x] Onboarding tour: 7 steps with highlights and a tip, clickable dots, skip / back / next / "Get started", ← → Enter Esc, remembered in this browser, restarted from Help (Phase 7)

**Mailboxes** (Phase 1)
- [x] Cards: avatar (the address's initial), warm-up stage, sent today / effective cap, status badge, detached badge
- [–] Provider mark and token-expired badge: one provider, no tokens
- [x] Detail: banners, today's progress, settings, warm-up, tracking (always the app address), date added
- [x] Actions: Edit, Pause (modal), Resume, Delete (offers to reassign when used)
- [–] Reconnect, Copy connect URL: no OAuth
- [x] Edit: read-only email, sender name, the Zoho connection read-only with the last send error, limits 1–1000 / 1–120 / 0–10 in 0.5, warm-up with explanation, Keep / Discard / Save
- [x] Edit: Diagnose and Send test
- [–] Add modal (provider choice, OAuth notes, SMTP/IMAP fields, Diagnose unsaved settings, create → credentials → test → test send): mailboxes come from env only
- [x] Diagnose report: stages with raw lines, verdict, hints, copy, suggested mode with the `MAILCRM_SMTP_PORT` to set, countdown after a 429
- [–] Tracking options (app default / Beacon / DNS): built in Phase 7, then removed by the owner on 2026-12-11; every mailbox uses the app address (§5E.3)

**Campaigns, New campaign, the campaign page, Schedule, Settings** (Phases 2–3; browser check in §11)
- [x] Campaigns list:
  - strategy banner with the change link, and the "reorder needs…" notice;
  - search, sort, paging;
  - drag reorder (keyboard too) only in priority order, with no search and at most 1000 campaigns, then "Save priority order";
  - status badges and the progress breakdown;
  - pause/resume, duplicate (toast) and delete, each confirmed;
  - (beyond Quickly, owner 2026-12-11) "Not started" and Start, confirmed.
- [x] New campaign:
  - name, mailboxes with their daily cap, days (Mon–Fri), 09:00–17:00;
  - searchable time zones with offsets (at most 100 results, the browser's by default);
  - the toggles with their dependencies, and Quickly's three warnings.
- [–] The "match lead provider" toggle: dropped with Zoho only
- [x] Campaign Analytics tab: the six figures · [x] the chart, step analytics (variants with their switch, Opportunities) and the sent-emails table with its 8 filters, 100 a page (Phase 5)
- [x] Sequences tab:
  - timeline cards ("Reply in thread", custom/fallback labels, HTML and Personalized chips, "Day N", wait connectors);
  - step Preview / Edit / Delete;
  - variants: add, switch, 80-character snippet, preview, edit, delete, empty state;
  - step form:
    - standard ↔ personalized, swapping the content and fallback fields, and wait days;
    - HTML toolbar (H1–H3, bold, italic, underline, strike, lists, link, quote, code, clean) or plain text;
    - override warnings, preview text ≤150, click-to-copy variables;
    - discard guard;
  - preview as a lead with unsaved edits and the tracking note, and a test send (Enter sends);
  - personalized section:
    - mode banner, "X of Y written", "Use fallback for remaining" with its checks;
    - filters and search, progress dots, partly written leads first;
    - the custom-email editor with its required-field rules.
- [x] Leads tab:
  - export of the filtered list, and file import (dropped anywhere);
  - add card: format help, single entry with the JSON check, bulk paste with header detection, skip duplicates, the review dialog;
  - search (400 ms), and status pills with counts plus the interest, opened, clicked and replied filters, all on the server;
  - select-all with exclusions and bulk remove;
  - columns: email → queue, name, badges, stage, mailbox, provider pill, custom fields edited in place (Enter/Escape), added, sending switch, interest, remove;
  - pages of 100.
- [–] Leads tab verification: "Verify all" with the re-verify confirm and 5 s polling that toasts each result, "verify after adding", the verified filter with counts, a badge per lead (Phase 6). **Removed from the panel later on 2026-12-11 (owner):** all of it, with the result badge on the Leads list and a lead's page; the API keeps verification (§5D.2)
- [x] Queue tab:
  - Recalculate, and the lead filter chip;
  - summary with the incomplete-leads warning, the range, and the collapsible load per day and per mailbox;
  - Sent list and Upcoming by date in the campaign's zone, with Today/Tomorrow tags and past dates greyed;
  - pages of 100.
- [x] Campaign Settings tab: the campaign fields plus sequence mode, priority and pause; the warnings; danger zone
- [x] Schedule:
  - status bar: test mode, server time, next send, running, last check, sent since start, strategy link;
  - 30 s refresh and the refresh button, stats;
  - filters (campaign, sent/scheduled, search, clear) and days back/ahead (new);
  - Recalculate all, polled up to 120 s;
  - lists grouped by date in the campaign's zone, row detail, full preview, load more by 200.
- [x] Schedule: Validate queue (Phase 3; browser-checked in Phase 5)
- [x] Settings, part: scheduling strategy (confirmed when campaigns have leads), test mode, pre-send hook, time offset (development), "On this page". **Changed 2026-12-11 (owner):** [–] test mode and the time offset left Settings with the Dev tab; test mode is turned off from its banner (§5A.5)
- [x] Settings → Queue engine: mode, latch, audit mode, last audit and incidents, run now, switch engines (Phase 3; browser-checked in Phase 5)
- [x] Settings → Inbox sync: the sync interval, 1–60 (the API in Phase 4, the Settings section in Phase 5) · [–] Settings → Notifications: whether emails are on, links to the list and the preferences (Phase 5; removed from the panel later on 2026-12-11 (owner), with the Features tab)
- [x] Settings navigation: Quickly's five tabs in the hash, `?section=` opening the right tab, "On this page" per tab with scroll-spy (Phase 6; [–] the Dev and Features tabs, removed 2026-12-11: an old `#dev` or `#features`, or a removed section, opens Mailbox)
- [–] Settings → Known IPs: the dialog, add with the format check, "(you)", remove (Phase 6; the screen was removed by the owner on 2026-12-11, and the API keeps the list, §5D.4)
- [–] Settings → AI: the feature card, its on switch gated by a test, provider and model pickers (≤50, free text, loaded by themselves), the key, the unsaved notice, test, save (Phase 6). **Changed 2026-12-11 (owner):** the provider, model and key come from env (Groq, `AUTOFILL_API_KEY` / `AUTOFILL_MODEL`) and are shown read-only; the on switch runs the test itself; [–] the provider and model pickers, the key field and Save. **Removed from the panel later on 2026-12-11 (owner):** the whole card, with the Features tab and Health's AI check; the API keeps the classifier and its settings (§5D.1)
- [–] Settings → Email verification: Mailtester's key, or the custom API's five steps (URL with `{email}`, method, response preview, field, good and bad values, a test of up to 10 addresses with its decision table) (Phase 6). **Changed 2026-12-11 (owner):** the key comes from env (`MAILCRM_MAILTESTER_API_KEY`) and is shown only as set or not; the on switch runs the test itself; Test connection and the last error stay; [–] the key field and the custom API's five steps (§5D.2). **Removed from the panel later on 2026-12-11 (owner):** the whole card, with the Features tab and Health's check; the API keeps verification (§5D.2)
- [–] Settings → Webhooks: add (URL, secret, description, every event or a grouped pick with select-all and its mixed state, empty pick refused), the list (active dot, event chips), enable/disable labelled by state, edit in place, test, simulate with the payload, delete (Phase 6; the screen was removed by the owner on 2026-12-11, and the API keeps webhooks, §5D.3)
- [x] Settings, the rest: About (version, mode, Copy details), API keys (shown once, copy, expiry, revoke) (Phase 7) · [–] Backups and MCP (endpoint, tools, client config): their screens were removed by the owner on 2026-12-11 (§5E.5, §5E.2)
- [–] Settings → Gmail push topic and token: IMAP polling only

**Leads, Lead detail, Inbox** (Phase 4; browser check in §11)
- [x] Leads page:
  - tabs All and Bounced & invalid, with counts;
  - export, and a recovery CSV (confirmed);
  - status pills, interest pills, search (350 ms), on the server;
  - bulk bar: delete, set enrollment, re-enroll (bounced or invalid leads only), each confirmed;
  - select-all with exclusions;
  - columns: email link, name, check and enrollment pills (+N), campaign chips, mailbox per campaign, enrolled;
  - Bounced & invalid: new address, "Save & recover", "Active only".
- [x] Lead detail: breadcrumb, check and provider chips; campaign cards (status, interest, opened / clicked / replied, paused, enrolled); custom fields; interactions opening to channel, campaign, time, Message-ID, snippet and "Open in Inbox"; error state
- [x] Inbox:
  - total, Leads / All toggle, 12-value status filter, infinite scroll by 25;
  - rows: mailbox, status chip, unread dot, subject, lead, snippet, time;
  - "Show older" (7 days); the first sync starts by itself when empty and is polled every 2 s; "Sync now" shown (Quickly hid it);
  - conversation: marked read at once, headers, HTML made safe with tracking taken out and quotes folded, attachments;
  - reply: To = the last sender from the other side, the quote toggle, HTML when quoted;
  - live events folded into one refresh a second later; deep links.

**Analytics, Notifications, Health** (Phase 5; browser check in §11) **and Deliverability tips** (Phase 7)
- [x] Analytics:
  - KPIs: sent, reply rate, click rate;
  - presets 7 days, last week, 30 days, last month, 90 days, and custom from / to (the time offset respected);
  - the chart's 6 lines: legend switches, all-zero lines off at first, zoom to 3 days (Ctrl/⌘ + scroll and + / −; a plain scroll still scrolls the page: fix), a table of every figure;
  - campaign include search (250 ms) with chips, keyboard-operable;
  - the table: search, sort, 50 a page; name, leads, sent, pending, progress, replies, reply / open / click rates; empty states.
- [x] Notifications:
  - mark all read; tabs All, Unread (in the URL; [–] Preferences, removed 2026-12-11); search; category pills Email, Leads, System;
  - an icon per event, "New", time ago; `**bold**` / `*italic*` shown as such (Quickly showed the asterisks);
  - a click marks it read and opens its lead, campaign or mailbox (route fixed); delete; load more;
  - [–] preferences: email on or off, address, rate per hour, sending mailbox, every event or a picked set (all 18, grouped). Removed from the panel on 2026-12-11 (owner); the API keeps them (§5C.2).
- [x] Health: the checks with issues, fixes and "Fix it" links; mute per check (this browser) and "Unmute all"; the overall banner, "checked X ago", refresh every 5 minutes
- [–] Health: the Google OAuth and Microsoft OAuth checks (Zoho only)
- [x] Deliverability tips: 4 topics, 17 numbered rules with tags, the quick-reference table (Phase 7)

### 13.4 Engine
**Durable jobs** (Phase 1)
- [x] Defaults (queued, 3 attempts), partial unique dedupe index on queued/running
- [x] Lease 90 s, heartbeat 20 s, 7-day retention pruned hourly, ≤500 jobs or 8 s per tick
- [x] Enqueue under an advisory lock; running duplicate → `rerun_requested`; queued duplicate left alone
- [x] Claim `recalculate%` first, then `run_at`, then id; `skip locked`; attempts counted before the handler; expired leases reclaimed
- [x] Backoff `30·2^min(n−1, 8)` s; `last_error` "Class: msg" (4000 chars)
- [x] Rebuilds serialized by the `mailcrm:queue_recalculate` advisory lock (Phase 3)
- [x] Attempt limits: webhook 5, notification 3, audit 2, retention 1
- [x] Campaign batches (beyond Quickly, 2026-12-14), each released at its time by the `release_due_batches` job or by Send now; unreleased leads never reach `schedulableIn` (§5A.7)

**Transports** (Phase 1)
- [–] Gmail API and Microsoft Graph sending
- [x] SMTP: recipient refused → invalid, sender refused → auth, DATA 5xx → bounce, DATA 4xx → transient, auth → auth, connection → transient; success clears the streak; thread key = first References id or its own Message-ID

**SMTP utilities and Diagnose** (Phase 1)
- [x] Plain SMTP refused (test-only switch, never on 465/587) · [x] 30 s send / 15 s test timeouts · [x] port inference
- [–] Private hosts refused: the hosts come from env, never from a request
- [x] Quickly's 8 sanitized error categories · [x] health failing / ok / unknown, failure threshold 3
- [x] Diagnose: 8 s per stage, 30 s total, Cloudflare flag, real probe message (`X-MailCRM-Diagnose: 1`), alternate TLS mode as `suggested_mode`, credentials redacted

**Render, MIME** (MIME in Phase 1, the rest Phase 2)
- [x] MIME: text + HTML alternative, quoted-printable, From with name, Message-ID `<ts.pid.rand@host>`, In-Reply-To/References, List-Unsubscribe (+Post)
- [x] Variables, nested `{{random: a | b}}` (one choice per email, depth 10), unknown tokens kept, quote format, HTML normalization (Phase 2, `mailcrm-content.test.ts`); `{{signature}}` from the mailbox (new)

**Settings and secrets**
- [x] Nothing generated or secret stored in plain text (Phase 1 stores no secret; later ones are sealed with `ENCRYPTION_DATA_KEY`)
- [x] One `mailcrmNow()` helper applies `time_offset_days`
- [x] Sync interval picked up live (Phase 4) · [x] `/status` with a real `nextSendAt` (Phase 3)

**Phase 3** (unit tests `mailcrm-placement.test.ts`, `mailcrm-pre-send-hook.test.ts`; smoke `smoke-mailcrm-send.mjs`)
- [x] Eligibility: verification, sending pause, terminal enrollment, blocking interest; SQL form with stop-on-reply
- [x] Placement: time parsing ("24:00" = 23:59, invalid = 09:00), grid + jitter reverted past the window end, today's next free minute (1-minute buffer, ≥ last + wait), past the window → next sending day
- [x] Sticky mailbox (latest log, else first slot), round-robin start by lead id, 30-business-day lookahead for new multi-step leads, follow-up dates in sending days, a full mailbox pushes one day, 365 tries
- [x] Partly sent leads first; ASAP readiness by a real override, keyed on step **position** (fix); preseed of existing slots and today's sends; round-robin batches; variant uniform over default + enabled
- [x] Modes: v2 (45-day horizon, an unplaceable step stops the lead) and legacy (no horizon, skip); daily horizon extension in keyset pages (fix: ASAP filter applied there too); new-lead reservation respects the horizon (fix)
- [x] Campaign recalculation: paused / no mailboxes / no steps → slots deleted; else delete, preseed, two passes, variants
- [x] Slot scan: due in 60 s, upcoming then overdue by a rotating cursor, batch 500, one timer per slot, 8 send places, per-mailbox mutex + advisory lock
- [x] Gates 1–9 in Quickly's order (window inclusive, cap on the UTC day, 20 s gap slack); `daily_limit` once per day (fix)
- [x] Content: variant if still enabled else re-pick, personalized override else fallback, threading only on a blank subject (In-Reply-To, References, cross-campaign thread guard, "Re: " or "(no subject)"), the order of operations (subject, format, unsubscribe token, body stored before preheader/tracking/quote, preheader, from-name, log row, tracking, quote after tracking, headers, commit, send)
- [x] Outcomes: bounce / invalid recipient, auth / permission (pause, `token_expired`), transient (keep; `inbox.send_failing` after 3), success (ids stored, slot deleted, contacted / completed)
- [x] Events only after the commit (fix); a step with a log row is never resent, and an interrupted send is settled, not resent (new)
- [x] Test mode: simulated sends with simulated opens (40 %), clicks (half) and replies (15 %, through the real reply handling: fix); never delivers (fix)
- [x] Tracking: absolute http(s) hrefs rewritten (not mailto, #, tel, relative, or our own), bare URLs linked, 16-byte click tokens and 8-byte pixel tokens, pixel before `</body>`; opens deduped per log + IP for 5 s under a row lock; known IPs skipped; a click doesn't set opened; unknown click 404; mail scanners skipped (new, owner 2026-12-11: Google's delivery scanner, and clicks from Zoho's network; `mailcrm-scanners.test.ts`, §5A.3)
- [x] Unsubscribe: invalid 404, already-done page, unsubscribed + interest cleared + slots deleted + events; one-click POST (fix) and the real old status in the event (fix); TLS ask
- [x] Pre-send hook: 3 s timeout, hold retry 6 h default / 7 days max, 30-day reuse, payload and contact fields with size caps, `v1=` HMAC, headers, strict address check per request, error texts, errors never reused, decision kept on the lead, deny pauses + drops + `lead.status_changed`, hold / on-error, never in test mode
- [x] Queue audit and failsafe: issue codes, incidents (updated in place, resolved by a clean audit, 30 days / 500), score, repair trial kept only if strictly better, three wins in 7 days or a failed rebuild switch to legacy, the owner switches back, hashed ids; `validate-queue` (unit test `mailcrm-queue-audit.test.ts`, audit check in §11)
- [x] Fixes: a switch of engine mode rebuilds at once; the horizon extension counts what it adds
- [x] Client IP only from trusted proxies (`MAILCRM_TRUSTED_PROXIES`, headers in Quickly's order, lists read from the right: fix; `mailcrm-client-ip.test.ts`) · [–] Beacon: removed 2026-12-11 (§5E.3)

**Inbox sync** (Phase 4; unit test `mailcrm-unibox.test.ts`, smoke in §11)
- [x] IMAP: skipped without `MAILCRM_IMAP_HOST`, INBOX read-only, UIDVALIDITY reset, at most 200 a run (oldest first: fix, Quickly lost the rest), the mailbox's own mail skipped, key `{uidvalidity}:{uid}`, threading through the In-Reply-To/References of known messages, `imap_auth_failed` / `imap_sync_failed` only on a change of state (fix), a server out of reach only after 30 minutes / three runs without a good sync (fix, 2026-12-14)
- [x] Limits: first sync 7 days, thread view 200, four mailboxes at once, one sync per mailbox, paused mailboxes keep syncing; Show older 7 days (up to 60)
- [x] Snippet 180 characters without quotes, signatures or preview text; the notification count is the number of unread lead threads
- [x] Reply handling: the lead by From, else the one lead and campaign of the thread; the thread flagged as a lead thread and unread; the campaigns from the match, else the thread's log, else every enrollment; per campaign once: the reply row, active → contacted, slots dropped, live update, `lead.replied` with `campaign_id` (fix), the reply hooks (AI in Phase 6); a sent message to a lead flags the thread
- [x] Bounce reports: daemon sender and bounce-like subject, recipient in Quickly's order; enrollments bounced and slots dropped, `email.bounced` (first 300 characters) and `lead.status_changed`; unsubscribed leads left alone and never a reply (fix)
- [x] Sent mail mirrored with `local-{sha1}` keys
- [–] Gmail History and push, Graph delta and subscriptions, OAuth token refresh: IMAP only

**Notifications and retention** (Phase 5; unit test `mailcrm-insight.test.ts`, smoke in §11)
- [x] Every event queues a `notification_dispatch` job (3 tries): an in-app row for every owner, then an email only when it's on and the event is picked (none = all). **Changed 2026-12-11 (owner):** [–] `email.sent` makes no notification (webhooks still get it)
- [x] Hourly cap, counted only when the email goes out; the body ends with "View in MailCRM" links (`MAILCRM_PANEL_URL`); sent from the chosen MailCRM mailbox (Quickly used the owner's Google or Microsoft login)
- [x] Quickly's per-event texts, with its slips fixed: the `email.sent` precedence bug, the status-change keys, the verification change read as an AI label, leads named by id
- [x] Retention: opens and clicks after 365 days, notifications after 90; batches of 5000, each its own statement; 0 days turns a part off; 03:15 nightly on the owner clock

**AI, webhooks and verification** (Phase 6; unit test `mailcrm-extras.test.ts`, the extras smoke and the AI engine check in §11)
- [x] AI: on only when switched on with a provider, model and key; a job after the reply is stored; the context (the thread's messages at 1500 characters each, else the first campaign email at 2000; the reply at 4000) under Quickly's section headers; Quickly's system prompt word for word; temperature 0, asked again without it for a model that refuses it, remembered per model
- [x] AI labels in Quickly's order, plus "not interested" with a space, "uninterested" and a `<think>` block (fix); unsubscribed / wrong person end the enrollment (interest cleared, slots dropped), the other labels set the interest; then a re-plan and `lead.<label>` per campaign, plus `lead.status_changed` when an enrollment ended (new)
- [x] AI errors: the key scrubbed, the last error kept (500 characters), `feature.error`; the key test "Say 'Hello'"
- [x] Webhooks: one job per matching webhook (5 tries, 30 s / 1 / 2 / 4 minutes apart), the timestamp set per attempt, 10 s timeout, no redirects, the address checked again per request, `<` and `>` stripped, a sample payload per event, `campaign_id` on `lead.replied` (fix)
- [x] Mailtester: its URL, 15 s, 3 tries, a 429 waiting 3·(n+1) s, an error 2 s; Quickly's mapping, and an answer without a verdict counted as unknown (fix)
- [–] Custom verification: `{email}`, the strict address check, no redirects, GET or POST, the dot path compared ignoring case (built in Phase 6, removed by the owner on 2026-12-11, §5D.2)
- [x] The verification run: one lead at a time; invalid or risky drop the lead's slots in every campaign (the result belongs to the lead); the rest planned as each part finishes (about 20 s; Quickly flushed every 60 s); `feature.error` on a failure; five failures in a row stop the run (fix)

**CSV, MX, personalized reconcile and backup** (Phases 2 and 7)
- [x] Every rule listed for these in the plan's Appendix §E, including each "(fix)", except the dropped ones:
  - the planner's provider match;
  - the env overrides of the pre-send hook and the engine tuning (they become panel settings and
    code constants).

  Covered by `mailcrm-content.test.ts` (CSV reading, row numbers, address checks, the MX table and
  its cache), `mailcrm-backup.test.ts` (the file format, encryption, the schedule, the 15-minute
  restore window), the campaigns smoke (imports, dry runs, merges, the resume, the 48-hour sweep of
  staged files, the personalized reconcile) and the operations smoke (backup runs, the newest 10
  copies, downloads, the three-step restore).

## 14. Known limits

- **On the preprod database, not in production.** 0053, 0055, 0056 and 0057 applied cleanly to
  throwaway PostgreSQL 18 databases on 2026-12-10 and 2026-12-11, and the smoke tests passed against
  an API running on them. On 2026-12-11 all four were applied to the preprod database
  (PostgreSQL 18.6), with WACRM's 0054 between them. The preprod API doesn't run MailCRM code yet,
  because the code isn't committed or deployed, so the tables stay empty until it is. Production has
  none of these migrations.
- **Zoho and Gmail by hand, once.** On 2026-12-11 a laptop API reached the owner's Zoho mailbox:
  the SMTP and IMAP logins passed (IMAP after the owner turned on IMAP Access). Behind a Cloudflare
  quick tunnel it sent a tracked campaign to Gmail:
  - Gmail's image fetch counted the open, from a Google address 19 s after the send;
  - the link click was counted and redirected;
  - the reply was read by the IMAP sync and recorded.

  The automated tests still use a stand-in SMTP server and hand replies to the inbound code.
- **Opens, clicks and replies on a local API.** A run on a laptop shows 0% with nothing broken,
  for these reasons:
  - **Tracking is off by default.** A new campaign has "Track email opens" and "Track link clicks"
    off (as in Quickly), so nothing is rewritten; Analytics says "Not tracked". Turn them on in the
    campaign's Settings before it sends.
  - **The links point at the laptop.** With `MAILCRM_PUBLIC_BASE_URL` blank they use `APP_BASE_URL`,
    e.g. `http://localhost:8080`. A lead's mail app (and Gmail's or Zoho's image proxy) can't
    reach that, so no open or click arrives. They need a public https address: the deployed API,
    or a tunnel to the laptop. **Not ngrok's free plan:** it answers any browser-like request
    (Gmail's image proxy included) with its "You are about to visit" page, so the pixel never
    reaches the API and a click needs an extra "Visit Site". A Cloudflare quick tunnel
    (`cloudflared tunnel --url http://localhost:8080`) has no such page.
  - **Your own opens don't count.** Opening a test email in the browser the panel runs in comes
    from a known IP (§5D.4), which is skipped.
  - **Replies:** with `MAILCRM_TEST_TO` set, every email goes to that address, and mail from the
    mailbox's own address is skipped, so replying to yourself is never a reply. A reply must come
    from the lead's address, or in the thread, and is seen at the next sync (5 minutes, or Inbox →
    Sync now).
- **No real AI provider or Mailtester call yet.** The checks used stand-ins for both. With their
  screens gone (2026-12-11), the first real check would be the API's test route
  (`POST /settings/ai/:id/verify`, `POST /settings/email-verification/test`), with the key set.
- **One AI provider: Groq, from env.** Using another provider (or a model server on the API's own
  machine) means a code change to `AI_ENV` and its env variables; the request shapes for Quickly's
  19 providers are still in `ai/providers.ts`.
- **AI labels only new replies:** a reply that arrived before the classifier was switched on isn't
  labelled afterwards (as in Quickly).
- **Webhooks must use https.** One on the API's own machine works only in development mode.
- **Since 2026-12-11 some settings can be reached only through the API, not the panel.** That
  covers webhooks, known IPs, the MCP setup, backups and test mode on, and (later that day) the AI
  classifier, email verification and the notification emails. Restore can't be reached at
  all without a screen, since API keys can't use it. Before bringing a screen back, ask the owner.
- **Known IPs only catch the owner's own address.** A mail app that loads images through a proxy
  (Gmail, Apple Mail Privacy Protection) opens the pixel from the proxy's address, which no list
  can know. The "(you)" address is the one the panel's server sees for the browser.
- **Replies are read by polling.** Zoho has no push for IMAP, so a reply is seen at the next sync
  (every 5 minutes by default; Settings → Inbox sync). A follow-up due inside that gap can still go out.
  Only INBOX is read: a reply that Zoho files elsewhere (spam, a filter's folder) isn't seen.
- **Inbox status filters** only match conversations that began with a campaign email (Quickly's
  rule); a lead's own first email shows under "All statuses".
- **The Inbox live stream** runs inside the API process. With more than one API process, a
  browser only hears the events of the process it is connected to (the 60-second re-read covers
  the rest). The API runs as one process today.
- **Backups have only met a stand-in.** The checks used a stand-in S3 bucket on the test machine.
  The first real check is "Run backup now" against the real bucket, followed by a restore on preprod.
- **The MCP origin check needs `CORS_ALLOWED_ORIGINS`.** With it blank, a browser page on any site
  could send MCP requests. They would still need a valid API key, which a page can't read.
- **A malformed JSON body gets a 500, across the whole API.** The app-wide error handler has no
  case for the body parser's errors, so a broken JSON body is answered `500 INTERNAL_ERROR`
  instead of a 400. This predates MailCRM and is left as it is. MailCRM's own uploads (CSV files and
  backups) map those errors to 400 and 413 themselves.
- **Unique opens and clicks are per IP address and day** (Quickly's definition, kept for the chart):
  one person on two devices counts twice, and an office behind one address counts once. The open and
  click rates don't use them: they count opened and clicked emails (§5C.1).
- **Some machine opens and clicks still count.** Google's delivery-time scanner and Zoho's servers
  are recognised and skipped (§5A.3). Other mail-privacy proxies (Apple Mail Privacy Protection)
  and security scanners (Microsoft Safe Links, Mimecast, Proofpoint …) load the pixel or follow
  links too, so open and click rates can still run high.
- **Health mutes live in one browser** (`localStorage`); another browser or a cleared cache shows
  every check again.
- **Notification emails need an address in their settings:** admins sign in with a mobile number,
  so the panel has no email of theirs to use. Since 2026-12-11 the settings have no screen: set
  them through `PUT /notifications/config`.
