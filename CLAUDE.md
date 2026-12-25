# CLAUDE.md — TejoTime

Multi-tenant **queue + booking + CRM platform** for small service businesses in India
(salons/barbershops, hospitals, restaurants). Each tenant ("business") gets a public booking
microsite, a live multi-seat queue, appointments, a customer CRM, and a free/premium plan.

Money is stored as **integer paise**. Default timezone `Asia/Kolkata`, currency `INR`.
All timestamps are stored in UTC (`timestamptz`).

## Documentation rule

The root-level `docs/` folder is the **single source of truth for all project documentation**.

- In **every session**, before working on any feature, bug fix, or code change, **check the
  relevant documentation inside `docs/`.**
- **After making changes, update the relevant docs** when necessary.
- All project documentation must be **created and maintained inside the root-level `docs/`
  folder**. Never create project documentation elsewhere unless explicitly instructed.

Existing files that live outside `docs/` by explicit instruction, and are therefore **not**
exceptions you may extend: this `CLAUDE.md`, `.claude/docs/*` (agent deep-dives, see below),
`DEPLOY.md`, `README.md`, and each app's `README`. Anything new goes in `docs/`.

> **Reconcile before you trust:** `docs/00`–`docs/18` were written *before* implementation and
> still describe a stack that was never adopted (Prisma, Redis, BullMQ, Supabase). Read them for
> intent, vocabulary, the data model, the error catalog and the role matrix — but when a doc and
> the code disagree about the stack, **the code is truth, and correcting the doc is part of the
> change.** `docs/qa-report-*.md` and `DEPLOY.md` are current.

## Deep-dive docs

This file is the summary. Fuller reference lives in `.claude/docs/` — read the relevant one before
non-trivial work in that area:

| Doc | Covers |
|---|---|
| [architecture.md](.claude/docs/architecture.md) | topology, request lifecycle, module layout, realtime, routing traps |
| [database.md](.claude/docs/database.md) | every table and column, enums, indexes, the `queue_*` plpgsql functions, migration history |
| [api.md](.claude/docs/api.md) | all 107 endpoints with their guards, error envelope, auth, upload flow |
| [business-logic.md](.claude/docs/business-logic.md) | queue engine algorithms, ETA alerts, checkout cascade, permissions, plan gating |
| [deployment.md](.claude/docs/deployment.md) | Railway runbook, migration procedure, env vars, CI gaps |
| [current-work.md](.claude/docs/current-work.md) | **living** — what shipped recently, known gaps, next steps |

---

## 1. Repository layout

Monorepo with **five independent apps**. There are **no npm workspaces and no hoisting** — each
app has its own `package.json`, `package-lock.json`, and `node_modules`.

> **Run `npm install` / `npm ci` inside the app folder, never at the repo root.**
> Each app is Docker-built with `COPY . .` from its *own* folder (Railway Root Directory = the
> app folder), so **anything an app imports must live under that app's folder**. This is why
> shared code is duplicated and kept in sync by scripts (see §11).

| Folder | Name | Stack | Dev port |
|---|---|---|---|
| `backend/` | `tejotime-api` | Express 4 + TypeScript + Postgres (no ORM) + Socket.IO + node-cron | 8080 |
| `frontend/` | `tejotime-web` | Next.js 16 / React 19 — marketing site + public customer microsite | 3000 |
| `admin-panel/` | `tejotime-admin` | Next.js 16 — **platform** admin (provisioning, analytics, billing, WhatsApp Messaging, WACRM, MailCRM) | 3001 |
| `owner-web/` | `tejotime-owner-web` | Next.js 16 — **business owner/staff** portal | 3002 |
| `app/` | `tejotime-mobile` | Expo 56 / React Native 0.85 / expo-router — owner mobile app | Expo |
| `docs/` | — | Written specification (see caveat below) | — |
| `scripts/` | — | Repo-root dev tooling: code-duplication sync + guards | — |

Root `package.json` holds only convenience scripts (`dev:backend`, `dev:owner`, `build:admin`,
`sync:theme`, `check:axes`, `android:reverse`, …). It installs nothing.

> ⚠️ **`docs/00`–`docs/18` are an aspirational spec written before implementation.** They
> propose Prisma, Redis, BullMQ, and a Supabase alternative — **none of which were adopted**.
> The real stack is plain `pg`, in-process `node-cron`, and in-memory rate limiting. Treat the
> docs as intent/vocabulary (data model, error catalog, role matrix are still accurate); treat
> the code as truth for the stack. `docs/qa-report-*.md` and `DEPLOY.md` are current.

---

## 2. Tech stack

**Backend** — Node ≥22, Express 4, TypeScript, `pg` (raw SQL, no ORM), Socket.IO 4, `zod`
(validation + env), `pino`/`pino-http` (logging), `jsonwebtoken`, `bcryptjs`, `helmet`, `cors`,
`express-rate-limit`, `node-cron`, `@aws-sdk/client-s3` + `s3-request-presigner`, `dayjs`.
Dev: `tsx` (watch/run), `vitest`, `eslint`, `supertest` (router-level HTTP tests — see §12).

**Web apps** — Next.js 16.2.9, React 19.2.4, TypeScript 5, App Router, Server Components.
`frontend` also uses Tailwind v4 (`@tailwindcss/postcss`), `socket.io-client`, `qrcode.react`.
`admin-panel` uses `recharts`. All three use `libphonenumber-js`. `owner-web` and `admin-panel`
use **plain CSS custom properties + `globals.css`**, not Tailwind. The one exception is admin-panel's
WACRM screens (`app/(wacrm)`). They keep the CRM's Tailwind v4 and UI kit (`@base-ui/react`,
`next-intl`, `@dnd-kit`, `sonner`, `lucide-react`, …), inside their own root layout
([docs/wacrm.md](docs/wacrm.md) §11). Since 2026-12-04 they wear the admin panel's colours (no logo).
Their light mode is a hand-copy of `(admin)/globals.css`, checked by `check:wacrm`, and dark mode is
kept in the same slate and blue (§11.1 there).

**Mobile** — Expo 56, expo-router (typed routes, React Compiler on), expo-secure-store (token
storage), react-native-reanimated 4, socket.io-client, expo-screen-orientation (tablets rotate,
phones stay portrait — see §7).

---

## 3. Architecture

```
                         ┌───────────────────────────────┐
 customer (anon) ───────►│ frontend  (Next 16, SSR)      │──► NEXT_PUBLIC_API_BASE_URL
                         │  /{phone} microsite           │    (browser → API directly)
                         └───────────────────────────────┘         │
                                                                   │  + socket.io /customer
 owner / staff ─────────►┌───────────────────────────────┐         ▼
                         │ owner-web (Next 16, BFF)      │   ┌──────────────────────┐
                         │  httpOnly cookies + /api/*    │──►│  backend (Express)   │
                         └───────────────────────────────┘   │  /api/v1 + Socket.IO │
 platform admin ────────►┌───────────────────────────────┐   │  + node-cron         │
                         │ admin-panel (Next 16, BFF)    │──►└──────────────────────┘
                         └───────────────────────────────┘        │        │
 owner (mobile) ────────►  app (Expo) — calls API directly        ▼        ▼
                                                            Postgres    S3 bucket
                                                            (plpgsql)   (private)
```

Two distinct client patterns — **do not mix them**:

- **`frontend` and `app`** call the API **directly** from the client with `NEXT_PUBLIC_*` /
  `EXPO_PUBLIC_*` base URLs. `frontend`'s customer surface is anonymous; `app` holds owner JWTs
  in `expo-secure-store`.
- **`owner-web` and `admin-panel` are BFFs.** The browser **never** touches the backend. Tokens
  live in **httpOnly cookies**; Server Components read via `lib/server-api.ts`, and mutations go
  through same-origin `/api/*` route handlers that attach `Authorization: Bearer` server-side.
  `BACKEND_API_BASE_URL` is deliberately **not** `NEXT_PUBLIC_*`.

### Backend module layout (`backend/src/`)

```
app.ts             express app: helmet → cors → json → requestId → pino-http → global limiter
server.ts          http server + initRealtime() + startScheduler() + SIGTERM/SIGINT shutdown
config/            env.ts (zod-validated, fail-fast), logger.ts (pino + redaction), constants.ts
db/                pool.ts (many/one/exec/transaction), rpc.ts (callRpc), ssl.ts
domain/            enums.ts, errors.ts (AppError + Errors factory), permissions.ts, money.ts,
                   customer-data.ts (encrypts customer names and phones, §5)
middleware/        authenticate, authorize, require-permission, validate, rate-limit,
                   request-id, error-handler
modules/<name>/    <name>.routes.ts + <name>.service.ts (+ .schemas.ts) — thin routes, fat services
realtime/          io.ts (namespaces + handshake auth), emitters.ts
jobs/scheduler.ts  in-process node-cron
lib/               queue-engine.ts (pure ETA/seat math), eta-notify.ts, time, phone, format, ttl-cache
integrations/      storage (S3), sms, email  — provider "seams"
observability/     health.ts (/healthz liveness, /readyz db-readiness), customer-data-key.ts (start-up check)
```

---

## 4. API architecture

- Versioned prefix **`/api/v1`** (`config/constants.ts` `API_PREFIX`). Unversioned and outside
  auth: `GET /healthz`, `GET /readyz`, and **`GET /media/*`** (image reads — these URLs are
  persisted in the DB, so the path must stay stable forever).
- Routers: `auth business services staff users queue appointments customers dashboard
  commission notifications subscription uploads public webhooks admin`.
- Every route composes the same chain: `authenticate → limiter → requirePermission → validate →
  asyncHandler`. Route handlers stay thin; logic lives in the service.
- Uniform error envelope:
  `{ error: { code, message, requestId, details? } }` — see `domain/errors.ts` and
  `middleware/error-handler.ts`.
- Public surface (`/public/*`, no auth): microsite by slug **and by phone**, the store's Google
  review link by phone (behind the review SMS's own-domain short link `www.tejotime.com/<phone>/r`,
  a frontend route that 302s to it — see [docs/sms-opt-in-a2p.md](docs/sms-opt-in-a2p.md)), vCard `.vcf`,
  availability, staff availability, bookable slots, join queue, book slot, track by phone,
  ticket read/leave (leave needs the `X-Ticket-Key` the join returned; `/track` never returns it),
  **appointment self-service** — "My appointments": read / move (today…today+20) / cancel with
  the `appointmentKey`, which the booking response returns **and the phone lookup now returns**
  (number first, like Check Waitlist Status; the browser saves no bookings or keys).
  The client decided on 2026-10-05 that the phone number alone manages bookings from any device;
  the lookup takes only a `+<cc>` number and stays on `publicWrite`
  ([docs/customer-my-appointments.md](docs/customer-my-appointments.md)). **Recurring series**: a
  `repeat` rule on the booking, a dates preview, and skip / move one visit / change all future
  visits / cancel with the series' manage token in `X-Series-Token`, which the lookup also returns
  ([docs/recurring-appointments.md](docs/recurring-appointments.md)). inquiry submission, cookie-consent logging (`POST /consent` — see
  [docs/cookie-consent-v1.md](docs/cookie-consent-v1.md)), and the read-only **help chat** — per-store
  (`POST /businesses/:key/chat`) and for the marketing site (`POST /chat`, `GET /chat/status`).
  See [docs/customer-chatbot-v1.md](docs/customer-chatbot-v1.md). The store chat can also **act** —
  check in, book, status, leave, cancel — through a page-side state machine that calls the pop-up's
  own code, never through the answer bot: [docs/customer-chatbot-booking.md](docs/customer-chatbot-booking.md).
- Owner call list ("Due to come back", [docs/customer-due-list.md](docs/customer-due-list.md)):
  `GET /customers/due`, `PUT|DELETE /customers/:id/followup`, and the owner booking it uses —
  `GET /appointments/slots?date&serviceIds&staffId` + `POST /appointments`. Each is registered
  **before** its router's `/:id`, whose uuid check would otherwise answer 400.
- Admin surface (`/admin/*`) is gated by a separate admin JWT and re-checks the `admins` row on
  **every** request, so a demotion/deactivation bites immediately. It returns **no customer's name or
  phone** (client 2026-12-08, [docs/admin-customer-data.md](docs/admin-customer-data.md)): counts only.
- **WhatsApp Messaging** (`/admin/whatsapp/*`, [docs/whatsapp-marketing.md](docs/whatsapp-marketing.md),
  2026-12-01): the platform owner sends approved Meta templates to STORES.
  - Owner-only: `requireOwner` on the whole router, 403 for an employee. The admin panel's
    `/whatsapp` pages also get a real 403 from `proxy.ts`.
  - Templates live in code, in `backend/src/config/whatsapp-templates.ts`. Until a marketing
    template is approved, it holds the approved customer booking confirmation, `booking_cofirm`,
    **for testing only**.
  - Sends are batches drained by an in-process background sender (`marketing-worker.ts`, ~1/s,
    started by `server.ts`).
  - It reuses the WhatsApp client and webhook. Customer messages are untouched.
