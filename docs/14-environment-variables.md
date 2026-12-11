# 14 — Environment Variables

All configuration is injected via environment (12-factor). Never commit secrets. Validate on boot (fail fast if a required var is missing/invalid — Zod env schema).

## Per-env example files

Each app ships committed crib sheets (placeholders only). Copy `.env.local.example` → `.env.local` for laptop work. Use `.env.preprod.example` / `.env.prod.example` as the checklist when setting Railway variables for that environment. Next/Expo do **not** auto-load `.env.prod` / `.env.preprod` — Railway dashboard (or EAS profiles) is the runtime source for deployed builds.

| App | Files |
|---|---|
| Backend | `backend/.env.example` (full catalog), `.env.local.example`, `.env.preprod.example`, `.env.prod.example` |
| Frontend | `frontend/.env.local.example`, `.env.preprod.example`, `.env.prod.example` |
| Admin | `admin-panel/.env.local.example`, `.env.preprod.example`, `.env.prod.example` |
| Expo owner | `app/.env.local.example`, `.env.preprod.example`, `.env.prod.example` |

**Preprod vs production:** preprod must use a **separate** Postgres (`DATABASE_URL` host ≠ production). Preprod admin must call `api-preprod`, not `api.tejotime.com`. See [DEPLOY.md](../DEPLOY.md) § Isolate preprod data.

## 1. Backend (`backend/.env`)

### Core
| Var | Example | Notes |
|---|---|---|
| `NODE_ENV` | `production` | `development`\|`staging`\|`production` |
| `PORT` | `8080` | API/socket HTTP port |
| `APP_BASE_URL` | `https://api.tejotime.com` | canonical API URL |
| `PUBLIC_WEB_URL` | `https://www.tejotime.com` | customer web host; must match owner `EXPO_PUBLIC_WEB_URL` and admin `NEXT_PUBLIC_FRONTEND_URL`. QR encodes `{PUBLIC_WEB_URL}/{phone}/card` (book-or-save chooser); microsite is `{PUBLIC_WEB_URL}/{phone}` |
| `LOG_LEVEL` | `info` | pino level |
| `DEFAULT_TIMEZONE` | `Asia/Kolkata` | fallback tenant tz |
| `DEFAULT_CURRENCY` | `INR` | fallback tenant currency |

### Database
| Var | Example |
|---|---|
| `DATABASE_URL` | `postgresql://user:pass@host:5432/tejotime?schema=public` |
| `DATABASE_POOL_URL` | `postgresql://...@pgbouncer:6432/tejotime` (pooled) |
| `DATABASE_MAX_CONNECTIONS` | `10` |

### Redis
| Var | Example |
|---|---|
| `REDIS_URL` | `rediss://:pass@host:6379` |
| `REDIS_TLS` | `true` |
| (optional split) `BULLMQ_REDIS_URL`, `SOCKET_REDIS_URL`, `RATELIMIT_REDIS_URL` | isolate workloads |

### Auth / security
| Var | Example | Notes |
|---|---|---|
| `JWT_ACCESS_SECRET` / `JWT_ACCESS_PRIVATE_KEY` | — | HS256 secret or RS256 key |
| `JWT_ACCESS_PUBLIC_KEY` | — | RS256 verify key |
| `JWT_ACCESS_TTL` | `900` | seconds (15 min) |
| `JWT_REFRESH_SECRET` | — | |
| `JWT_REFRESH_TTL` | `2592000` | 30 days |
| `JWT_KEY_ID` | `k1` | rotation `kid` |
| `PASSWORD_PEPPER` | — | peppers owner **and** admin password hashing (bcrypt). Admin login password is stored in the DB (`admins.password_hash`), not an env var. |
| `OTP_PEPPER` | — | OTP hashing |
| `OTP_TTL_SECONDS` | `300` | |
| `OTP_LENGTH` | `4` | matches `OTPInput` (default 4) |
| `OTP_MAX_ATTEMPTS` | `5` | |
| `TICKET_URL_HMAC_SECRET` | — | signed public ticket URLs |
| `ENCRYPTION_DATA_KEY` | — | encrypts customer names and phones; 32 bytes in base64, one per database, never changed ([customer-data-encryption.md](./customer-data-encryption.md)) |
| `CORS_ALLOWED_ORIGINS` | `https://tejotime.com,https://*.tejotime.com` | web origins |

### Plan / feature config
| Var | Example | Notes |
|---|---|---|
| ~~`FREE_PLAN_CUSTOMER_LIMIT`~~ | — | **Removed 2026-10-28.** No plan cuts the customer list, and a value still set is ignored ([customer-list-no-limit.md](./customer-list-no-limit.md)). |
| `PREMIUM_PRICE_PAISE` | `49900` | subscription price (₹499) — **confirm** |
| `TRIAL_DAYS` | `14` | free-trial length — **confirm** |
| `TWO_AWAY_THRESHOLD` | `2` | "text when N away" |
| `TICKET_ABANDON_HOURS` | `4` | stale-ticket cleanup |
| `APPT_REMINDER_OFFSETS` | `120,30` | minutes before start |
| `APPT_NO_SHOW_GRACE_MIN` | `15` | auto no-show grace |

### Object storage
| Var | Example |
|---|---|
| `S3_ENDPOINT` | `https://t3.storageapi.dev` (Railway Buckets) |
| `S3_REGION` | `auto` |
| `S3_BUCKET` | `tejotime-media` |
| `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY` | — |
| `S3_FORCE_PATH_STYLE` | `false` — `true` only for buckets that require path-style URLs |
| `S3_UPLOAD_URL_TTL` / `S3_DOWNLOAD_URL_TTL` | `600` / `3600` (seconds) |
| `UPLOAD_MAX_BYTES` | `5242880` |

The bucket is private, so there is no CDN/public base URL: stored image URLs point at
`{APP_BASE_URL}/media/{key}`, which redirects to a signed GET. See [10 — File Storage](./10-file-storage.md).

### SMS
| Var | Example | Notes |
|---|---|---|
| `SMS_PROVIDER` | `msg91` \| `twilio` | India-first |
| `MSG91_AUTH_KEY` / `TWILIO_ACCOUNT_SID` / `TWILIO_AUTH_TOKEN` | — | |
| `SMS_SENDER_ID` | `TEJOTM` | DLT-registered sender |
| `SMS_DLT_TEMPLATE_TWO_AWAY` / `_YOUR_TURN` / `_REMINDER` / `_OTP` | — | TRAI template ids |
| `SMS_WEBHOOK_SECRET` | — | verify DLR callbacks |

### Email
| Var | Example |
|---|---|
| `EMAIL_PROVIDER` | `ses` \| `postmark` \| `sendgrid` |
| `EMAIL_FROM` | `no-reply@tejotime.com` |
| `SES_REGION` / `POSTMARK_TOKEN` / `SENDGRID_API_KEY` | — |

### Payments
| Var | Example |
|---|---|
| `PAYMENT_PROVIDER` | `razorpay` \| `stripe` |
| `RAZORPAY_KEY_ID` / `RAZORPAY_KEY_SECRET` | — |
| `RAZORPAY_WEBHOOK_SECRET` | — |
| `STRIPE_SECRET_KEY` / `STRIPE_WEBHOOK_SECRET` | — |

### Chatbot — customer microsite ([customer-chatbot-v1](./customer-chatbot-v1.md))
| Var | Default | Notes |
|---|---|---|
| `CHATBOT_ENABLED` | `false` | Master switch: widget hidden **and** endpoint 404s while off |
| `CHATBOT_PROVIDER` | `none` | `none` \| `gemini` \| `groq` \| `openai` — `none` answers from FAQs/facts with no key |
| `CHATBOT_API_KEY` | — | Key for the chosen provider; server-side only, never `NEXT_PUBLIC_*` |
| `CHATBOT_MODEL` | — | Blank ⇒ `gemini-2.5-flash-lite` / `llama-3.1-8b-instant` / `gpt-4o-mini` |
| `CHATBOT_MAX_HISTORY` / `CHATBOT_MAX_MESSAGE_CHARS` / `CHATBOT_TIMEOUT_MS` | `8` / `500` / `8000` | Bounds on the stateless request; a slow model degrades to the FAQ answer |

### Store autofill from a link ([store-autofill-from-link](./store-autofill-from-link.md))
| Var | Default | Notes |
|---|---|---|
| `AUTOFILL_ENABLED` | `false` | Master switch: `POST /admin/store-import` answers 503 while off |
| `AUTOFILL_API_KEY` | — | A **Groq** key; server-side only, never `NEXT_PUBLIC_*`. Separate from `CHATBOT_API_KEY` on purpose. **MailCRM's AI reply classifier uses it too** (since 2026-12-11, [mailcrm §5D.1](./mailcrm.md#5d1-ai-reply-classification-aiprovidersts-aiclassifierts)); its switch is in MailCRM Settings, and `AUTOFILL_ENABLED` doesn't gate it |
| `AUTOFILL_MODEL` | `openai/gpt-oss-120b` | Any Groq chat model that supports JSON mode. Also the MailCRM reply classifier's model |
| `AUTOFILL_TIMEOUT_MS` | `20000` | Bounds the model call; the page fetch has its own 10s cap |