- **WACRM** (`/admin/wacrm/*`, [docs/wacrm.md](docs/wacrm.md), 2026-12-02) is the open-source
  WhatsApp CRM (ArnasDon/wacrm, MIT), moved off Supabase into this backend and the admin panel's
  `/wacrm`.
  - **Phase 1 only:** inbox, contacts, pipelines, broadcasts, Meta templates, dashboard. Automations,
    Flows and AI Agents come later.
  - **Owner-only**, like WhatsApp Messaging: `requireOwner` on the whole router, and a 403 from
    `proxy.ts` for the pages.
  - **Its contacts are the stores**, read-only: the super owner's name, the store's name, its WhatsApp
    number. Demo stores never appear. Notes about a store are WACRM's own.
  - **No tags or custom fields on any screen** (client, 2026-12-03). The API and tables keep them so
    drafts saved earlier still send ([docs/wacrm.md](docs/wacrm.md) §4a).
  - **A contact's name never ends in " Owner"** (2026-12-03). Create store names the owner login
    "<store> Owner", so `storeContactName` (`contacts.service.ts`) drops that word, and the dashboard's
    SQL `CONTACT_NAME` applies the same rule. Change the two together.
  - **Personalize lists every variable** (client 2026-12-24, [docs/wacrm.md](docs/wacrm.md) §8): the text
    header's, the body's and each URL button's, in both wizards, under the keys `header`, the body's own
    and `button_<i>`; the send fills header text, body values and `buttonParams` per store. A URL button's
    `{{1}}` takes the new Store Detail **Store number** (`phone_full`, the digits alone: Meta appends it to
    the link). Until then the step read the body only, and a template with `{{1}}` in its button could not
    be sent from a campaign or broadcast.
  - **Broadcasts** are `whatsapp_batch` rows with `source='wacrm'`, sent by WhatsApp Messaging's
    background sender with the same exclusions. WhatsApp Messaging's Failed list and retry cover
    `source='messaging'` only.
  - **Campaigns** (0058, client 2026-12-11, [docs/wacrm.md](docs/wacrm.md) §8a) are a separate sidebar
    item under Broadcasts, which they leave unchanged. A campaign sends one approved template to many
    STORES in batches of N, one batch at a time.
    - **Each batch has its own date and time** (0059, client 2026-12-11), or none ("Manual": Send now; "By hand" until 2026-12-14).
      By default it is 10:00 in the campaign's zone: Batch 1 today if 10:00 is still to come, else
      tomorrow, then a day apart (`defaultSchedule`). The times are set in the wizard, which also lists
      each batch's stores, and edited on the campaign page (`PATCH /campaigns/:id/schedule`; only that
      batch, or "Reschedule the rest"). 0058's daily auto-send switch is gone.
    - **Batches don't wait for each other** (client 2026-12-14): Send now works on any batch with a store
      ready, and a batch goes at its time even if an earlier one still has stores waiting or is Manual.
      `NOT_NEXT_BATCH` is gone. The daily limit still holds across them: 201 sent today, so Batch 3 gets
      "only 49 of 200 fit today".
    - **Sending:** each send is a `whatsapp_batch` with `source='wacrm_campaign'` + `campaign_id`, on the
      same sender and webhook. A recipient reads its status from its current `whatsapp_message`
      (`message_id`).
    - **The daily limit:** `WHATSAPP_DAILY_CAP` (default 250) counts unique numbers reached by a template
      in the last 24 h. Over it, a manual send gets 409 `DAILY_LIMIT` and the page offers "Send only N
      now"; a batch whose time has come sends what fits and tops up each minute (`campaignSweep`).
    - **A failed message doesn't count** (client 2026-12-25; `recentPhones`, [docs/wacrm.md](docs/wacrm.md)
      §8a item 3). Meta's limit is the unique numbers a business can *deliver* to, and 131026/131049 are
      "not delivered". Still counted: sent and not yet delivered, delivered then failed, and a
      `network`/`interrupted` failure (it may have reached Meta). It is our reading: Meta names no failures.
    - **Retries are manual**, by the pure `retryVerdict` (`lib/wacrm-campaign.ts`): 131026 once after
      24 h then Undeliverable, 131049 after 24 h, 131048 never in "retry all", never a delivered store,
      at most 3 sends.
    - **WhatsApp Messaging:** History lists campaign sends and opens the campaign. Its own Cancel answers
      409 `CAMPAIGN_SEND` for them, and its Failed list leaves them out.
  - **A broadcast's cost** is Meta's charge in **rupees plus 18% GST** (2026-12-03, rupees since
    2026-12-08): an estimate on the Send step, and on **delivered** messages only in the history. The
    rates, by country and template category, live only in `backend/src/config/whatsapp-pricing.ts`.
    They are Meta's own INR list rates of 2026-10-01; North America's rise on 2027-01-01
    ([docs/wacrm.md](docs/wacrm.md) §8).
  - **AI auto-reply** (0061, client 2026-12-15, [docs/wacrm.md](docs/wacrm.md) §6a). It replaced the
    fixed "Hello, welcome to Tejotime!…" text (0049, 0051), which answered the stores' own WhatsApp
    Business bots.
    - **An AI reads each store message** (Groq, with the store autofill's `AUTOFILL_API_KEY` and
      `AUTOFILL_MODEL`; `AUTOFILL_ENABLED` doesn't gate it). It answers only questions about TejoTime
      and interest ("what is this", "how does it work", "price?", "interested", "call me"), briefly, in
      the store's language and script, and offers a 5-minute demo call. It writes for the store's own
      kind of business (its category; "your business" when unknown), never assuming a salon (2026-12-15).
    - **It stays quiet** for a store's automatic messages (welcome, away message, address, links, card,
      location), greetings, "ok", "not interested", anything unclear, and messages with no words.
    - **Never a price, never a link** (not even the store's page), no email or phone number:
      `parseAutoReplyDecision` (`lib/wacrm-auto-reply-ai.ts`, pure) refuses such a reply and nothing is
      sent. The facts it may use are `TEJOTIME_PITCH`, taken from the owner's own hand-written answer.
    - **Nothing is sent without the AI**: no key, a failed or nonsense answer, a refused reply. The fixed
      text is never a fallback (the Yes-tap thank-you below is not one: it answers our own button). Switching on without the key is a 400; Settings shows a warning
      (`auto_reply_ai_ready`).
    - **A person's reply pauses it for 24 hours** in that chat. The **gap** (`reply_target_minutes`,
      default 5) now runs from the AI's own last answer only, so two bots never chat. The **wait**
      (`auto_reply_delay_minutes`, default 0) is unchanged.
    - **Settle:** a store's burst is judged once, 10 s after its newest message (`autoReplySoon`), with
      the last 12 messages as context. The scheduler's 15-second sweep ends waits and retries.
    - **Two claims:** `auto_reply_checked_at` (0061) is the claim to judge, so a message is judged once,
      whatever the AI decided. `last_auto_reply_at` is still the claim to send, re-checking the gap,
      "not closed" and the 24-hour pause just before the send.
    - **A busy model** (429, 5xx, timeout) hands the claim back; that chat rests 60 s and the pass stops.
      Groq's free tier is about 6 judgements a minute and **100 requests a day**, shared with the autofill and
      MailCRM; past the daily one nothing is judged until the next day.
    - **It is a `bot` message with `ai_generated`** (the inbox's AI badge, the dashboard's AI replies)
      and never sets `last_reply_at`: the chat stays unread and in the reply queue.
    - **A Yes / No template's buttons** (client 2026-12-16, [docs/wacrm.md](docs/wacrm.md) §6a). A template with
      **exactly two quick replies** is sent with payloads `INTERESTED` / `NOT_INTERESTED` (`yesNoPayload`); the
      webhook reads the payload first, then the label (`replyIntent`, which also knows "हाँ, रुचि है" and
      "नहीं, धन्यवाद"). **Yes:** Interested flag, one `store_interested` notification per owner admin (on the
      flip only), and the fixed thank-you `YES_TAP_THANKS`: no model, `bot` message without the AI badge, the one
      fixed text the auto-reply sends, only for a tap of our own button and never as a fallback. **No:** the store
      is opted out like a Stop, nothing sent back.
    - **Try a message** (`POST /auto-reply/try`, `wacrmAiTry` 20/h) shows what the AI would do; it sends
      nothing. `auto_reply_text` is still accepted and stored, never read.
    - **What it decided is shown** (0062, TSB-23): each judged store message carries `ai_kind` and
      `ai_outcome` (`replied`, `quiet`, `held`, `failed`), and the inbox prints it under the message
      ("AI stayed quiet · Automatic message"). Nothing is written when the model was busy or for a message
      with no words.
    - **Interested stores are marked** (0062): a message the AI reads as `interested` sets
      `business.whatsapp_interested` (the Interested button's flag), and only the flip notifies each
      active owner admin once (`store_interested`). Neither ever stops a send.
  - **Each pipeline has its own currency** (0050, client 2026-12-03, [docs/wacrm.md](docs/wacrm.md) §9a).
    - It is chosen in New Pipeline and changeable in Manage Pipelines. A deal is always in its
      pipeline's currency: the deal form has no currency field, and the API ignores a sent one.
    - A `(pipeline_id, currency)` foreign key with `ON UPDATE CASCADE` holds the two equal.
    - A currency change relabels the deals and keeps the amount as written (no exchange rates).
      `value_minor` is re-scaled only where the decimals differ (`minorShift`).
    - Settings' default currency is only what a new pipeline starts on. The dashboard's "Deals won"
      is one figure per currency (`kpis.dealsWonValues`).
  - **Responses** keep the CRM's snake_case row shapes (§16's one exception). Live updates are polled
    (`GET /events`), not Socket.IO.
- Webhooks: `/webhooks/payments`, `/webhooks/sms` (both inert), and `/webhooks/whatsapp`.
  - `/webhooks/whatsapp` is live: Meta's signed delivery reports and STOP replies, see
    [docs/whatsapp-india.md](docs/whatsapp-india.md).
  - It feeds three consumers, each in its own `try`: the customer messages, WhatsApp Messaging, and
    WACRM. WACRM takes store owners' messages to the marketing sender, and template review events
    ([docs/wacrm.md](docs/wacrm.md) §6).