### MailCRM ([mailcrm](./mailcrm.md))
The platform owner's cold-email CRM in the admin panel. It sends through **Zoho Mail only**. It is
always on: there is no master switch, so every API process runs its jobs. These are all of its
variables (also in `backend/.env.example`). Engine tuning in later phases is code constants with
Quickly's defaults, not env. Its AI reply classifier has no variables of its own: it reads the Groq
`AUTOFILL_API_KEY` and `AUTOFILL_MODEL` above. Email verification takes its Mailtester Ninja key
from `MAILCRM_MAILTESTER_API_KEY` below, the same way (owner, 2026-12-11).

| Var | Default | Notes |
|---|---|---|
| `MAILCRM_MAILBOXES` | — | One line of JSON: each Zoho address, its **app password** and an optional sender name, e.g. `[{"email":"support@tejotime.com","name":"TejoTime","password":"<zoho app password>"}]` ([mailcrm §4.1](./mailcrm.md#41-mailboxes-from-env)). The only way to add a mailbox. A bad entry stops the boot |
| `MAILCRM_SMTP_HOST` / `_PORT` | `smtppro.zoho.in` / `465` | Zoho's SMTP server for the account's data centre (`zoho.in`, `zoho.com`, `zoho.eu`, …). 465 = SSL, 587 = STARTTLS |
| `MAILCRM_IMAP_HOST` / `_PORT` | `imappro.zoho.in` / `993` | Zoho's IMAP server, for replies and bounces (needs IMAP Access on in Zoho). A blank host = send only |
| `MAILCRM_TEST_TO` | — | Diverts **every** send to this address. Set it for any local run (backend/.env is the preprod DB) |
| `MAILCRM_PUBLIC_BASE_URL` | `APP_BASE_URL` | Base of every email's tracking links and unsubscribe page (Phase 3). There is no other tracking address: the Beacon relay and DNS setup, and with them `MAILCRM_TRACKING_CNAME_UI`, were removed on 2026-12-11 ([mailcrm §5E.3](./mailcrm.md#5e3-where-tracking-links-point-configts)) |
| `MAILCRM_PANEL_URL` | — | The admin panel's address, for the "View in MailCRM" links in notification e-mails (Phase 5). Blank = e-mails without links |
| `MAILCRM_TRUSTED_PROXIES` | blank | Proxies allowed to tell MailCRM a client's address: comma-separated IPs or CIDRs ([mailcrm §5E.4](./mailcrm.md#5e4-addresses-behind-proxies-client-ipts)). Opens, clicks, known IPs and the public MailCRM routes' rate limits then read `CF-Connecting-IP`, `True-Client-IP`, `X-Forwarded-For`, `X-Real-IP` or `Forwarded`, on connections from these addresses only. Blank: the address the whole API uses (`trust proxy 1`). Set it when more than one proxy sits in front, such as Cloudflare before the host. Entries that are not an IP or CIDR are ignored (Phase 7) |
| `MAILCRM_MAILTESTER_API_KEY` | blank | The **Mailtester Ninja** key for email verification ([mailcrm §5D.2](./mailcrm.md#5d2-email-verification-verificationts)), since 2026-12-11. Server-side only: no screen shows or stores it. Verification has no screen either, since later that day: it is switched on with `POST /admin/mailcrm/settings/email-verification` `{"enabled":true}`, which runs the connection test first. Blank = verification can't be switched on, and a campaign's Verify (API) answers 409. Restart the API after setting it |
| `MAILCRM_MAILTESTER_URL` | `https://happy.mailtester.ninja/ninja` | Tests only: points verification at a stand-in (`smoke-mailcrm-campaigns.mjs`) |
| `MAILCRM_MODE` | `production` | `development` opens the dev-only API routes: the time offset, simulated opens and clicks, and add-opens. It also allows loopback webhook and backup targets. Since 2026-12-11 the panel has no dev tools: Settings' Dev tab was removed (the routes stay), and the mode shows only in About |
| `MAILCRM_SMTP_ALLOW_PLAIN` | `false` | Tests only: SMTP without TLS on a port other than 465/587 |

### Observability
| Var | Example |
|---|---|
| `SENTRY_DSN` | — |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | — |
| `METRICS_ENABLED` | `true` |

### Rate limiting (overridable)
| Var | Example |
|---|---|
| `RL_OTP_PER_HOUR` | `5` |
| `RL_PUBLIC_JOIN_PER_HOUR` | `10` |
| `RL_LOGIN_PER_5MIN` | `10` |
| `CAPTCHA_PROVIDER` / `CAPTCHA_SECRET` | `turnstile` / — |

## 2. Frontend — Next.js (`frontend/.env.local`)

| Var | Example | Notes |
|---|---|---|
| `NEXT_PUBLIC_API_BASE_URL` | `https://api.tejotime.com/api/v1` | REST base |
| `NEXT_PUBLIC_SOCKET_URL` | `https://api.tejotime.com` | Socket.IO origin |
| `NEXT_PUBLIC_SITE_URL` | `https://www.tejotime.com` | canonical web URL |
| `NEXT_PUBLIC_CAPTCHA_SITE_KEY` | — | public microsite anti-abuse |
| `NEXT_PUBLIC_ADMIN_ORIGIN` | `https://admin.tejotime.com` | origin allowed to postMessage theme configs into `?preview=1` from the admin panel. Must also be declared as a build ARG (it is, in `frontend/Dockerfile`). |
| `NEXT_PUBLIC_OWNER_ORIGIN` | `https://business.tejotime.com` | origin allowed to postMessage theme configs into `?preview=1` from owner-web Settings → Profile Appearance. Preprod: `https://business-preprod.tejotime.com`. Local next-dev also allows `localhost:3002` / `127.0.0.1:3002`. Must be a build ARG in `frontend/Dockerfile`. |

## 2b. Admin — Next.js (`admin-panel/`)

| Var | Example | Notes |
|---|---|---|
| `BACKEND_API_BASE_URL` | `https://api.tejotime.com/api/v1` | server-side API |
| `NEXT_PUBLIC_FRONTEND_URL` | `https://www.tejotime.com` | customer host for store links, booking QR, and Appearance live preview. Keep identical to API `PUBLIC_WEB_URL` in prod. Unset in local `next dev` → Appearance preview defaults to `http://localhost:3000` so postMessage can reach a local frontend (prod rejects `localhost:3001`) |

## 2c. Owner portal — Next.js (`owner-web/`)

| Var | Example | Notes |
|---|---|---|
| `BACKEND_API_BASE_URL` | `https://api.tejotime.com/api/v1` | server-side API (browser never sees this; calls go through `/api/*` proxies) |
| `NEXT_PUBLIC_FRONTEND_URL` | `https://www.tejotime.com` | customer host for Appearance live preview. Same alignment as admin. Unset in local `next dev` → defaults to `http://localhost:3000` |

## 3. Mobile — Expo (`app/`)

| Var | Example | Notes |
|---|---|---|
| `EXPO_PUBLIC_API_BASE_URL` | `https://api.tejotime.com/api/v1` | REST base |
| `EXPO_PUBLIC_SOCKET_URL` | `https://api.tejotime.com` | Socket.IO |
| `EXPO_PUBLIC_WEB_URL` | `https://www.tejotime.com` | customer host; owner Booking QR encodes `{EXPO_PUBLIC_WEB_URL}/{phone}/card`. Keep identical to API `PUBLIC_WEB_URL` |
| `EXPO_PUBLIC_ENV` | `production` | |

Set via `app.json` → `extra` / EAS build profiles.

## 4. Handling rules

- **Required-on-boot:** `DATABASE_URL`, `REDIS_URL`, JWT secrets, `PUBLIC_WEB_URL`, storage creds, SMS creds (in prod). Validate & exit non-zero if absent.
- **QR host alignment:** `PUBLIC_WEB_URL` (API), `EXPO_PUBLIC_WEB_URL` (owner app), and `NEXT_PUBLIC_FRONTEND_URL` (admin + owner-web) must be the same customer origin (`https://www.tejotime.com` in prod; `https://preprod.tejotime.com` in preprod). Mismatched hosts produce QRs that open the wrong site or 404.
- **Secrets** (`*_SECRET`, `*_KEY`, `*_TOKEN`, `*_PEPPER`, `DATABASE_URL`) come from the secret manager / Railway dashboard, not committed `.env` files.
- Keep committed `*.example` files documenting every var with safe placeholders; never commit real `.env.local` / `.env.preprod` / `.env.prod`.
- **Data isolation:** preprod and production backends must not share `DATABASE_URL`. Store `is_active` is global to that database.