- **MailCRM** (`/admin/mailcrm/*`, [docs/mailcrm.md](docs/mailcrm.md), all 7 phases built
  2026-12-10 to 2026-12-11) re-implements the functionality of Quickly (MIT, an Instantly-style
  cold-email tool) for the platform owner: the admin panel's `/mailcrm`, owner-only, right under
  WACRM. Its migrations (0053, 0055–0057) have been on the preprod database since 2026-12-11;
  production has none.
  - **Zoho Mail only** (owner decision 2026-12-10): SMTP to send, IMAP for replies. Gmail,
    Outlook, OAuth and panel-added mailboxes were removed; don't bring them back without asking.
  - **Built:** Zoho mailboxes and warm-up, campaigns, sequences and leads (CSV import), the sending
    engine (queue, audit, tracking, unsubscribe), the Inbox, analytics, health, notifications, AI reply
    classification, verification, webhooks, API keys, MCP, backups and the n8n node, on the durable
    job runner (`mailcrm_job`). The parity checklist against Quickly is docs/mailcrm.md §13.
  - **Mailboxes come only from env:** `MAILCRM_MAILBOXES` holds each address and its Zoho app
    password, and `MAILCRM_SMTP_*` / `MAILCRM_IMAP_*` hold the shared servers. Passwords are read
    from env on every use and never stored; the panel can't add a mailbox or edit its connection.
  - **Always on: no `MAILCRM_ENABLED` switch** (owner decision). Every API process runs its jobs,
    so set `MAILCRM_TEST_TO` (diverts every send) for any local run against a shared database.
  - **The AI reply classifier's provider comes from env** (owner, 2026-12-11): Groq, with the
    store autofill's `AUTOFILL_API_KEY` and `AUTOFILL_MODEL`; `AUTOFILL_ENABLED` doesn't gate it. Its
    on switch (which runs the connection test first) and Test connection are API-only (see below).
  - **Email verification is Mailtester Ninja, with its key from env** (owner, 2026-12-11):
    `MAILCRM_MAILTESTER_API_KEY`, read the way the AI classifier reads Groq's. Its on switch and Test
    connection are API-only (see below). Quickly's custom verification API was removed
    (docs/mailcrm.md §5D.2).
  - **Five sections are left off Settings** (owner, 2026-12-11; screens only): Webhooks, MCP, the
    Dev tab (test mode, time offset), Backups (with its encryption card) and Known IPs.
    - Their routes, API-key scopes, n8n operations and jobs stay. Known IPs are still learned and
      skipped.
    - Test mode is turned off from its banner. Backups and restore have no screen at all.
    - Don't bring the screens back without asking (docs/mailcrm.md §1, §8).
  - **AI, email verification and notification emails are off the panel too** (owner, later on
    2026-12-11; screens only). Gone: Settings' whole Features tab, Notifications → Preferences,
    Health's AI and verification checks, and verification on the leads screens.
    - Their routes, API-key scopes, n8n operations, jobs and data stay. Preprod has all three off.
    - The panel never asks for an address check: adding leads sends no `verifyEmails`, and recovery
      sends `verifyEmail: false`, because the API checks by default there.
    - Don't bring them back without asking (docs/mailcrm.md §1).
  - **A sent email makes no notification** (owner, 2026-12-11): `SILENT_EVENTS` in
    `notifications.service.ts`. Webhooks still get `email.sent`.
  - **Notifications are split by type** (owner, 2026-12-15, docs/mailcrm.md §5C.2): a campaign of
    1,000 emails buried the replies under hundreds of opens.
    - The page has one pill per type with its count (`byEvent` on `GET /notifications`, which takes
      `event`), in place of Email / Leads / System. The API keeps `category` for API keys and n8n.
    - A picked type has "Mark these as read" (`read-all` with `event`) and "Delete these"
      (`POST /notifications/bulk-delete`).
    - `bulk-delete` requires `event`, so no request can empty the list.
    - The list, the counts and both actions share one filter (`matchSql`), so "these" is what the list
      shows.
  - **The Inbox has "Needs reply · N"** (0063, TSB-24, 2026-12-15, docs/mailcrm.md §5B.3): opening a lead's
    reply clears its unread dot, so unanswered replies got lost.
    - `mailcrm_thread.needs_reply` goes on with every lead reply (never a bounce or other mail).
    - It goes off with a reply from the Inbox, or "No reply needed" (`POST /unibox/threads/:id/needs-reply`,
      which also undoes). A campaign follow-up or reading the thread leaves it on.
    - `GET /unibox` takes `needsReply` and always returns `needsReplyCount`.
  - **Tracking links use the API's own address only** (owner, 2026-12-11): the Beacon relay and DNS
    setup (a tracking hostname per mailbox) were removed; don't bring them back without asking.
    Their columns stay in the database, unread (docs/mailcrm.md §5E.3).
  - **Mail scanners' opens and clicks are not counted** (owner, 2026-12-11; `mail-scanners.ts`,
    docs/mailcrm.md §5A.3). Two services fired with nobody behind them:
    - Google's delivery-time scanner, known by its made-up Edge 12 user agent, loads the pixel.
    - Zoho's own servers follow the links in every reply that lands in the mailbox. A click from
      Zoho's networks is never counted; an open from them still is.

    Both still get the pixel or the redirect, but nothing is recorded or notified.
  - **A campaign sends only after Start** (owner, 2026-12-11): the panel creates it "Not started"
    (paused); leads added before Start wait with no queue slot.
  - **Every campaign sends in batches** (0060, owner 2026-12-14, docs/mailcrm.md §5A.7), like WACRM
    Campaigns, with no switch:
    - Leads are cut, in the order added, into batches of the campaign's `batch_size` (default 500,
      1–10,000). New leads fill the last batch not yet sent, then make new ones.
    - Each batch has a date and time: by default the window start, one batch per **sending day**.
      Or it has none, **Manual**, and waits for **Send now**. The Batches tab edits a time, with "Save
      and reschedule the rest".
    - At its time (the 60 s `release_due_batches` sweep) or on Send now, a batch is **released**; only
      then does the planner give its leads slots, at the mailbox's pace. `RELEASED_SQL` in
      `schedulableIn` is the one gate.
    - Nothing is released while the campaign is not started or paused. Start/Resume release every
      batch whose time passed. Send now then is 409 `CAMPAIGN_NOT_RUNNING`.
    - **Behaviour change:** a lead added to a running campaign waits for its batch; it is no longer
      queued at once (`queuedForScheduling` is always 0). Campaigns with leads before 0060 got one
      Batch 1, already released.
    - WACRM's "By hand" was renamed **Manual** the same day (wording only).
  - **Batches are planned automatically** (0064, owner 2026-12-21, docs/mailcrm.md §5A.8), with
    **Plan batches automatically** on by default:
    - **Why:** 16,509 leads × 5 steps two days apart in batches of 500 made 2,500 emails a day against
      990, so Batches 4–5 stalled.
    - **Size** = (the mailboxes' daily limit − 10%) ÷ emails per lead (990 → 891 → 178), one batch a
      sending day. A batch goes on the first day all its emails fit (`planAutoBatches`, pure).
    - **Take-back:** leads of a batch that went by its time on an earlier day and never got a first
      email go back into the plan.
    - **The job** `replan_auto_batches` runs after every queue rebuild, leads added, batches released,
      Auto on, and hourly.
    - While on, a time edit is 409 `BATCH_AUTO`; Send now still works. Off: §5A.7 as before, keeping
      the last automatic size.
  - **The sender's daily limit counts the campaign's local day** (2026-12-21), the day the planner
    fills, not the UTC day (`sendDayBounds`, `send-worker.ts` check 5).
  - **The Unibox is called Inbox** (owner, 2026-12-11): the tab, `/mailcrm/inbox` (the old
    `/mailcrm/unibox` redirects in `next.config.ts`), every string, the API-key area label and the n8n
    names. Code, API paths, the `unibox` scope, n8n values and live events keep `unibox` (docs/mailcrm.md §1).

### Realtime (Socket.IO)

Two namespaces, initialized in `realtime/io.ts`:

| Namespace | Auth | Rooms |
|---|---|---|
| `/owner` | access JWT (app) or 60s `socket` ticket (owner-web, via `/api/realtime/ticket` → `POST /auth/socket-ticket`) in `handshake.auth.token` | `business:{id}` (owner/co_owner/manager only) or `business:{id}:seat:{staffId}` (staff) |
| `/customer` | anonymous; ticket access via HMAC `ticketKey` | `public:{businessId}`, `ticket:{ticketId}` |

Events: `queue:snapshot`, `queue:entry.started|completed`, `availability:updated`,
`staff:availability`, `ticket:updated`, `ticket:ready`, `ticket:eta_15`, `subscription:updated`,
`customer:followup` (a call logged or undone on the "Due to come back" list).
**All emits happen after the DB commit.** A staff socket deliberately does **not** join the
business room (it would leak the whole shop's queue); seat-scoped emits are not implemented yet,
so staff clients fall back to polling. WACRM in the admin panel does not use Socket.IO at all: it
polls `GET /admin/wacrm/events` through its BFF ([docs/wacrm.md](docs/wacrm.md) §10).

---

## 5. Database

**PostgreSQL, raw SQL, no ORM.** `db/pool.ts` is the only runtime data-access entry point.
Migrations are plain `.sql` files in `backend/db/migrations/`, applied in filename order by
`db/migrate.ts` (`npm run migrate`), **each wrapped in its own transaction**, and written to be
**idempotent / re-runnable**. Seeds: `db/seed.ts` (Sharp Cuts demo tenant) and `db/seed-demo.ts`.

Core tables (`0001_init.sql`): `business` (tenant root), `business_hour`, `amenity`,
`gallery_image`, `app_user` (owner/staff logins), `staff` (seats/providers), `service`,
`customer`, `appointment`, `queue_entry`, `queue_entry_extra`, `visit` (completed-service
ledger), `subscription`, `payment`, `notification`, `otp_verification`, `auth_session`,
`audit_log`, `token_counter`, `idempotency_key`. Later: `master_data` (0005 lookup),
`admins` (0007), `inquiry` (0014), `user_permission` (0019), `store_draft` (0031 — admin panel's
parked Create store forms, private per admin, see [docs/admin-store-drafts.md](docs/admin-store-drafts.md)),
`staff_commission_rate` (0034, instant starts in 0035) and the **`visit_commission` view**, the schema's
first view: every visit at the latest rate whose start instant is at or before checkout, computed when read
(see [docs/staff-commission.md](docs/staff-commission.md)), and `appointment_series` +
`appointment_series_service` + `appointment_series_issue` (0036 — recurring appointments; every
visit stays an ordinary `appointment` row carrying `series_id`, see §7; 0037 adds
`appointment.rescheduled_at` and `appointment_series.anchor_index` for moving and changing visits).
0038 adds `business.gallery_heading`: the owner-chosen heading for the page's photo gallery
([docs/store-setup-review-2026-10-05.md](docs/store-setup-review-2026-10-05.md); that review also made
the neighborhood optional, kept the headline required, and retired `stat_value`/`stat_label`; its
rows 36/39 on 2026-10-08 made the About heading and text optional, with per-store-type starter text,
and renamed "Established year" to "Year opened (optional)", shown on the page only when entered).
0039/0040 are the checkout add-ons ([docs/checkout-add-ons.md](docs/checkout-add-ons.md)):
- 0039: one row per add-on label per visit, plus `queue_remove_extra`.
- 0040: `queue_entry_extra.price_type`, so a no-price service picked second still has to be priced.
0042/0043 are "Paid by" and card payments on the PayPal reader ([docs/card-payments-paypal.md](docs/card-payments-paypal.md)):
- 0042: `visit.payment_method`; `queue_checkout` gains `p_payment_method` (3-arg version dropped).
- 0043: `business.card_payments_enabled` / `paypal_org_ref`, `visit.refunded_at`, the `card_payment`
  table and `card_payment_start|complete|refund`. It also adds the pending-card guard on
  `queue_checkout` / `queue_no_show`, and refund-aware `visit_commission` and 0010 admin functions.

0046 is checkout tips ([docs/checkout-tips.md](docs/checkout-tips.md)): `business.tip_enabled` (unused: the client dropped the switch),
`visit.tip_paise`, `card_payment.tip_paise`; `queue_checkout` and `card_payment_start` gain a trailing
tip parameter (old signatures dropped); `card_payment_complete` splits the charge into bill and tip;
`visit_commission` is recreated with `tip_paise` appended.

0045 is "Due to come back" ([docs/customer-due-list.md](docs/customer-due-list.md)):
- `customer_followup`: one current-state row per customer recording what a call achieved
  (no_answer / call_later with `snooze_until`, or not_interested), tied to `about_last_visit`.
- `idx_visit_business_customer_completed`. Who is due is computed when read, from `visit` alone.

0047 is WhatsApp Messaging ([docs/whatsapp-marketing.md](docs/whatsapp-marketing.md)):
- `business` gains `whatsapp_phone` (a marketing-only number; `phone_full` stays locked),
  `whatsapp_opted_out`, `whatsapp_invalid`, `whatsapp_interested` and `last_whatsapp_at`.
- `whatsapp_batch` has `request_id` (unique, the idempotency key) and `test_to` (only a server with
  the same `WHATSAPP_TEST_TO` sends it).
- `whatsapp_message` is one row per store per batch, matched by the webhook on its unique `wamid`.

0048 is WACRM ([docs/wacrm.md](docs/wacrm.md)):
- **17 new `wacrm_*` tables.** They are prefixed because `notification` and `whatsapp_message`
  already mean something else here. They hold:
  - settings, presence, tags, custom fields and values, and notes;
  - conversations (one per store), messages (unique `wamid`), reactions, a buffer for early delivery
    statuses, and notifications for admins;
  - templates, quick replies, pipelines, stages, and deals (`value_minor`, integer minor units).
- **`whatsapp_batch`** gains `source` (`messaging` | `wacrm`), `name`, `template_id`,
  `template_language`, `template_variables`, `header_media_key`, `scheduled_at`, and the `draft` /
  `scheduled` statuses. **A draft has no `whatsapp_message` rows.**
- **An expression index** on `coalesce(nullif(whatsapp_phone,''), phone_full)`, for inbound lookup.
- **No triggers:** every WACRM write sets `updated_at = now()`, because live updates poll on it.

0049 is the WACRM auto-reply: `wacrm_settings.auto_reply_enabled` / `auto_reply_text` (on only with
words, ≤ 1024 characters) and `wacrm_conversation.last_auto_reply_at`, its claim. Since 2026-12-04 the
claim holds when the reply was due (the answered store message + the wait), not the send time.

0061 is the WACRM AI auto-reply (client 2026-12-15): `wacrm_conversation.auto_reply_checked_at`, the AI's
claim to judge (Meta's time of the newest store message it judged; handed back only when the model was
busy). It drops `ck_wacrm_settings_auto_reply_on` and retires `auto_reply_text` (kept, never read, so the
image before it still runs during a deploy). `auto_reply_enabled` is unchanged: a database where it is on
gets the AI at deploy, or nothing at all without `AUTOFILL_API_KEY`.

0062 is what the WACRM AI made of each store message (TSB-23): `wacrm_message.ai_kind` and `ai_outcome`
(checked, null elsewhere), and `ck_wacrm_notification_type` widened to `store_interested`.

0063 is MailCRM's Inbox "Needs reply" (TSB-24): `mailcrm_thread.needs_reply` with a partial index, and a
one-time backfill of lead threads whose newest message from the lead has nothing sent after it.

0064 is MailCRM's automatic batches (owner 2026-12-21): `mailcrm_campaign.batch_auto`, default true, so
every existing campaign is planned automatically from the deploy on (docs/mailcrm.md §5A.8). The image
before it ignores the column.

0051 gives the WACRM auto-reply its own wait again: `wacrm_settings.auto_reply_delay_minutes` (0–1440,
default 0 = straight after the store's message, client 2026-12-04). `reply_target_minutes` stays the
dashboard's "late" line and is also the auto-reply's gap: no auto-reply for a store message within
that many minutes of our last message. The gap replaced the 24-hour limit with no migration.

0050 gives each WACRM pipeline its own currency: `wacrm_pipeline.currency` (ISO 4217), backfilled
from the currency most of its deals used, and `fk_wacrm_deal_pipeline_currency`, a foreign key from
`wacrm_deal (pipeline_id, currency)` to `wacrm_pipeline (id, currency)` with `ON UPDATE CASCADE`. A
deal in another currency than its pipeline was relabelled, its written amount kept.

0052 drops `customer`'s two trigram indexes: they can't search encrypted text.

0053 is MailCRM ([docs/mailcrm.md](docs/mailcrm.md) §6): every `mailcrm_*` table for all seven
phases at once (mailboxes, leads, campaigns, queue, tracking, Inbox, integrations, jobs). It holds
no mailbox credential (Zoho passwords are env-only); later phases' secrets are sealed with
`seal()`; lead data is not (owner to confirm, §6.2). **Applied only to a throwaway database so far,
not preprod.**

0058 is WACRM Campaigns ([docs/wacrm.md](docs/wacrm.md) §8a):
- `wacrm_campaign`: the frozen template, batch size, time zone, status, and the daily auto-send
  (time + once-a-day claim) that 0059 retired.
- `wacrm_campaign_batch`: its status is worked out when read.
- `wacrm_campaign_recipient`: `unique (campaign_id, business_id)`, so a store is in one batch;
  `state`, `attempts` ≤ 3, `not_before`, and `message_id`.
- `whatsapp_batch`: the source `wacrm_campaign` and `campaign_id`.

It sorts after MailCRM's 0053–0057, so migrating a database that lacks those (production) applies
them too.

0060 is MailCRM's campaign batches ([docs/mailcrm.md](docs/mailcrm.md) §5A.7, owner 2026-12-14):
- `mailcrm_campaign.batch_size` (default 500, 1–10,000) and the table `mailcrm_campaign_batch`
  (`batch_no` unique per campaign, `scheduled_at` null = Manual, `released_at`, `released_by`
  time | manual | existing).
- `mailcrm_campaign_lead.batch_id` and `seq`. `seq` is the order leads were added, from an owned
  sequence (`nextval`, not an identity), so a MailCRM restore resets it like every serial column.
- Backfill: each campaign with leads gets a Batch 1 already released (`existing`), so it sends as
  before.

0059 gives each campaign batch a time: `wacrm_campaign_batch.scheduled_at` (null = Manual) and a
partial index for the sweep. It backfills 0058 auto-send campaigns a day apart at their send time, and
keeps 0058's auto-send columns, unused and commented as retired, so the image before it still runs
during a deploy.

**Customer names and phones are encrypted** (client 2026-12-08,
[docs/customer-data-encryption.md](docs/customer-data-encryption.md)):
- **Where:** `customer.name` / `phone`; `customer_name` / `customer_phone` on `appointment`, `queue_entry`
  and `appointment_series`; `notification.body` / `to_address`. Stored as `enc1:…`, with the key
  `ENCRYPTION_DATA_KEY`.
- **In code** (`domain/customer-data.ts`): `seal` / `sealPhone` what a person typed where it is saved, and
  `unseal` **once** where a row becomes a response, event or message. Copying a row's value to another table
  copies it scrambled.
- **In SQL** these columns allow only equality on a phone: `phone = any(phoneMatches(phone))`. Never search,
  sort or take digits of them in a query.
- **Rows from before** hold plain text and still work. `npm run encrypt:customers -- --apply` converts them.

Notable constraints and conventions:
- UUID PKs (`gen_random_uuid()`); `pgcrypto` + `pg_trgm` extensions.
- Money: `*_paise` integers. Enums mirror `domain/enums.ts` exactly.
- `uq_one_in_service_per_seat` — at most one `in_service` entry per (business, staff).
- `uq_token_per_day` — daily ticket token uniqueness per business.
- `uq_app_user_super_owner` — exactly one super owner per business.
- `uq_app_user_staff` — a chair backs at most one login.
- `business.phone_full` is a **generated column** (`country_code || phone_number`), uniquely
  indexed — it is the microsite's by-phone lookup key.
- Customer search decrypts the store's own list and filters it in code (0052 dropped the trigram indexes).

### Queue operations live in plpgsql

`0002_functions.sql` (amended by 0015/0016/0020) defines the **atomic** queue primitives:
`queue_add`, `queue_start`, `queue_checkout`, `queue_no_show`, `queue_reassign`, `queue_extend`,
`queue_move`, `queue_leave`, `appointment_check_in`, plus `next_token` and `_queue_renumber`.

- Each mutating function takes `pg_advisory_xact_lock(hashtext(business_id))` so concurrent
  queue changes cannot corrupt ordering.
- Positions are maintained **only among a seat's `waiting` entries**, contiguous `0..n-1`.
- Errors are raised as `TEJO:<CODE>` and mapped to HTTP by `error-handler.ts`
  (`NOT_FOUND`→404, `INVALID_STATE`→422, `SEAT_BUSY`→409, `ALREADY_CHECKED_IN`→409).
- Called from TS via `db/rpc.ts` `callRpc(fn, namedArgs)`, which uses **named** argument
  notation and `select * from fn(...)` (never `select fn(...)` — that would stringify
  `returns table` results).

> **Postgres overload trap:** adding a trailing parameter with a `DEFAULT` creates a *second*
> overload and makes existing calls ambiguous. `0016_fix_queue_add_overload.sql` and the
> `drop function` at the end of `0020_queue_checkout_amount.sql` exist for exactly this. If you
> add a parameter to a `queue_*` function, **drop the old signature in the same migration.**

---

## 6. Authentication & authorization

Four token types, all JWT (`modules/auth/token.service.ts`):

| Token | Secret | TTL | `typ` | Notes |
|---|---|---|---|---|
| Owner access | `JWT_ACCESS_SECRET` | 900s | `access` | claims: `sub`, `bid`, `role`, `plan`, `sid` (staff seat), `sup` (super owner) |
| Owner refresh | `JWT_REFRESH_SECRET` | 30d | `refresh` | **rotating**; `jti` hashed (sha256) into `auth_session` |
| Admin | `JWT_ACCESS_SECRET` | 12h | `admin` | same secret; the `typ` discriminator keeps `authenticate` from accepting it |
| Customer | `CUSTOMER_TOKEN_SECRET` | 30m | `customer` | |

Plus `TICKET_URL_HMAC_SECRET` → `ticketKey(ticketId)`, an unguessable HMAC used for anonymous
public ticket access and the `/customer` socket handshake.

Passwords: `bcrypt.hash(password + PASSWORD_PEPPER, 10)`.
**`PASSWORD_PEPPER` must match the value used when the DB was seeded** — changing it breaks
every owner and admin login.

### Tenant isolation

`business_id` **always** comes from the token, never from client input (`middleware/authenticate.ts`).
There is **no row-level security** — isolation is enforced in the service layer, so every query
must scope by `business_id` explicitly.

### Roles and permissions

Business roles (`user_role` enum): `owner` (super owner, one per business, created by the admin
panel at provisioning), `co_owner` (same powers, cannot touch the super owner), `staff`,
`manager` (legacy, no longer assigned).

`domain/permissions.ts` is the single source of truth:
- `MODULES` catalogue lives **in code, not the DB** — adding a screen is a deploy, not a migration.
- `GRANTABLE_MODULES` excludes `team` on purpose (granting login-creation would let a staff
  account grant itself everything else) and `commission` (every staff login sees its own
  earnings — `view`, own chair only — and setting pay is owner-only `manage`; nothing to toggle).
  Both are decided by the **role alone**.
- `ROLE_DEFAULTS` + **sparse overrides** in `user_permission` (a row exists only where an owner
  deliberately changed something) → `effectiveAccess(role, overrides)`. Overrides apply **only to
  grantable modules**; a row for `team`/`commission` is ignored (preprod still holds `commission`
  rows from when it was a Hidden / View only toggle). The permission editor silently drops a
  `commission` key, because app builds from then still send it on every save.
- Owner roles ignore overrides entirely, so a stale row can never lock out the account holder.

Enforcement (`middleware/require-permission.ts`):
- `requirePermission(module, 'view'|'manage')` — the boundary; UI hiding is cosmetic.
- `requireOwnRow('queue_entry'|'appointment')` — row-level: a staff login may only act on its
  own chair's rows.
- `scopeStaffId(principal)` — narrows reads; a staff login with **no chair linked sees nothing**
  rather than everything (fails safe).
- `requireSuperOwner` — the handful of actions co-owners must not reach.
- `/auth/me` returns the **resolved** permission map (same `effectiveAccess` the guards use), so
  the UI cannot drift from the API.

Platform admin roles (`admins.role`, migration 0022): `owner` (whole platform) and `employee`
(only stores where `business.created_by_admin_id` matches). Employee denial on a store is a
**404, not 403**, so the endpoint cannot be walked as an enumeration oracle.

Login nuances worth knowing:
- Owner login is **phone + password**, with an `accountType` ('owner'/'staff') guard rail
  checked only *after* the password verifies (so it can't leak which numbers are owners).
- `findLoginByPhone` tolerates a missing country code on either side, because two historical
  writers stored bare national numbers. A match must be **unique** or it is treated as no match.
- Refresh **rotates**: it re-reads role/seat/super-owner from the DB, so a permission change
  takes effect within one access-token lifetime.
- Admin OTP sign-in (`/admin/auth/verify-otp`) is a **stub that accepts a hardcoded constant**.
  It is hard-refused unless `OTP_ENABLED=true` (default false everywhere, including production).
  **Do not enable it** until real OTP verification is implemented — it is a full auth bypass.

### Web session cookies

`owner-web`: **two** httpOnly cookies, `tt_owner_at` (15m) + `tt_owner_rt` (30d).
`admin-panel`: **one** cookie (admin tokens never refresh).
`src/proxy.ts` (Next 16's renamed middleware, Edge runtime) gates on the **refresh** cookie and
performs token rotation there, because Server Components cannot write cookies. Its matcher
excludes static assets specifically so a page load refreshes **once** (the backend revokes the
old session on rotation, so a double refresh would break the other in-flight request).
`session-cookie.ts` is split out from `session.ts` so the Edge proxy never pulls in `node:crypto`.
admin-panel's proxy is a cookie-presence check, with one exception (2026-12-01, widened to WACRM
2026-12-02):
- **Owner-only pages:** for `/whatsapp*` and `/wacrm*` pages it asks `/admin/me` for the role and
  answers **403** to anyone but the platform owner. The answer is cached 30 s per token, because
  WACRM's sidebar prefetches.
- **`/wacrm`:** it answers with a 307 to `/wacrm/dashboard`. WACRM's layout streams first, so a
  page `redirect()` would arrive as a 200.
- **Other pages:** a page's own `notFound()` can't set the status once `(protected)/loading.tsx` has
  streamed, so Team/Inquiries/Billing still answer a 200 "not found" page.

In Next 16 the proxy runs on Node.
Mutation routes additionally call `assertSameOrigin` (`Sec-Fetch-Site` / `Origin`) — `sameSite:
lax` alone is thin protection for a subdomain hosting destructive actions. In admin-panel only
WACRM's BFF (`app/api/wacrm/[...path]`, whose writes send WhatsApp messages) calls it so far
(`lib/same-origin.ts`).

---

## 7. Important business logic

**`backend/src/lib/queue-engine.ts`** is the heart of the product — pure functions, ported from
the mobile app, that power the owner queue board, the microsite wait times, and customer tickets
from **one** implementation. Mirrored in `backend/tests/unit/queue-engine.test.ts`.

- `estMins` — service duration by exact-match then **longest-prefix** on `service_name` (which
  may carry add-ons, e.g. `"Haircut + Shave"`), falling back to `DEFAULT_SERVICE_MINUTES` (20),
  plus `extra_minutes`.
- `remainingMins` — a `waiting` item contributes its full estimate; an `in_service` item **decays
  with wall-clock** (`estimate − elapsed`, floored at 0). Only the in-service head decays.
- `seatLoad` / `soonestSeat` — "Any seat" auto-assignment picks the lightest load.
- `buildSeatGroups` — one group per seat with running ETA labels. Two important edge cases:
  a business with **zero staff** (Hospital/Restaurant) gets one flat `Waiting` group, and
  seatless active tickets (staff deleted → `ON DELETE SET NULL`) land in an `Any` group rather
  than vanishing from every lane while still inflating counts.
- `ticketPosition` — "ahead of you" + est. wait for the customer ticket.

**Checkout** (`queue_checkout`) writes a `visit` row, bumps `customer.visits_count` /
`total_spend_paise` / `last_visit_at`, and **auto-promotes** the next waiting entry on that seat.
`p_amount_paise` is an **override** (0020): pass null and the derived service + add-ons total is
used. `no_show` deliberately does **not** auto-promote.

**Multi-service visits** (0025) — a visit can carry several services. There is **no new shape for
the queue**: it reuses what `queue_extend` already produces — `service_id` is the FIRST service,
`service_name` the combined label ("Haircut + Hair Spa"), `extra_minutes` the sum of the rest
(read by `estMins`), and one `queue_entry_extra` row per extra service (summed by `billingFor`),
so wait times and checkout totals are right with no rework. Bookings itemise into
**`appointment_service`** because a booking is made now and checked in later; `appointment_check_in`
replays those rows through `queue_attach_services()` (which, unlike `queue_extend`, works on a
`waiting` entry). APIs take `serviceIds[]` and still accept the legacy singular `serviceId`; slot
length is the **sum** of the chosen services. An unknown id is a 404, never a silent drop.

**Service pricing modes** (0024) — `service.price_type` is `fixed` (one amount), `range`
(`price_paise` is the floor, `price_max_paise` the ceiling) or `unset` ("no price" — began as the
legacy zero rows and is now a mode an owner or admin can choose on purpose, since price is
optional; stored as `price_paise = 0`). For `range`/`unset`, and for an entry with **no service and
no add-ons** (0030), `queue_checkout` **raises `TEJO:AMOUNT_REQUIRED` (422) rather than deriving** —
the derived figure would be the band's minimum (or a free ₹0 visit), which is the same
under-reporting of `visit.amount_paise` that 0020 exists to prevent. `domain/money.ts::servicePricing`
is the one resolver; `GET /queue/:id` returns `amountRequired` with a **null** `suggestedAmount` so
the checkout sheet has nothing dishonest to pre-fill.

**Checkout amount and add-on chips** ([docs/checkout-add-ons.md](docs/checkout-add-ons.md), 0039,
0040) — the sheet's "Amount to charge" box is **always the whole bill** and starts at everything that
has a price. A service with **no price** (`unset`), picked first or later, gets a **required price
field in its bill row**: what is typed goes into the box, and Complete stays disabled until every
such field is filled. A no-price service picked later is an extra flagged `priceRequired`
(`queue_entry_extra.price_type`, 0040), and `queue_checkout` refuses to derive a total for it.
Range services are not prompted (the client's call). The bill ends with "Total to charge" (= the
box). The whole sheet scrolls; only the buttons are pinned. Add-on chips are a toggle: a plain chip asks for its
price (`extend` with `pricePaise`) and it goes into the box, a highlighted one comes off
(`POST /queue/:id/remove-extra`); `queue_extend` refuses a label already on the visit
(`TEJO:ALREADY_ADDED` → 409). The arithmetic is `lib/checkout-amount.ts`, hand-kept in owner-web and
the app (`npm run test:checkout`).

**"Paid by" and card payments** ([docs/card-payments-paypal.md](docs/card-payments-paypal.md), 0042,
0043):
- **US stores only** (client 2026-10-15). A US store is one priced in **USD**: `isUsStore` in
  `domain/enums.ts` and in both `lib/checkout-amount.ts` copies. Every other store checks out exactly
  as before, with no "Paid by" and no card payments. The API refuses card payments there (409
  `CARD_PAYMENTS_US_ONLY`) and reports `cardPaymentsEnabled: false`.
- **"Paid by"** is asked, and required, only while a US store has **Card payments switched on**
  (client 2026-10-16; `paidByAsked` / `paidByChoices`, fed by the billing's `cardPaymentsEnabled`).
  It offers **Card and Cash** (`paymentMethodsFor`). Switched off (the default), the sheet is the old
  one, and Complete is ready as soon as the bill is. The API checks a sent method against the
  currency only, so a sheet opened before the switch still lands. The 0042 check still allows
  venmo/zelle/cash_app/upi/other, for a wider list later.
- **Card charging** uses the PayPal POS Card Reader. It runs only in the app (PayPal's native SDK,
  `app/modules/paypal-reader`) and only for the **main owner** (`requireSuperOwner` on
  `/card-payments`). Once a store turns it on, nobody else may record Card (403 `CARD_OWNER_ONLY`).
- **"Sign out of PayPal"** in the app also turns card payments off and clears the store's saved
  PayPal account (`POST /card-payments/disconnect`, 2026-10-28), which is how a store switches
  accounts. It is refused (409 `CARD_PAYMENT_IN_PROGRESS`) while any charge is unconfirmed.
  `PUT /settings` never clears the account.
- **Once money has moved it is always recorded:**
  - a charge in flight blocks other checkouts for 15 minutes (409 `CARD_PAYMENT_IN_PROGRESS`);
  - an approved card whose visit can't be completed is kept `paid` + `needs_review`;
  - a lost result stays `pending` until the reader is asked again.
- **A refund** (whole amount, card only) takes the visit's money out of revenue, commission and
  customer spend on its own day. The visit still counts.

**Checkout tips** ([docs/checkout-tips.md](docs/checkout-tips.md), 0046, client 2026-10-29) — the
checkout sheet has a separate **Tip** (`No tip | 10% | 15%` chips plus a typed amount). **There is no
switch and no permission** (client 2026-10-30): every store, every role, always, in its own currency.
- **A tip is not part of the bill.** `visit.amount_paise` stays the bill; `visit.tip_paise` is beside
  it. Revenue, `visit_commission`, customer spend and admin analytics read the bill, so a tip never
  earns commission. The tip goes to the visit's chair.
- **Checkout** sends `{ amountPaise: bill, tipPaise }`; the arithmetic is `lib/checkout-amount.ts`
  (the Tip field is the source of truth; a % chip fills it and follows the bill; typing takes over).
  The server does not check the tip against the switch, so a stale sheet's tip still lands.
- **Card:** the reader charges bill + tip; `card_payment.amount_paise` is the whole charge and
  `tip_paise` the tip inside it. A refund returns the whole charge, so reports sum tips with
  `refunded_at is null`.
- **Reports:** the tip shows **above Commission** in the Staff breakdown (client 2026-10-30), and below it in a staff login's My
  earnings (its own chair only) and in the visits sheet; commission and Salon keeps never include it.

**ETA-15 alert** (`lib/eta-notify.ts` + `queue.service.ts` `processTicketBroadcasts`) — one-shot
per ticket, for **online live-queue joins only** (not walk-ins, not checked-in appointments),
when `0 < waitMinutes <= ETA_NOTIFY_MINUTES`. Idempotency via a **conditional claim** on
`notified_eta_15_at` (only one concurrent caller wins). `notified_turn_at` does the same for
"it's your turn". A walk-in bumping the ETA back up never re-sends. These are socket events; the
one text riding on them is the check-in "starts in 15 minutes" (below), sent with the ~15-minute
claim only when the customer joined with more than 15 minutes to wait (`queue_entry.join_wait_minutes`,
0041).

**Customer SMS** ([docs/sms-opt-in-a2p.md](docs/sms-opt-in-a2p.md)) — exactly three texts, which
**are** the registered Twilio A2P campaign samples (`lib/sms-copy.ts`, pinned word for word by
`sms-copy.test.ts` — change the campaign with them): booking confirmation (on website booking),
15-minute reminder (scheduler sweep, one-shot claim on `appointment.reminder_sent_at`), and a
post-checkout Google review request. **Check in sends the same texts** (2026-10-06): the
confirmation with the waitlist's estimated time, and the 15-minute text only for a join with more
than 15 minutes to wait — see the doc's "Check in" section and `smoke-checkin-sms.mjs`. The review request is sent (one-shot on `queue_entry.thank_you_sent_at`, only if
`business.google_review_url` is set). **One** unticked website box on Book and Check in ("…including
booking confirmations, reminders, and a review request after my visit. Up to 3 messages per
visit…") sets both backend flags, `sms_opt_in` and `review_sms_opt_in`, which stay separate so the
review consent can be split back out if a carrier objects to the bundling. All sends go through
`modules/notifications/sms-dispatch.ts`. Owner surfaces are never an opt-in path.
**WhatsApp for +91** ([docs/whatsapp-india.md](docs/whatsapp-india.md), 2026-10-23): a customer whose
number is in `WHATSAPP_COUNTRY_CODES` (default `91`) gets the same three messages as approved Meta
templates, with the same box, flags, triggers and claims. `WHATSAPP_ENABLED` works exactly like
`SMS_ENABLED`: off, the row is still `channel='whatsapp'` (deferred), and it never falls back to SMS.
The box's wording follows the picker's dial code (`frontend/src/lib/message-channel.ts`), and the
picker now starts on the store's country. A STOP on WhatsApp (signed webhook) sets
`customer.sms_opt_out_at` at every store, so it now means "opted out on any channel".

**Plan gating** — **none today** (2026-10-28, [docs/customer-list-no-limit.md](docs/customer-list-no-limit.md)).
Every plan sees the whole customer list, up to the API's page size (newest 100). The free plan's
cut to 2, owner-web's "Upgrade to Premium" card, its Settings → Subscription page and
`FREE_PLAN_CUSTOMER_LIMIT` are all gone. `plan` and `meta.lockedCount` (always 0) stay in
`GET /customers` because shipped app builds read them. If a gate ever returns, enforce it on the
server and read `getLivePlan()` (a DB lookup), not the token's `plan` claim.

**"Due to come back"** ([docs/customer-due-list.md](docs/customer-due-list.md), 0045, client
2026-10-28) — a call list on Customers (`All | Due · N`, All the default; **no Home card**, per the
2026-09-22 Home decision), so the salon phones regulars just before they would come back and books
them there and then. The rules are pure (`backend/src/lib/due-back.ts`):
- **Regular:** ≥ 3 store-local visit days. The usual gap is the median of the last ≤ 5 gaps, and
  must be ≥ 7 days. The band is usual ± max(3 days, 25%), e.g. 20 → 15–25. Every recent gap must be
  inside the band, except one outlier is forgiven once there are ≥ 3 gaps.
- **Status:** listed from expected − 2 days ("Due soon"), "Overdue" after last + top of the band,
  "Not back for a while" after last + 2× usual, dropped after 180 days.
- **Never listed:** a live booking from the store's midnight on, an active/paused series, or a
  waiting/in-service ticket today — matched by customer id **or phone digits**.
- **Staff logins** see only customers whose **last visit was in their chair**.
- **Call outcomes** (`customer_followup`): "no answer" hides until the store's tomorrow, "call back
  on" until a day ≤ today+60, "not interested" until undone. A snooze only holds while its visit is
  still the latest one.
- **Book** uses `POST /appointments` (hardened 2026-10-28; it had no screen and no guard): the same
  `isBookable` as public booking under the `appt:` lock, owner window today+60, services itemised,
  `source='owner'`, and **no SMS** (`sms_opt_in` false — no confirmation, reminder or review text).
  Its picker is `GET /appointments/slots?serviceIds=`.

**No overlapping bookings, from anyone** (2026-10-28). Every booking write goes through
`lib/booking-slots.ts` `isBookable` / `computeSlots` under the store's `appt:` advisory lock:
- the customer's own booking, and the owner's booking (`POST /appointments`);
- owner and customer moves (`reschedule.service.ts`);
- the series job and series edits.

That rule says:
- a named stylist never holds two overlapping bookings;
- "any stylist" bookings use up one of the store's chairs;
- only on-grid times inside opening hours and the window are accepted.

The bookings it reads (`booking.repo.ts` `slotInputFor`) are `pending`, `confirmed` **and
`checked_in`**. Before 2026-10-28 a checked-in visit stopped counting, so 12:30 on a stylist with a
checked-in 12:00–13:00 showed as free and could be double-booked. Cancelled and no-show rows free
their time. Walk-ins in the live queue are a separate system and are not appointments.
`scripts/smoke-no-overlap-db.ts` covers every path, including concurrent owner + customer bookings.

**Book appointment** ([docs/owner-book-appointment.md](docs/owner-book-appointment.md), 2026-10-28):
- **The "+":** on Appointments (owner-web and app) it books a scheduled visit. It used to open Add
  walk-in, which now opens from Home only.
- **The form:** name, phone, services, then day / stylist / free time. The phone is **required**, and
  a known number is that customer, never a duplicate.
- **The API:** `POST /appointments` without `customerId` refuses a missing or invalid phone (400),
  and accepts `visitorType`.
- **Gating:** the "+" needs `appointments: manage`.

**Recurring appointments** ([docs/recurring-appointments.md](docs/recurring-appointments.md), 0036)
— a customer books once with `repeat: { everyDays, end }`. `appointment_series` stores the **rule**;
every real visit is an ordinary `appointment` row with `series_id`, so check-in, the reminder, slot
capacity and self-service need nothing new. Only visits inside the **horizon** exist:
`recurringSweep` (`series.service.ts`, hourly + once at startup) books each rule date once it is
within **today + `BOOKING_WINDOW_DAYS` + 6** (today+20) — 7 days before the public window
(today+13) can show that date, which is what keeps a regular's slot safe. **Never write the horizon
as a literal**; it must move with the window (`lib/recurrence.ts`). Dates are judged by the same
`isBookable` as public booking (`judgeDate`, with the series window) under the same `appt:` lock: a
clash goes to the owner's Needs attention list (`appointment_series_issue`), a closed weekday is
skipped silently, a departed stylist pauses the series. The unique
`(series_id, series_version, occurrence_date)` index is what stops a skipped date being re-booked.
Rule dates are store-local calendar dates + a store-local `start_time`, never a UTC step (daylight
saving). SMS: only the three registered texts — each visit the job books gets the ordinary
confirmation (its link is the manage page `/{phone}/v#token`); nothing for skip/cancel/pause. Free
on every plan; the owner can switch it off (`business.recurring_enabled`). Check-in now puts a
booked customer on the stylist they booked (it used to take the soonest seat).
**Phase 2 (0037):**
- **Moving one visit:** `reschedule.service.ts`; owners today+60, customers today+20, and customers only their own series.
- **Changing all future visits:** time and/or stylist, never the interval.
- **"Book another time"** on a Needs attention item.
- **Every edit** runs the same `isBookable` with two extras: the moved visits don't block themselves (`excludeIds`), and regulars' not-yet-booked dates count as taken (`project`).
- **A change** supersedes the booked visits from its date on (`cancel_reason='superseded'`) and re-anchors the rule (`version+1`, `anchor_index`).
  - It keeps visits moved by hand.
  - It refuses with 409 `CHANGE_CONFLICTS` until every date the new time doesn't fit has a choice (another time, or skip).
  - **Superseded rows must stay hidden from every list.**
- **The job** never books a date that already has a live row of the series, in any version.

**Customer microsite rules** (see `docs/customer-booking-page-copy-2026-09-06.md`) — two invariants
the public booking page depends on. **"Book an Appointment" always means a scheduled visit and
"Join the Waitlist" always means a walk-in**; service cards open the booking flow, the hero and
Team section own the walk-in flow. **Booking is multi-day**: the modal opens on a 14-day date
strip (closed weekdays greyed), loads that day's slots, and keeps the preferred-provider chips —
a named provider narrows availability to their chair. `GET /public/.../slots` already took `date`
and `staffId`, so this is a client-side concern; the date is built with local date parts, never
`toISOString()` (that is the UTC day, and sends anyone east of UTC to yesterday before dawn).
"Join the walk-in waitlist instead" is a **fallback only** — shown when the selected day has no
times AND it is today AND the store is open; Book an Appointment never doubles as Check in. And a **service is never rendered as a bare number** — the
store says whether a price is `fixed`, a `range` or `unset` (migration 0024), and a single
`priceLabel` in `MicrositeClient` turns that into "₹350", "₹2,000–₹6,000" or **nothing** (an empty
string — the card, picker and summary then omit the price), which is why `ServiceItem` carries a
rendered string rather than a number. Walk-in controls are gated on
`site.hours.length > 0 && !openStatus.isOpen` — **not** on `isOpen` alone, because a store with no
configured hours reports `isOpen: false` forever and would lose check-in entirely. The gate is
**UI-only**: the API still accepts an out-of-hours join. A closed store says **"Closed" once**, in
the hero "Right now" card. The banner, the phone bar and the team note turn to booking instead. Every
open/closed/wait string comes from `components/microsite/status-copy.ts`, checked by
`npm run test:status-copy` (client review row 27,
[docs/store-setup-review-2026-10-05.md](docs/store-setup-review-2026-10-05.md)).
**A link can open a pop-up** (the client's Instagram ads, 2026-10-09). `?open=checkin` and a bare
`?instagram` open Check in; `?open=book` opens Book. It goes through `openQueue`/`openBook`, so a
closed store gets Book and someone already in line sees that. It waits for the held-ticket restore,
then strips its own keys from the address bar. Every other key is ignored
(`components/microsite/open-intent.ts`, `npm run test:open-intent`; see "Open a pop-up from a link"
in [docs/customer-booking-page-copy-2026-09-06.md](docs/customer-booking-page-copy-2026-09-06.md)).

**Category behaviour** (`config/constants.ts`) — `VISITOR_TYPE_CATEGORIES` (Hospital) require
identifying the visitor as `mr` | `patient` (display-only, never part of wait-time math). There is
no category rule for services or staff any more: **pictures, stylists, services and prices are
optional for every store** (the old `OPTIONAL_SERVICES_STAFF_CATEGORIES` is gone). A store with no
stylists runs one shared lane (`staff_id IS NULL`, migration 0030) where several can be in service
at once; a hero-less microsite moves the wait card into the photo's column. Full rules:
[docs/optional-store-data.md](docs/optional-store-data.md).

**Mobile responsive layout** (see [docs/mobile-responsive-tablets.md](docs/mobile-responsive-tablets.md))
— `app/src/lib/responsive.ts` is pure size arithmetic (no React, no react-native, so it is
self-checkable); `useResponsive` / `useTabContent` are its React bindings. Two questions that are
easy to conflate: **`isTabletSize` measures the device's screen short side** (≥ 600dp, Android's
`sw600dp`) and so is unchanged by rotation, while **`sizeClassFor` measures the live window** —
an iPad in Slide Over is a tablet with a compact window. Content caps engage on `width > cap`,
never on "is tablet", which is what keeps phone portrait byte-identical to the pre-tablet layout
(every cap in the app is wider than a phone). **Rotation policy: tablets rotate, phones stay
portrait** — declared in `ios.infoPlist` for iPad and enforced at runtime by
`lib/orientation.ts` for Android, because `android:screenOrientation` is a manifest enum with no
`sw600dp` variant. `styles/scale.ts` deliberately **shadows** `react-native-size-matters`: the
library never stops growing (a `moderateScale(16)` padding became 35–60dp on an iPad, inflating
the whole UI 2.4–3.9×) and samples the window once at import time, which only worked while the
app was portrait-locked. Tablets earn their room through **layout** — wider columns, 2-up grids —
not bigger text. Separately, the phone's **system text size** (iOS Dynamic Type / Android Font size) is capped at
`MAX_FONT_SCALE` (1.15×, `styles/scale.ts`) by `TText` and every `TextInput`. Uncapped, it made labels
~1.3× on a real iPhone while their dp-sized controls stayed put. A new `TextInput` must pass it itself.

**Theme engine** (`frontend/src/theme/engine/`) — pure TS (no React/DOM/node), generates the
per-store microsite theme from `business.theme` jsonb: 6 presets × light/dark, OKLCH colour
ramps, WCAG contrast checks, radius/shadow/density/animation/hero/typography axes. Owners edit
it in the Appearance panel with a live `?preview=1` iframe of the microsite (gated by
`NEXT_PUBLIC_ADMIN_ORIGIN` / `NEXT_PUBLIC_OWNER_ORIGIN`).

---

## 8. External services

| Concern | Provider | State |
|---|---|---|
| Object storage | **Railway Buckets** (S3-compatible) via AWS SDK v3 | **Live** |
| SMS / alerts | **Twilio SMS** behind `SMS_ENABLED` | Wired, flag-gated |
| WhatsApp (+91 customers; the platform owner's messages to stores; WACRM's inbox, broadcasts and templates) | **Meta WhatsApp Cloud API**; the customer messages are behind `WHATSAPP_ENABLED`, the two admin features need only the token and a phone number id; webhook `/webhooks/whatsapp`, shared by all three | Wired, flag-gated ([docs/whatsapp-india.md](docs/whatsapp-india.md), [docs/whatsapp-marketing.md](docs/whatsapp-marketing.md), [docs/wacrm.md](docs/wacrm.md)) |
| Email | SES/Postmark | **Deferred no-op** (`EMAIL_ENABLED=false`) |
| Payments | Razorpay/Stripe | **Deferred** — `upgrade()` flips the plan directly when `PAYMENTS_ENABLED=false` |
| OTP | — | **Deferred stub** (`OTP_ENABLED=false`) |
| In-store card payments | **PayPal POS Card Reader** via PayPal's native Zettle SDK (iOS 4.70.4 CocoaPods, Android 2.52.0 GitHub Packages) in `app/modules/paypal-reader` — the app only, main owner only | **Written, not yet built on a device** — [docs/card-payments-paypal.md](docs/card-payments-paypal.md) |
| Help chat (store microsite + marketing landing page) | **Gemini / Groq free tier** behind `CHATBOT_PROVIDER`; a key-free FAQ/facts matcher underneath | **Shipped**, `CHATBOT_ENABLED` default false |
| Admin store autofill **from a business name** | **Google Places API (New)** behind `AUTOFILL_ENABLED` + `GOOGLE_MAPS_API_KEY` (copy writer reuses the Groq `AUTOFILL_*`) | **Shipped**, flag-gated ([docs/store-autofill-from-name.md](docs/store-autofill-from-name.md)) |

Every integration is a **seam**: an interface plus a flag-gated implementation that logs and
returns `{ id: null }` when disabled. Wire a provider behind the existing interface rather than
calling it from a service.

**Image storage flow** — the bucket is **private** (Railway has no public-object mode):
1. Client asks `POST /uploads/sign` (or `/admin/uploads/sign`) for a short-lived signed **PUT**.
2. Client PUTs the bytes straight to the bucket (max 5 MB; jpeg/png/webp only).
3. The **stable** URL persisted in the DB is `{APP_BASE_URL}/media/{fileKey}`.
4. `GET /media/*` 302-redirects to a freshly signed GET, so bytes stream from the bucket (free
   egress) and the stored URL never expires.

WACRM's chat media is private. It lives under `wacrm/…`, a prefix the public `/media/*`
`KEY_PATTERN` never serves. Only the owner-only `/admin/wacrm/media/*` signs a link to it
([docs/wacrm.md](docs/wacrm.md) §7).

> `APP_BASE_URL` is baked into every stored `/media/...` URL. **Changing the API domain later
> means rewriting those stored URLs.**

---

## 9. Deployment

> **Moved to Hostinger (Coolify on a VPS).** Pushes to `main`/`preprod` now run
> `.github/workflows/deploy.yml`: CI must pass, then the changed apps are deployed through the
> Coolify API (backend first, with migrations as its pre-deployment command) and health-checked.
> Runbook: [docs/deploy-hostinger-coolify.md](docs/deploy-hostinger-coolify.md). The Railway
> description below is historical except where that doc says it still applies.

**Railway**, one project, two environments (`production`, `preprod`), each with its own Postgres
plugin and Bucket. Full runbook: [DEPLOY.md](DEPLOY.md).

| Service | Folder | Production | Preprod |
|---|---|---|---|
| `tejotime-api` | `backend/` | `api.tejotime.com` | `api-preprod.tejotime.com` |
| `tejotime-web` | `frontend/` | `www.tejotime.com` | `preprod.tejotime.com` |
| `tejotime-admin` | `admin-panel/` | `admin.tejotime.com` | `admin-preprod.tejotime.com` |
| `tejotime-owner` | `owner-web/` | `business.tejotime.com` | `business-preprod.tejotime.com` |

- Branch `main` → production, `preprod` → preprod, via **Railway GitHub auto-deploy** (not
  GitHub Actions). Only Root Directory + env vars are set in the dashboard; the rest is
  config-as-code in each app's `railway.toml` (`builder = "DOCKERFILE"`).
- Multi-stage Dockerfiles; the Next apps use `output: "standalone"`.
- **`numReplicas` must stay 1 for the backend.** The Socket.IO adapter, the `express-rate-limit`
  store, and the `node-cron` scheduler are all **in-process** — a second replica would split
  realtime rooms and run every cron sweep twice.
- Healthcheck is `/healthz` (**liveness only, never touches the DB**) so a first deploy can't
  deadlock waiting on an unmigrated schema. `/readyz` is the DB check.
- **Migrations are manual and must run BEFORE promoting a new image** — nothing runs them
  automatically. A backend ahead of its schema fails *writes*, not just reads.
  `cd backend && DATABASE_URL="<public-proxy-url>" npm run migrate`
- **Never run `npm run seed` against a database with real data** — it deletes and recreates the
  `sharp-cuts` tenant.
- `NEXT_PUBLIC_*` are **baked in at build time** — after changing one you must **redeploy**, not
  restart. They are declared as `ARG`s in the Dockerfiles because Railway does not pass service
  variables into `docker build`.
- The Expo app is **not** deployed here; it is built with EAS (`app/eas.json`) and points at the
  live API. `npm run build:preprod` / `build:prod` produce **local APKs signed with the debug
  keystore** (internal only — Play rejects them); the Play Store bundle is `npm run eas:prod`,
  which yields an `.aab`. Runbook: [docs/mobile-android-release.md](docs/mobile-android-release.md).

**CI** — `.github/workflows/ci.yml`, **pull requests only, no deploys**. `dorny/paths-filter`
gates four jobs: `frontend`/`admin` run `npm ci && lint && build`, `mobile` runs `tsc --noEmit`,
`backend` runs `npm ci && npm test --if-present`.

---

## 10. Configuration & environment variables

`backend/src/config/env.ts` validates the whole environment with **zod at boot and exits(1) on
failure** — this is the authoritative catalog, not the docs. Committed crib sheets:
`{backend,frontend,admin-panel,owner-web,app}/.env.{example,local.example,preprod.example,prod.example}`.
Real `.env*` files are gitignored; **secrets live only in the Railway dashboard**.

Required (no default): `DATABASE_URL`, `S3_ENDPOINT`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`,
`S3_BUCKET`, `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET`, `CUSTOMER_TOKEN_SECRET`,
`TICKET_URL_HMAC_SECRET` (secrets are `min(16)`), and `ENCRYPTION_DATA_KEY` (32 bytes in base64; only
`NODE_ENV=test` may leave it blank). **`ENCRYPTION_DATA_KEY` must be the key of the database in
`DATABASE_URL`**, or the API refuses to start; losing it loses every customer's name and phone.

Tunables: `JWT_ACCESS_TTL` 900, `JWT_REFRESH_TTL` 2592000, `JWT_ADMIN_TTL` 43200,
`ETA_NOTIFY_MINUTES` 15, `TICKET_ABANDON_HOURS` 4,
`BOOKING_SLOT_MINUTES` 30, `DATABASE_POOL_MAX` 10, `S3_UPLOAD_URL_TTL` 600,
`S3_DOWNLOAD_URL_TTL` 3600, `CORS_ALLOWED_ORIGINS` (comma-separated; empty ⇒ allow all).

Feature flags (all default **false**): `OTP_ENABLED`, `PAYMENTS_ENABLED`, `SMS_ENABLED` (+
`TWILIO_ALLOWED_COUNTRY_CODES`, default `1` — only those calling codes are ever texted; the A2P
campaign covers US only; and `TWILIO_MESSAGING_SERVICE_SID` — when set, texts go through the
campaign's Messaging Service instead of `TWILIO_FROM`; see [docs/sms-opt-in-a2p.md](docs/sms-opt-in-a2p.md)),
`WHATSAPP_ENABLED` (+ `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_COUNTRY_CODES` default
`91`, `WHATSAPP_TEST_TO`, `WHATSAPP_APP_SECRET`, `WHATSAPP_WEBHOOK_VERIFY_TOKEN`, template names; see
[docs/whatsapp-india.md](docs/whatsapp-india.md); WhatsApp Messaging adds `WHATSAPP_MARKETING_PHONE_NUMBER_ID`,
blank = the same sender, and `WHATSAPP_MARKETING_SEND_INTERVAL_MS`, default 1000. WhatsApp Messaging
does **not** depend on `WHATSAPP_ENABLED`: it sends whenever the token and a phone number ID are set,
while that flag switches only the customer messages; see
[docs/whatsapp-marketing.md](docs/whatsapp-marketing.md). WACRM adds `WHATSAPP_WABA_ID` (its Meta
template manager; blank = read-only), the optional `WHATSAPP_APP_ID` (image, video and document
template headers) and `WHATSAPP_DAILY_CAP` (default 250 since 2026-12-12: Campaigns' daily limit of unique numbers in
24 h, and their default batch size), and it ignores that flag too; see [docs/wacrm.md](docs/wacrm.md) §13),
`EMAIL_ENABLED`, `CHATBOT_ENABLED` (+ `CHATBOT_PROVIDER` `none|gemini|groq|openai`,
`CHATBOT_API_KEY`, `CHATBOT_MODEL` — server-side only; no key needed for the FAQ-only mode),
`AUTOFILL_ENABLED` (+ `AUTOFILL_API_KEY` — a Groq key, `AUTOFILL_MODEL`, `AUTOFILL_TIMEOUT_MS`; admin
"autofill store from a link", see [docs/store-autofill-from-link.md](docs/store-autofill-from-link.md); the
same flag also gates "autofill store from a **business name**" via **`GOOGLE_MAPS_API_KEY`** +
`AUTOFILL_DAILY_LIMIT` (default 30) + `AUTOFILL_FALLBACK_MODEL`, see
[docs/store-autofill-from-name.md](docs/store-autofill-from-name.md); the MailCRM classifier and WACRM's AI
auto-reply also use `AUTOFILL_API_KEY` / `AUTOFILL_MODEL`, ungated by the flag; Groq's address is fixed in
code, never an env setting).

Client vars: `NEXT_PUBLIC_API_BASE_URL`, `NEXT_PUBLIC_SOCKET_URL`, `NEXT_PUBLIC_ASSET_PREFIX`,
`NEXT_PUBLIC_ADMIN_ORIGIN`, `NEXT_PUBLIC_OWNER_ORIGIN`, `NEXT_PUBLIC_FRONTEND_URL` (frontend/
admin/owner) and `EXPO_PUBLIC_API_BASE_URL` / `_SOCKET_URL` / `_WEB_URL` (mobile), plus the
card reader's `EXPO_PUBLIC_PAYPAL_CLIENT_ID_IOS` / `_ANDROID` / `_REDIRECT_URL` / `_DEV_MODE` (never
dev mode in production). Android builds also need **`GITHUB_PACKAGES_TOKEN`** (a GitHub PAT with
`read:packages`) for PayPal's SDK ([docs/card-payments-paypal.md](docs/card-payments-paypal.md)).
`BACKEND_API_BASE_URL` (owner-web, admin-panel) is **server-side only, never `NEXT_PUBLIC_`**.
Keep `PUBLIC_WEB_URL`, `NEXT_PUBLIC_FRONTEND_URL`, and `EXPO_PUBLIC_WEB_URL` on the same origin —
they generate QR/booking links.

---

## 11. Cross-app code duplication (read before editing shared-looking code)

Because each app is built from its own folder, three modules are **deliberately duplicated** and
kept honest by generator scripts. **Never hand-edit a mirror.**

| Module | Source of truth | Mirrors | Commands |
|---|---|---|---|
| Theme engine | `frontend/src/theme/engine/` | `admin-panel`, `owner-web`, `app` | `npm run sync:theme` / `check:theme` |
| Image cropper | `admin-panel/src/components/image-crop/` | `owner-web` | `npm run sync:crop` / `check:crop` |
| Store-type matcher (`familyFor`) | `frontend/src/lib/store-family.ts` | `admin-panel`, `owner-web`, `app` (`src/lib/`) | `npm run sync:family` / `check:family`; `test:family` pins it |

Plus `npm run check:chat-facts` — the marketing chatbot's fact sheet
(`backend/src/lib/chat-platform.ts`) is a hand-mirror of the landing copy in
`frontend/src/i18n/en.json`; the guard fails if a price, plan or FAQ drifts.
And `npm run check:demo-stores` — the nine homepage industry stores are described three times:
`frontend/src/lib/industryStores.ts` (cards, rewrites, 308s, noindex),
`backend/scripts/demo-stores.json` (what gets provisioned) and `backend/src/domain/demo-stores.ts`
(admin API: `isDemo`, excluded from platform figures, 409 `DEMO_STORE_ALWAYS_ON` on disable); they
must agree. See [docs/demo-stores.md](docs/demo-stores.md).
And `npm run check:axes` — every editable theme axis must appear in **every** file that
hand-lists them (including each Appearance panel's `key()` dirty-check; an axis missing there is
silently **unsaveable**, with no error).
And `npm run test:theme` — the framework-free theme engine self-check (parity, contrast, ramps,
CSS tokens, input repair), run via the `tsx` the backend already depends on. `npm run
test:responsive` is the same idea for the mobile app's breakpoint/grid arithmetic (§7). `npm run test:import-diff` does the same for the admin autofill's re-fetch diff
(`admin-panel/src/lib/import-diff.ts`). `npm run test:chat-flow` walks the store chat's guided
check-in/booking state machine (`frontend/src/components/chat/flow/engine.ts`) through its
scenario matrix — keep that file free of React and `@/` imports so it stays runnable this way.
`npm run test:status-copy` does the same for the store page's open/closed wording
(`frontend/src/components/microsite/status-copy.ts`, same import rule), and `npm run
test:open-intent` for how the page reads `?open=` / `?instagram` (`open-intent.ts`, import-free).
And `npm run test:commission` — runs the app's and owner-web's hand-kept copies of
`lib/commission.ts` (rate parsing/printing, store-day labels) through one case table so they cannot
drift, plus `app/src/lib/date-grid.ts`. Both files must stay import-free.
And `npm run test:checkout` — the same for the two copies of `lib/checkout-amount.ts`, the checkout
sheet's amount-box arithmetic ([docs/checkout-add-ons.md](docs/checkout-add-ons.md)); import-free too.
It also pins the "Paid by" lists (`paymentMethodsFor`) against the backend's own, in `domain/enums.ts`.
And `npm run check:wacrm` guards WACRM's code in the admin panel (`src/wacrm`, `app/(wacrm)`). That
code was ported from a Supabase app, and the guard fails on any of:
- an `@supabase` import;
- a `fetch("/api/…")` that isn't `/api/wacrm/…`;
- a link to a CRM screen without the `/wacrm` prefix (its `SCREENS` list includes `campaigns`);
- a colour of WACRM's light mode (`app/(wacrm)/wacrm.css`) that no longer equals the admin panel's
  (`app/(admin)/globals.css` `:root`). Change the admin palette, and `wacrm.css` must follow.

`npm run test:wacrm-events` checks the de-duplication in its poller
(`admin-panel/src/wacrm/realtime/dedupe.ts`, import-free). `npm run test:wacrm-dates` checks the
deal date helpers (`admin-panel/src/wacrm/lib/date-only.ts`, import-free) in New York time, where a
UTC parse of "YYYY-MM-DD" gives the day before. `npm run test:wacrm-campaigns` holds the panel's
import-free copy of the campaign batch split (`admin-panel/src/wacrm/lib/campaign-batches.ts`, the
wizard's live preview) and of the batch schedule (`campaign-schedule.ts`: "today" in a zone, the
10:00 defaults, Reschedule the rest, the row notes) equal to the backend's `lib/wacrm-campaign.ts`.
It also runs every Campaigns request body the panel builds (`admin-panel/src/wacrm/lib/campaign-requests.ts`, import-free) through
the route's own `.strict()` definition (`backend/src/modules/wacrm/campaigns.schemas.ts`): the Contacts
step once sent `templateId` for `template_id`, and every call was a 400. `admin-panel/src/wacrm` is a one-time
port, not a mirror: no generator keeps it in step with the CRM's upstream.

> These checks are **not wired into CI**. Run them manually after touching the theme engine, the
> cropper, a theme axis, or the mobile breakpoints.

Also duplicated by hand, with **no** generator: `lib/countries.ts`, `lib/phone.ts`,
`lib/format.ts`, `lib/support.ts`, `lib/frontend-url.ts`, `PhoneField`, and the `i18n` module
across the web apps — and `lib/currencies.ts` (the store-currency symbol map), byte-identical in
`admin-panel`, `app`, `frontend` and `owner-web`. Never print a literal ₹ for store money; see
[docs/store-currency.md](docs/store-currency.md).

### 11.1 The owner surfaces move together — owner-web, iOS and Android

**The same owner-facing product ships on three surfaces. A change to one is not finished until
the others match.** This is a hard rule, not a nicety: an owner who adds a service on their phone
and then opens the laptop expects the same feature, the same wording and the same rules.

| Surface | Codebase | Notes |
|---|---|---|
| Owner web | `owner-web/` | Next.js BFF — Server Components + `/api/*` route handlers |
| Owner mobile — **iOS** | `app/` | one Expo codebase… |
| Owner mobile — **Android** | `app/` | …serves both platforms |

So it is **three surfaces but two codebases**, and each half of that sentence carries a trap:

- **`owner-web/` and `app/` are wholly separate implementations.** Nothing is shared — not the
  components, not the API layer (`owner-web/src/lib/server-api.ts` vs `app/src/lib/api.ts`), not
  the state. Adding a field, an action, a validation rule or a permission check in one leaves the
  other silently behind. Change both in the same piece of work, or write down why you did not.
- **One mobile codebase does *not* guarantee two identical platforms.** iOS and Android diverge on
  anything native. Real examples already hit in this repo: `expo-blur` needs a `blurTarget` on
  Android and silently renders nothing without it (the since-removed customers upsell); the Android 12+ splash
  masks its icon to a 192dp circle while iOS does not
  ([docs/mobile-splash-and-branding.md](docs/mobile-splash-and-branding.md)); Android resizes under
  the keyboard while iOS floats it over the app
  ([docs/ios-local-setup.md](docs/ios-local-setup.md)). **Look at a mobile change on both
  platforms before calling it done.**

Which owner-web file mirrors which app screen, the per-width rule (phone = the app; tablet/desktop =
the same design laid out wider), the shared desktop `.kpi-card`, the `OverlayPortal` rule for
sheets, and every deliberate web-only difference: [docs/owner-web-app-parity.md](docs/owner-web-app-parity.md).

Checklist for any owner-facing change:

1. Does `owner-web/` need the same change? (Usually yes.)
2. Does `app/` need it? Its DTOs are hand-mirrored from the backend with no compiler between them
   (§16) — so are owner-web's. Drift type-checks fine and renders `undefined` at runtime.
3. Did you look at it on **both** iOS and Android, not just whichever simulator was already open?
4. Do the user-facing strings match? They live in two separate `i18n/en.json` files.
5. If a surface is deliberately left out, say so explicitly in the PR/summary rather than leaving
   it to be discovered.

> Resolved 2026-09-22: Home's tab used `layoutDashboard`, which rendered as the same four rounded
> squares as Calendar's `grid`. Home is now the `home` (house) icon on both owner-web (bottom nav
> and sidebar) and mobile. Change the two together if either moves again.

---

## 12. Testing & the mandatory E2E policy

### 12.1 What exists today

- `backend/tests/unit/` — **95 vitest files, 1487 tests** (2026-12-24), run with `npm test` in `backend/`
  (`vitest run`). `vitest.config.mts` sets stand-ins for every variable `config/env.ts` requires, so the
  suite runs with no `backend/.env`, as in CI. It also blanks `AUTOFILL_API_KEY`, so a developer's real Groq key
  never reaches a test; a test that needs the key sets its own. A test file that skipped its own stubs once died there on
  "Invalid environment configuration". To check, run with `DOTENV_CONFIG_PATH=/nonexistent/.env`. The
  config also blanks `ENCRYPTION_DATA_KEY`, so tests see customers in plain text
  whatever `backend/.env` holds. Its setup file `tests/setup/loopback-servers.ts` keeps every server a
  test starts on `127.0.0.1` (2026-12-11). On macOS, a supertest server listening on all interfaces
  could be handed a port held by another file's `127.0.0.1` stand-in, which then answered: stray 404s
  in parallel runs. `test-servers.test.ts` pins this. A local `backend/.env` with MailCRM's `MAILCRM_MODE=development` or a
  `MAILCRM_PANEL_URL` fails MailCRM tests; run with `MAILCRM_MODE=production MAILCRM_PANEL_URL=` then.
  Ten cover **pure functions** (`queue-engine`, `eta-notify`, `ttl-cache`, `sms`,
  `service-pricing`, `chat-faq`, `chat-platform`, `open-status` — the microsite's open/closed + next-opening arithmetic, clock frozen with
  `vi.setSystemTime`, no DB — and `category-content` + `amenities` for store-autofill-from-name).
  `public-chat.test.ts` (followed by `chatbot.test.ts` for the
  help chat, with `fetch` stubbed) is different and is **the pattern to copy**: it mounts a
  real router into a throwaway `express()` app and drives it with **`supertest`**, using
  `vi.resetModules()` + a stubbed `process.env` so the zod env validator boots. It needs **no
  database and no running server**. `optional-store-data.test.ts` uses it for the owner service
  API and admin provisioning, with the DB and admin service stubbed.
- `frontend/src/theme/engine/__tests__/run.ts` — framework-free theme self-check
  (`npm run test:theme` from the root).
- `app/src/lib/__tests__/responsive-check.ts` — the same pattern for the mobile app's breakpoint
  and grid arithmetic (`npm run test:responsive`; **1262 assertions across an 11-device matrix**).
  It exists because `app/` has no test runner and §12.6 forbids adding one — keeping
  `lib/responsive.ts` free of React/react-native imports is what makes it checkable as plain TS.
- `backend/scripts/smoke-rest.mjs` and `smoke-socket.mjs` — plain-Node scripts that hit a
  **running server + seeded database** over real HTTP and real Socket.IO. These are the only
  true end-to-end coverage in the repo. `backend/scripts/smoke-seatless.mjs` is the odd one out: it
  needs a **migrated** (not seeded) database and runs inside a transaction it always rolls back,
  because a store with no stylists cannot be reached over HTTP from the seed.
  `backend/scripts/smoke-selfservice.mjs` covers customer self-service (book → key → view → cancel,
  check in → duplicate → track → leave). It is separate from smoke-rest because the two together
  would exceed `publicWrite`'s 20/hour, so run it against a freshly started API.
  `backend/scripts/smoke-my-appointments.mjs` (same fresh-API rule; 11 public writes) proves the
  2026-10-05 "My appointments" decision: a device holding only the phone number moves and cancels a
  one-off and manages a series, while another number, a bare number and a wrong key get nothing
  ([docs/customer-my-appointments.md](docs/customer-my-appointments.md)).
  `backend/scripts/smoke-store-setup.mjs` covers the client's store-setup review: gallery heading,
  blank headline ignored, old clients' `statValue` accepted, city in the page payload, and a store
  created with no neighborhood. Its admin half needs `SMOKE_ADMIN_TOKEN` or the admin login pair,
  and is otherwise skipped ([docs/store-setup-review-2026-10-05.md](docs/store-setup-review-2026-10-05.md)).
  `backend/scripts/smoke-checkout-addons.mjs` covers the checkout add-ons
  ([docs/checkout-add-ons.md](docs/checkout-add-ons.md)):
  - typed price, 409 on a repeat, `remove-extra`, and unpriced/range visits banking service price +
    add-ons;
  - (0040) a no-price service picked second being flagged and blocking an empty checkout, on the
    walk-in, waitlist-join and check-in paths.

  It needs a running API and a seeded throwaway DB. It spends one login and two public writes, and
  it is re-runnable, because it makes its own chair and services.
  "Autofill a store from a business name" ([docs/store-autofill-from-name.md](docs/store-autofill-from-name.md))
  has four unit tests — `amenities.test.ts` (the canonical amenity names and how Google flags and
  website text map onto them), `category-content.test.ts` (the copy presets + the forbidden-claim guard),
  `store-autofill-map.test.ts` (the pure `mapPlaceToFields` over sample Google JSON: an Indian beauty
  parlour and a US barbershop), and `store-autofill-name.test.ts` (the admin router with Google, the
  website fetch, photo upload and Groq all stubbed) — plus `backend/scripts/smoke-store-autofill-name.mjs`
  (running API; negatives need no credentials, the real search+fill is opt-in via `SMOKE_PLACES_QUERY`
  and spends billed Google calls).
  `backend/scripts/smoke-no-overlap-db.ts` (`npx tsx`; a **migrated** throwaway DB; makes and
  deletes its own store; refuses `backend/.env`'s DB) proves a stylist never gets two overlapping
  bookings through ANY path:
  - customer then owner, and owner then customer;
  - four tries at one time at once (exactly one wins);
  - "any stylist" capacity;
  - owner and customer moves;
  - a checked-in visit still holding its chair;
  - a final whole-day overlap query.
  `backend/scripts/smoke-book-appointment.mjs` (running API + seeded throwaway DB; re-runnable,
  two logins) proves Book appointment end to end: slots → name + phone booking → on the day's list →
  one customer per number → 400 without a valid phone → 409 on a taken slot → staff 403.
  `backend/scripts/smoke-booking-guards.mjs` pins the server-side booking rule (one booking when two
  customers confirm together; overlap / past / closed / out-of-hours / beyond-window → 409
  `SLOT_UNAVAILABLE`; foreign or malformed stylist → 400) — same fresh-API rule.
  `backend/scripts/smoke-login-limit.mjs` (running API + seeded throwaway DB; fresh-API rule) proves
  the login limiters count wrong passwords only: 12 owner and 12 admin sign-ins in a row all work,
  10 refusals lock that number only (429 + `Retry-After`), and one admin number locked leaves
  another admin's sign-in working. It locks only run-unique numbers that match no account
  ([docs/12-rate-limiting.md](docs/12-rate-limiting.md) §7).
  `backend/scripts/smoke-checkin-sms.mjs` proves the Check in texts: confirmation, the 15-minute
  text only after a > 15-minute join, nothing for an unticked box or a repeat check-in. It needs a
  running API with `SMS_ENABLED=false` + a seeded throwaway DB that it also **reads**
  (`SMOKE_DATABASE_URL`; refuses `backend/.env`'s), because a text is only visible as a
  `notification` row ([docs/sms-opt-in-a2p.md](docs/sms-opt-in-a2p.md)).
  `backend/scripts/smoke-payment-method.mjs` ("Paid by" on the visit and the customer history) and
  `backend/scripts/smoke-card-payments.mjs` cover [docs/card-payments-paypal.md](docs/card-payments-paypal.md).
  The card script plays the phone's part, since the reader needs PayPal's native SDK. It covers:
  - US stores only (the rupee seed store is refused);
  - main owner only, and the pending guard;
  - complete and repeat;
  - decline, a late charge recorded as needs review, refund out of revenue and commission;
  - turning it off.

  Both need a running API, a seeded throwaway DB and an admin login: each creates its own US store
  through the admin API (`SMOKE_ADMIN_*`, defaulting to the migrate demo admin) and deactivates it at
  the end. The card script spends five logins.
  `backend/scripts/smoke-tips.mjs` proves checkout tips ([docs/checkout-tips.md](docs/checkout-tips.md)): there is no
 switch, a tip stays out of revenue / commission / customer spend, a staff login sees its own
 tips only, bad tips are 400, and a card charge of bill + tip splits and
 refunds cleanly (the card half needs an admin login, like `smoke-card-payments.mjs`). A running API + a
 seeded throwaway DB; makes and removes its own chairs and a US store; spends three logins.
 `backend/scripts/smoke-whatsapp.mjs` proves WhatsApp for +91 customers: the templates reach Meta
  with their variables in order, +1 stays SMS, the webhook's signed statuses and STOP work, and
  (`--expect-disabled`) that `WHATSAPP_ENABLED=false` sends nothing. It needs a running API + a seeded
  throwaway DB it also reads (`SMOKE_DATABASE_URL`). It runs its own stand-in for Meta's Graph API,
  and the API points at it via `WHATSAPP_API_BASE_URL`, so nothing leaves the machine
  ([docs/whatsapp-india.md](docs/whatsapp-india.md)). Its template-name checks predate the client's
  approved names: start the API with `WHATSAPP_TEMPLATE_*` set to the SMS ids (see that doc's Tests).
  `backend/scripts/smoke-whatsapp-marketing.mjs` proves WhatsApp Messaging to stores
  ([docs/whatsapp-marketing.md](docs/whatsapp-marketing.md)):
  - an employee admin gets 403 on every endpoint;
  - filters + "select all matching", and every exclusion (opted out, invalid, other country,
    duplicate);
  - the test send from the marketing sender;
  - a throttled background batch with idempotent `requestId`;
  - send-time and webhook failures in plain words;
  - Interested, a Gujarati Stop, retry to an edited number, mark invalid.

  Same setup and Meta stand-in as `smoke-whatsapp.mjs`, plus an admin login. It makes its own
  stores in a run-unique city (re-runnable).
  "Due to come back" has a pair ([docs/customer-due-list.md](docs/customer-due-list.md)):
  - `backend/scripts/smoke-due-list-db.ts` (`npx tsx`; a **migrated** throwaway DB; injected clock;
    makes and deletes its own store; refuses `backend/.env`'s DB) proves the real SQL with backdated
    visits: store-local days, statuses, exclusions, follow-ups, staff scope, the services pre-fill,
    and booking from the list under the `appt:` lock.
  - `backend/scripts/smoke-due-list.mjs` (running API + seeded throwaway DB it also writes:
    `SMOKE_DATABASE_URL`, to backdate three visits) proves the HTTP surface: list, hide/undo,
    "call back on" validation, slots → book → off the list, 409 on a taken slot, staff 403s, and
    (its cleanup) the owner's Cancel. Re-runnable; two logins.
  `backend/scripts/smoke-customer-encryption.mjs` proves customer names and phones are encrypted
  ([docs/customer-data-encryption.md](docs/customer-data-encryption.md)): every way of saving a customer
  leaves nothing readable in any table, the owner and the customer still see and find everything, the admin
  API has no names, and `encrypt:customers` converts the database there and back. Running API + seeded
  throwaway DB it also reads and writes (`SMOKE_DATABASE_URL`, and the API's own `ENCRYPTION_DATA_KEY`);
  fresh-API rule (9 public writes); re-runnable.
  `backend/scripts/smoke-demo-stores.mjs` is the other odd one out: it needs **no seed** and runs
  against a deployed environment (`SMOKE_BASE_URL`, optional `SMOKE_WEB_URL`) after
  `provision-demo-stores.mjs` has created the nine homepage industry stores through the admin API.
  Read-only apart from owner logins, which it revokes. See [docs/demo-stores.md](docs/demo-stores.md).
  Staff commission has a pair: `smoke-commission-db.mjs` (a **migrated** throwaway DB, rolled back —
  the dated-rate rule against the real `visit_commission` view, which no API can reach because it
  refuses past-dated rates) and `smoke-commission.mjs` (running API + seeded throwaway DB;
  re-runnable — it makes its own chair and staff login). See [docs/staff-commission.md](docs/staff-commission.md).
  Recurring appointments have a pair as well: `smoke-recurring-sweep.ts` (run with `npx tsx`; a
  **migrated** throwaway DB; drives the hourly job through 2030 with an injected clock, then deletes
  its own store; refuses the database `backend/.env` points at and forces SMS off) and
  `smoke-recurring.mjs` (running API + seeded throwaway DB; spends 8 public writes), and for Phase 2
  `smoke-recurring-edit.mjs` (same setup; ~10 public writes — fresh API) plus the Phase 2 half of
  `smoke-recurring-sweep.ts`. See [docs/recurring-appointments.md](docs/recurring-appointments.md) §16.
  `backend/scripts/smoke-mailcrm-needs-reply.ts` (`npx tsx`; `DATABASE_URL` = the throwaway DB of a running
  API with MailCRM's smoke mailbox; refuses `backend/.env`'s DB) proves the Inbox's "Needs reply" (0063):
  mail goes through the real `processInbound`, the rest over HTTP (on for a lead's reply, not for a bounce
  or other mail, "No reply needed" and back, a newer reply, answered from the Inbox through the SMTP
  stand-in, 400/401/404). 31/31 on 2026-12-15. The other MailCRM smokes are listed in docs/mailcrm.md §11.
  WACRM has five scripts and a hand tool ([docs/wacrm.md](docs/wacrm.md) §14):
  - `backend/scripts/smoke-wacrm.mjs` proves Phase 1 over HTTP.
    - **Needs:** a running API, and a **migrated** (not seeded) throwaway DB that it also reads and
      writes (`SMOKE_DATABASE_URL`). It runs its own Meta stand-in, and S3 points nowhere. Since
      2026-12-15 it also runs a stand-in for the AI model: start the API with `AUTOFILL_API_KEY=smoke
      NODE_OPTIONS="--import ./scripts/smoke-groq-standin.mjs"`. That test-only preload redirects Groq's
      fixed address to the stand-in inside the API's process; never load it on a real server.
    - **Proves:**
      - owner-only on every area; contacts = stores;
      - a signed inbound message reaches the right store, and nothing is stored for a stranger or
        for a message to the customer sender;
      - replies, forward-only statuses, reactions, assignment notifications;
      - template sync with locks; (2026-12-17) a template made in WhatsApp Manager gets its text from
        Meta's event alone, with no sync;
      - broadcasts: exclusions, the shared sender, idempotency, retry, draft → send, no delete once
        sent;
      - the broadcast wizard's store tick list: only the ticked stores are sent to, and nothing ticked
        is nobody, never everyone;
      - pipelines and the dashboard;
      - each pipeline's own currency: a deal always in it, a change relabelling its deals with the
        amount kept, the won value per currency, and the database refusing a mismatch;
      - the AI auto-reply, on the real clock with a 1-minute gap: "Try a message"; a store's WhatsApp
        Business greeting gets NOTHING; its person's question gets the model's answer ~10 s later as
        an AI `bot` message; a burst is one model call and one reply; nothing within the minute of the
        AI's answer, then answered again; nothing for 24 hours after a person's reply, for a Stop, a
        late delivery, a priced reply or while off; a model down for a moment is retried a minute
        later and answered; with a 1-minute wait nothing before the minute, and none for a chat a
        person closed; the chat stays unread and in the reply queue; (0062) the inbox's line under each
        judged message, and "please send details" marking the store interested with one notification per
        owner admin;
      - (2026-12-16) the two-button Yes / No template: payloads on the send, a Yes tap's flag, one bell per owner
        admin and fixed thank-you with no model call, a No tap's opt-out.
        189/189 on 2026-12-15 against a throwaway database (before this last item);
      - (2026-12-24) every variable: the page template with `{{1}}` in the header, the body and the "Visit
        website" button — the 400 naming the header's and the button's slot, each store's name in the header
        and body and its number alone in the button, a typed number's fallbacks in both.
    - **Cost:** re-runnable; three admin logins and twelve of the hour's 30 broadcast sends; about five
      minutes, because the auto-reply part waits on the real clock.
  - `backend/scripts/eval-wacrm-auto-reply.ts` (`npx tsx`; needs `AUTOFILL_API_KEY`; no database; sends
    nothing) asks the REAL model about 21 of the client's screenshot messages, plus 6 per-trade cases (2026-12-15): 12 it must leave alone (stores'
    welcomes, away messages, address cards, "hs", "ok", a location) and 9 it must answer with no price or
    link, a Hindi and a Gujarati question in their own script. Exits 1 on a miss. Run it after any change
    to the prompt or the model. 21 of 21 with `openai/gpt-oss-120b` on 2026-12-15.
  - `backend/scripts/smoke-wacrm-webhook-db.ts` (`npx tsx`; a migrated throwaway DB; refuses
    `backend/.env`'s DB) runs the real webhook SQL of all three consumers together and deletes what
    it made.
  - `backend/scripts/smoke-wacrm-campaigns.mjs` proves Campaigns ([docs/wacrm.md](docs/wacrm.md) §8a).
    - **Needs:** the same setup as `smoke-wacrm.mjs`, with the API started with `WHATSAPP_DAILY_CAP=250`,
      and a fresh API, because it spends all 30 of the hour's batch sends.
    - **Proves:**
      - owner-only;
      - 1,100 stores in Batches 1–6 (200 × 5 + 100), with every exclusion counted;
      - batches in order, and statuses, Interested and Stop through the signed webhook;
      - each store's own values in the text header, the body and the URL button (its number alone,
        2026-12-24);
      - every retry rule on the real database (backdated failures);
      - Pause / Resume / Cancel / Duplicate;
      - any batch may go: Batch 2 while Batch 1 still has stores waiting, then Batch 3 gets only what is
        left of the daily limit, and "Send only N";
      - a time for each batch on the real clock: Batch 1 goes by itself and Batch 3, due too, with it,
        while the Manual Batch 2 waits; the audience's batch order is each batch's stores; editing a time, `BATCH_STARTED`,
        a zone change keeping 09:00, the retry batch's time;
      - not on Broadcasts or the Failed list, and on History with its campaign.
    - **Cost:** about three minutes. It closes the chats it opens, which would otherwise crowd
      `smoke-wacrm.mjs`'s six-row reply queue on a shared database.
  - `backend/scripts/smoke-wacrm-campaign-header.mjs` proves a campaign's header file (2026-12-14,
    [docs/wacrm.md](docs/wacrm.md) §8a step 4).
    - **Needs:** the same setup as `smoke-wacrm-campaigns.mjs`, but with S3 pointed at the script's own
      bucket stand-in (`S3_ENDPOINT=http://127.0.0.1:8792`, `S3_FORCE_PATH_STYLE=true`,
      `S3_BUCKET=smoke`), so the real upload path runs. It is the only smoke script that reads the
      bucket.
    - **Proves:** the first send uploads the picture; with Meta refusing every upload (500 #131000, as
      on 2026-12-14) Send now still works on the id already uploaded, checked with Meta first; after
      25 days, or once Meta no longer has the file or the template's picture is replaced, it uploads
      again; a refused upload is a 502 `META_REFUSED` saying it is on WhatsApp's side, with the trace
      id, and the store stays waiting.
    - **Cost:** seconds; 9 of the hour's 30 batch sends, so run it on a fresh API or before
      `smoke-wacrm-campaigns.mjs`.
  - `backend/scripts/wacrm-webhook-replay.mjs` posts signed sample deliveries (text, reply, photo,
    reaction, stop, status, template event) to a local API, for trying the screens by hand. It
    refuses a remote API without `--allow-remote`.
- `docs/qa-report-2026-07-10.md` — a manual QA record.

**There is no E2E framework.** No Playwright, Cypress, Detox, Maestro, Puppeteer, WebdriverIO,
or Selenium appears in any of the six `package.json` files. No browser is ever launched, so
**none of the four UI apps has any automated test at all** — `frontend`, `admin-panel`,
`owner-web`, and `app` have zero test files and zero test dependencies. CI runs `lint`+`build`
for the web apps and `tsc --noEmit` for mobile; only `backend` runs a test command.

> The smoke scripts used to post `{ handle: 'sharpcuts', … }` to `/auth/login` and 400 on their
> first call, because `loginSchema` is `.strict()` and requires **`phone`**. Both now post the
> seeded credential — **phone `919399385943` / password `password123`** — as does `README.md`.
> They still need a running server and a seeded throwaway database, and they still have no
> cleanup (see §12.4).

### 12.2 Mandatory policy

E2E testing is **mandatory**, not optional. The following rules apply to all work in this repo:

1. **Every new feature requires appropriate E2E tests.** A feature is not complete until an E2E
   test exercises it through a real end-to-end flow.
2. **Every bug fix must include a regression E2E test** whenever the bug is reachable through an
   end-to-end flow. Write the test so it **fails against the unfixed code first**, then fix.
   If the bug is genuinely not E2E-testable (a pure-function edge case, a build-time concern),
   add a unit test instead and **say explicitly why** an E2E test was not appropriate.
3. **Tests must actually be executed.** Writing a test is not running it.
4. **Never claim tests pass unless they were run.** Report the real command, the real output, and
   the real pass/fail counts. If tests could not be run — no database, no running server, missing
   env — **say so plainly and say which tests were therefore not verified.** A test that was not
   executed is an unverified test, and reporting it as passing is a factual error.
5. **Reuse the existing framework and conventions.** Backend tests are **vitest + supertest**;
   the end-to-end layer is the **plain-Node scripts in `backend/scripts/`**. Extend those.
6. **Do not introduce unnecessary testing infrastructure.** Do not add Playwright, Cypress, Jest,
   a second runner, a container harness, or a fixture library without an explicit request. The
   constraint that makes this repo work — each app builds from its own folder, so nothing at the
   repo root is in a build context (§1) — applies to test tooling too.

### 12.3 E2E strategy

Two tiers, because they have very different costs:

**Tier 1 — API/socket E2E (`backend/scripts/*.mjs`). This is the default tier; put most tests here.**
It already exercises the genuinely risky parts of this system — the plpgsql queue functions,
advisory locking, auto-promotion, permission guards, tenant scoping, plan gating, and realtime
broadcasts — against a real database over real HTTP. It needs no browser and no new dependency.
Extend the existing `ok()` / `call()` helpers rather than replacing them; keep each script
`process.exit(fail ? 1 : 0)` so it is CI-usable.

**Tier 2 — browser E2E.** Genuinely absent, and the honest gap. It matters most for the two BFF
apps, whose whole security model (httpOnly cookies, Edge-proxy token rotation, `assertSameOrigin`)
is invisible to an API-level test. **Do not add a browser runner speculatively** — propose it,
get agreement, and add exactly one (Playwright is the natural fit for three Next apps), scoped to
`owner-web` first.

**Coverage gaps, roughly in priority order:**

| Area | Risk | Tier |
|---|---|---|
| Permission guards: staff login confined to its own chair (`requireOwnRow`, `scopeStaffId`) | **Critical** — the guard comments say this is what stops a staff login reading the whole customer book | 1 |
| Cross-tenant isolation: business A's token must never read business B | **Critical** — no RLS; enforced only in the service layer | 1 |
| Admin employee scoping (`created_by_admin_id`, 404-not-403 denial) | **Critical** | 1 |
| Auth lifecycle: refresh rotation, old-token revocation, deactivated user | High | 1 |
| Owner-web/admin-panel BFF: cookie gating, proxy refresh, CSRF rejection | High | 2 |
| Booking/appointment flow, slots, check-in | High | 1 |
| ETA-15 one-shot alert + `notified_*` idempotent claim | Medium | 1 |
| Theme/appearance save → microsite render | Medium | 2 |
| Image upload sign → PUT → `/media/*` redirect | Medium | 1 |
| Mobile app flows | Medium | — (out of scope; no Detox) |

**Conventions for new E2E tests:** name what the flow proves, not the endpoint; assert on
observable behaviour (tokens, positions, promoted names, emitted events), not response shape
alone; and always include the **negative** case next to the positive one — the existing scripts
already do this well (`wrong password → 401`, `owner socket rejects bad token`).

### 12.4 Environment, auth, fixtures, cleanup

- **Environment.** Tier 1 needs a running API on `localhost:8080` and a migrated, seeded
  Postgres. There is **no separate test database and no test-specific config** — the scripts hard-
  code `http://localhost:8080/api/v1`. Point `DATABASE_URL` at a throwaway database; **never run
  the seed against real data** (§9).
- **Auth.** `POST /auth/login` with the seeded owner's **phone + password**, then pass the
  returned `accessToken` as `Authorization: Bearer`. Sockets authenticate differently: `/owner`
  takes the same JWT in `handshake.auth.token`; `/customer` takes `{ businessId, ticketId,
  ticketKey }`, and the join response hands back exactly that under `socket`.
- **Fixtures.** `backend/db/seed.ts` is the **only** fixture factory — there are no per-test
  factories. It builds the `sharp-cuts` tenant: 1 owner, 3 staff (John/Lisa/Mike), 5 services
  (four fixed-price, plus `Hair Extensions` at ₹2,000–₹6,000 as the range fixture),
  4 customers, 5 queue entries, 4 appointments, and pins `token_counter` so tokens continue at
  `A-6`. Tests depend on those exact names, so **changing the seed breaks the smoke scripts.**
- **Re-running.** Two harness traps, both documented at the top of `smoke-rest.mjs`: **re-seed
  between runs** (no cleanup, and the scripts leave the tenant on premium), and the **login rate
  limiter** — `limiters.login` is 10 **wrong passwords** per 5 min per (IP, phone) and each run
  spends one, so after ~10 back-to-back runs `wrong password → 401` starts reading **429**. The store is in-memory, so
  restarting the API clears it. `SMOKE_BASE_URL` overrides the hardcoded `localhost:8080` when a
  dev API already holds that port.
- **Cleanup.** There is **none**. The seed is idempotent only at tenant granularity — it
  `delete from business where slug = 'sharp-cuts'` and rebuilds, relying on `on delete cascade`.
  The smoke scripts leave every row they create behind and **mutate shared state** (they upgrade
  the tenant to premium and never downgrade), so **runs are not independent** — re-run the seed
  between runs. Prefer per-test unique data (phone numbers, names) over cleanup logic.

---

## 13. Error handling

- Throw `AppError` via the `Errors` factory (`domain/errors.ts`): `validation` 400,
  `unauthenticated`/`invalidCredentials`/`tokenExpired` 401, `planLimit` **402**, `forbidden` 403,
  `notFound` 404, `conflict` 409, `gone` 410, `invalidState` 422, `rateLimited` 429,
  `internal` 500.
- `middleware/error-handler.ts` is the single serializer. It also translates **`ZodError`** →
  400 with per-field `details`, and **`TEJO:<CODE>`** plpgsql errors → their HTTP mapping.
- In production, 500 messages are replaced with a generic `"Internal error"`; the real message is
  logged, never returned.
- Wrap async handlers in `asyncHandler` (`http/async-handler.ts`) so rejections reach the handler.
- `notFoundHandler` returns the same envelope for unmatched routes.
- BFF side: `unreachable(e)` → uniform **502** when the API itself is down; `assertSameOrigin` →
  403; cached reads in `server-api.ts` return `null` on failure so a page **degrades rather than
  crashes**, and rethrow `UNAUTHORIZED` on 401 so callers redirect to `/login`.
- `pool.on('error')` has a listener: without one, an error on an *idle* PG client kills the
  process.

---

## 14. Logging & rate limiting

`config/logger.ts` — `pino`, level from `LOG_LEVEL`, `pino-http` attaches a `requestId` (from
`middleware/request-id.ts`) to every line, and the same id is returned in every error envelope.

**PII is redacted globally**: `authorization`/`cookie` headers, and `*.password`,
`*.passwordHash`, `*.password_hash`, `*.token`, `*.accessToken`, `*.refreshToken`, `*.code`,
`*.otp`, `*.phone`, `*.customerPhone`, `*.customer_phone` → `[redacted]`. Keep new fields
consistent with these names so they are covered automatically. `pino-pretty` is dev-only and
guarded with `require.resolve` so a production runtime without it degrades to JSON, not a crash.

`middleware/rate-limit.ts` — **in-memory** (single instance only), all returning the standard
error envelope: `global` 600/min (keyed by the signed-in account when the request's owner or admin
token verifies, by IP otherwise: `globalKey`, 2026-12-04, see below), `ownerRead` 300/min and `ownerWrite` 120/min (keyed per user),
`publicRead` 60/min, `publicWrite` 20/hr, `inquiries` 8/hr, `publicChat` 20/hr (microsite help chat),
`consent` 60/hr (cookie-consent log — roomier than publicWrite so a withdrawal is never throttled),
`otp` 5/hr, and a layered login pair —
`login` 10 per 5min keyed on **(IP, phone)** so colleagues on one Wi-Fi don't lock each other
out, behind `loginIp` 60 per 5min so rotating the phone number isn't a bypass.
**Both count wrong passwords only** (client 2026-12-04, [docs/12-rate-limiting.md](docs/12-rate-limiting.md) §7):
- Only a **401** uses up an attempt. A sign-in that works, a 400, a 403 and a 500 never do.
- After 10 refusals the number gets 429, right password included, until its window ends.
- The key's number is `phone` (owner login) or `mobile` (admin login and verify-otp).
- Before this, admin login's `mobile` was never read, so every admin shared the key
  `<admin-panel server IP>:nophone`: one bucket of 10 for the whole platform.

**The general limits count only failed requests** (client 2026-12-04,
[docs/12-rate-limiting.md](docs/12-rate-limiting.md) §8).
- **Which:** `global`, `ownerRead`, `ownerWrite`, `publicRead`, `wacrmRead`, `wacrmWrite` and
  `wacrmPoll` (`countFailuresOnly`).
- **What counts:** a 4xx (bad token, no permission, unknown id or key, bad request) uses one up. A
  success never does, and neither does a 5xx.
- **Still counting every request**, because each success costs money or reaches a person:
  `publicWrite` (bookings, check-ins, phone lookups), `inquiries`, `otp`, `consent`, `publicChat`,
  autofill, the WhatsApp test and batch sends, `wacrmSend`, `wacrmTemplateWrite`, `wacrmUpload` and
  `wacrmAiTry` (the AI auto-reply's "Try a message", 2026-12-15).
- **`global` is also keyed per signed-in account:** `globalKey` verifies the bearer token, and a
  made-up one still counts by IP.
- **Why:** the admin panel, owner-web and `www` share one host, so their calls were one per-IP bucket
  of 600/min. Past it the platform owner's `/admin/me` got a 429, the panel read "not the owner",
  WACRM answered 404 and the sidebar hid the owner links.
- **The panel side:** `getMe` now falls back to the session's last good answer (≤ 10 min) when the
  read fails.

---

## 15. Local development

```bash
# 1. API — must be running first
cd backend && npm install && npm run migrate && npm run seed && npm run dev   # :8080

# 2. Customer microsite / marketing
cd frontend && npm install && npm run dev                                     # :3000

# 3. Platform admin panel
cd admin-panel && npm install && npm run dev                                  # :3001

# 4. Owner portal
cd owner-web && npm install && npm run dev                                    # :3002

# 5. Owner mobile app
cd app && npm install && npm start        # npm run android does `adb reverse` first
```

Demo owner login: phone `919399385943` / password `password123`. Demo tenant slug: `sharp-cuts`.
Android emulator reaches the host via `adb reverse` (`npm run android:reverse` at the root);
a physical device needs the machine's LAN IP in `EXPO_PUBLIC_*`. The iOS simulator shares the
host's loopback, so `localhost` just works there — but it needs a native build
(`npm run ios` → `expo run:ios`), not `expo start`, because the app uses `expo-dev-client`.
See [docs/ios-local-setup.md](docs/ios-local-setup.md), and note its first rule: **the checkout
must not sit in a path containing a space** — three separate iOS build scripts run it unquoted.

---

## 16. Conventions

- **Comments explain *why*, not *what*.** This codebase's comments are unusually load-bearing —
  migrations and guards document the failure that motivated them. Match that style; when you fix
  a subtle bug, record the reasoning where the next reader will hit it.
- Thin routes, fat services. Business rules go in `*.service.ts`, never in a route handler.
- Validate every request part with zod via `validate({ body, query, params })`.
- Never take `business_id` from client input.
- Money in paise, everywhere, all the way to the client DTO (`{ amount, currency }`).
- Backend uses **single quotes**; the Next web apps use **double quotes** (per-app ESLint).
- `owner-web`/`admin-panel` DTO interfaces in `lib/server-api.ts` are **hand-mirrored** from the
  backend DTOs with **no compiler between them** — `call<T>` casts parsed JSON straight to `T`,
  so a drifted interface type-checks perfectly and renders `undefined` at runtime. This has
  already shipped a bug. **Change both sides together.**
- **One exception to the camelCase DTOs: `/admin/wacrm/*`.**
  - It answers in the CRM's own snake_case row shapes (`admin-panel/src/wacrm/types/index.ts`), so
    the ported screens run unchanged.
  - Its BFF turns errors into the CRM's `{ error: "<message>", code }`.
  - Keep both confined to WACRM ([docs/wacrm.md](docs/wacrm.md) §12).
- **An owner-facing change lands on all three owner surfaces — owner-web, iOS and Android — or
  says explicitly which one it skipped and why.** `owner-web/` and `app/` are separate
  implementations that share no code, and one mobile codebase still renders differently on the two
  platforms wherever anything native is involved. See §11.1 for the checklist.
- **Every feature ships with an E2E test; every E2E-testable bug fix ships with a regression
  test. Run them, and never report a test as passing unless it was executed.** See §12.
- User-facing strings belong in `src/i18n/en.json` (`t.group.key`, `format()`, `plural()`).
  Migration from inline strings is **in progress** — move strings as you touch a file.

---

## 17. Known technical debt

**Deployment / infra**
- `owner-web/` has **no `Dockerfile` and no `railway.toml`**, though `DEPLOY.md` lists a
  `tejotime-owner` service at `business.tejotime.com`. It is the only app service without
  config-as-code, and it has **no CI job** either.
- Backend is **pinned to a single replica** — Socket.IO adapter, rate-limit store, and cron are
  all in-process. Horizontal scaling needs a Redis Socket.IO adapter, a Redis rate-limit store,
  and moving cron to a dedicated worker (the Dockerfile comment sketches this).
- Migrations are **manual and unversioned in deploy** — nothing enforces schema-before-image.
- CI does not run `check:theme`, `check:crop`, `check:axes`, or `test:theme`, so the four theme
  mirrors can silently drift. The `backend` CI job still carries a "skip until backend is
  initialized" guard from before the backend existed.

**Testing / E2E**
- **No E2E framework and no browser test of any kind.** All four UI apps have zero automated
  tests; the BFF security model (httpOnly cookies, Edge proxy token rotation, `assertSameOrigin`)
  is entirely unverified.
- The smoke scripts are **not wired into CI**, need a running server plus a seeded DB, have **no
  cleanup**, and **mutate shared state** (they upgrade the tenant to premium and never revert),
  so consecutive runs are not independent.
- No test database separation — the base URL is hardcoded to `localhost:8080` and the only
  fixture factory is the tenant-wide `db/seed.ts`.
- `backend` `npx tsc --noEmit` reports 4 TS2493 errors in `tests/unit/message-routing.test.ts` and
  `tests/unit/store-drafts.test.ts`.
  - **Cause:** zero-argument `vi.fn(async () => 1)` mocks indexed as `mock.calls[0][1]`.
  - **Impact:** vitest does not type-check, so `npm test` and CI pass. `src/` and `db/` are clean.

**Correctness / security**
- `verifyAdminOtp` mints a full 12h admin JWT against a **hardcoded constant**. Flag-gated off,
  but it is a complete auth bypass if `OTP_ENABLED` is ever turned on before it is implemented.
- Admin tokens are signed with `JWT_ACCESS_SECRET` — the same secret as owner tokens. Only the
  `typ` claim separates them; a separate secret would be safer.
- Owner refresh tokens are stored as `sha256(jti)` with **no per-device metadata used** —
  `auth_session.user_agent`/`ip` columns exist but are never written, so there is no session list
  or targeted revoke.
- No `idempotency_key` middleware despite the table existing — public writes (join queue, book
  slot) are not idempotent.
- `audit_log` exists but nothing writes to it.
- `otp_verification`, `payment`, and the payments/SMS webhook handlers are scaffolding only.
- Staff `/owner` sockets join a seat room that **nothing emits to** — staff clients silently fall
  back to polling for live queue updates.

**Structure**
- Six-plus utility modules duplicated across the web apps by hand with **no sync guard** (only
  theme and image-crop have one).
- `docs/00`–`18` describe a stack that was never built (Prisma/Redis/BullMQ) — actively
  misleading if read as documentation of the current system.
- i18n migration is partial; most strings are still inline.
- `frontend` uses Tailwind v4 while `admin-panel`/`owner-web` use hand-written CSS variables —
  three web apps, two styling systems.
  - Since 2026-12-02 admin-panel also carries Tailwind v4. It is confined to WACRM's own root layout
    (`app/(wacrm)`, which scans `src/wacrm` only), and the admin pages ship exactly the CSS they did
    before.
  - WACRM's ported code was written for eslint-plugin-react-hooks 7.0.1, and the panel runs 7.1.1.
    For that code only, `react-hooks/set-state-in-effect` and `preserve-manual-memoization` are
    warnings (`admin-panel/eslint.config.mjs`).
- WACRM is a port of a third-party CRM: ~28k lines in admin-panel (`src/wacrm`, `app/(wacrm)`, 174
  files) and ~6k in the backend.
  - Its broadcasts share WhatsApp Messaging's queue (~1 message/s).
  - Without a separate `WHATSAPP_MARKETING_PHONE_NUMBER_ID`, its inbox sends from the customer
    number.
- Duplicate migration number `0016` (`0016_business_theme_color.sql` and
  `0016_fix_queue_add_overload.sql`) — ordering relies on filename sort.
