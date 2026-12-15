# 12 — Rate Limiting & Abuse Prevention

Public microsite endpoints are the main abuse surface (unauthenticated queue-join, OTP send → SMS cost, enumeration). Owner endpoints need protection too but are authenticated.

> **As built:** the limiter is `express-rate-limit` with its **in-memory** store
> (`backend/src/middleware/rate-limit.ts`), fixed windows, one API instance; no Redis. The real
> limits are that file's `limiters`; the table in §2 is the original suggestion. The login rule
> actually running is §7.

## 1. Mechanism

- **Redis-backed** sliding-window / token-bucket limiter (e.g. `rate-limiter-flexible`), shared across all API instances.
- Keyed by the most specific stable identifier available: `businessId`, `userId`, verified `phone`, `ip`, or a composite.
- Responses on limit: `429 RATE_LIMITED` + `Retry-After` + `RateLimit-*` headers.
- Layer with an edge/WAF limiter (Cloudflare) for volumetric protection before traffic hits the app.

## 2. Limit classes

| Class | Endpoints | Key | Limit (suggested) |
|---|---|---|---|
| **Auth-login** | `POST /auth/login`, `POST /admin/auth/login` | ip + phone | 10 **wrong passwords** / 5 min (built: §7; no exponential lockout) |
| **OTP-request** | `.../otp/request` | phone + ip | 1 / 30s, 5 / hour, 10 / day per phone |
| **OTP-verify** | `.../otp/verify` | phone | 5 attempts / code, then invalidate |
| **Public-join/book** | `POST /public/.../queue`, `/appointments` | phone + ip (+ business) | 3 active tickets / phone / business; 10 / hour / ip |
| **Public-read** | `GET /public/businesses/:slug`, `/availability`, `/slots` | ip | 60 / min (cache-first; cheap) |
| **Ticket-poll** | `GET /public/tickets/:id` | ticket + ip | 30 / min (sockets preferred) |
| **Owner-read** | `GET` owner routes | userId | 300 / min |
| **Owner-write** | queue/appt/customer mutations | userId | 120 / min (bursty during rush is normal) |
| **Uploads-sign** | `POST /uploads/sign` | userId | 60 / hour |
| **Webhooks** | `/webhooks/*` | provider ip allow-list + signature | high; no user limit, signature-gated |
| **Public-chat** | `POST /public/businesses/:key/chat` | ip | 20 / hour — free text that may fan out to a metered LLM free tier; its own bucket so a chat burst cannot spend the join/booking allowance (`publicChat` in `middleware/rate-limit.ts`) |
| **Global per-IP** | all | ip | 600 / min safety net |

Values are starting points — tune from production metrics.

## 3. Endpoint-specific abuse controls

- **OTP / SMS cost control:** hard per-phone daily cap; escalate to CAPTCHA (hCaptcha/Turnstile) after threshold; block obvious VOIP/disposable ranges if fraud appears; honor DND.
- **Queue-join flooding:** cap concurrent *active* tickets per phone per business (e.g., 1–3). A phone can't hold 50 tokens. Require OTP verification when abuse detected.
- **Enumeration:** `NOT_FOUND` (not `403`) for cross-tenant ids; constant-time responses on auth/OTP; slug lookups rate-limited.
- **Booking abuse:** limit bookings per phone per day; expire unconfirmed holds.
- **Login brute force:** lockout + backoff + alert; optional device fingerprint.

## 4. Fairness & multi-tenant isolation

- Per-**business** quotas prevent one busy tenant from starving others on shared infra.
- Background SMS throughput throttled per provider account and per business.

## 5. Headers & client contract

```
RateLimit-Limit: 60
RateLimit-Remaining: 12
RateLimit-Reset: 34            # seconds
Retry-After: 34               # on 429 only
```
Clients (esp. the microsite poll and mobile retry logic) must honor `Retry-After` and prefer Socket.IO over polling to stay well under limits.

## 6. Exemptions

- Health checks, internal service-to-service (network-isolated), and signed webhooks bypass user limits (still WAF-protected).
- Platform admin has elevated limits, audited.

## 7. Login: only wrong passwords count (as built, client 2026-12-04)

**The rule:** **10 wrong passwords per 5 minutes per (IP, number)**. A sign-in that works never
uses up an attempt.

| Limiter | Limit | Key | On |
|---|---|---|---|
| `login` | 10 refused / 5 min | IP + the number's digits: `phone` (owner login) or `mobile` (admin login) | `POST /auth/login`, `POST /admin/auth/login`, `POST /admin/auth/verify-otp` |
| `loginIp` | 60 refused / 5 min | IP | `POST /auth/login` only, in front of `login`, so trying many numbers is not a way round it |

- **What counts:** only a **401**. Every login path answers 401 for a wrong password. It gives the
  same 401 for an unknown or deactivated number, so guessing numbers costs the same as guessing
  passwords.
- **What does not count:**
  - a sign-in that works (200);
  - a malformed body (400);
  - the right password on the wrong Owner/Staff tab (403);
  - OTP sign-in while it is switched off (403);
  - a server error (500);
  - the 429 itself.
- **After 10 refusals:** that number answers **429 `RATE_LIMITED`** ("Too many requests") with
  `Retry-After`, **right password included**, until 5 minutes after its first counted attempt.
  Other numbers are not affected.
- **The count lives in the API's memory.** Restarting the API clears it.

**Why (the bug behind "Too many requests" on the admin sign-in):**

- Every attempt counted, successful ones included.
- The admin form posts `mobile`, but the limiter read only `phone`, so every admin attempt had the
  key `<ip>:nophone`.
- The admin panel calls the API from its own server, so that IP is the same for every admin. All
  admins on the platform therefore shared **one bucket of 10**, which a few sign-ins used up.

**Still open:** owner-web and the admin panel are BFFs and do not pass the browser's IP on to the
API.
- The IP part of the key is their server's, so `loginIp` (60) is shared by everyone who signs in
  through owner-web. (`global` was too, until §8.)
- Passing the IP on needs the API to trust that header **only** from its own BFFs; otherwise anyone
  could fake an IP to get round the limits.

**Tests:**
- `backend/tests/unit/login-rate-limit.test.ts`: the real routers, limiters, login services and
  error handler, with the database stubbed.
- `backend/scripts/smoke-login-limit.mjs`: a running API and a seeded throwaway DB. Run it against a
  freshly started API, because the count is in memory.

## 8. General limits count only failed requests (as built, client 2026-12-04)

**The rule** (client: "don't rate limit a request that succeeds, only one that errors, like a token
error or a wrong password"). `global`, `ownerRead`, `ownerWrite`, `publicRead`, `wacrmRead`,
`wacrmWrite` and `wacrmPoll` use `countFailuresOnly` (`backend/src/middleware/rate-limit.ts`):
- **Counted:** a 4xx, the caller's error. That covers a bad or expired token (401), no permission
  (403), an unknown id or a wrong ticket / appointment / series key (404), a malformed request (400)
  and a refused change (409, 422).
- **Never counted:** a 2xx/3xx, and a 5xx (the API's fault, not the caller's).
- Once a key reaches its limit in failures, everything from it is refused (429) until its window
  ends, a request that would work included.

So a busy page that works is never throttled, while a token being guessed, ids being walked or a
client stuck re-sending a bad request still is. The login pair already counted only wrong passwords
(§7).

**Still counting every request**, because each success there costs money or reaches a real person:
- `publicWrite`: bookings, check-ins, and the phone lookups behind Check status and My appointments,
  which text customers or show who is booked;
- `inquiries`, `otp` and `consent`;
- `publicChat`, a metered LLM;
- `storeImport` and the autofill pair, billed Google and LLM calls;
- `whatsappTestSend` and `whatsappBatchCreate`;
- `wacrmSend`, `wacrmTemplateWrite` and `wacrmUpload`;
- `wacrmAiTry` (20/hr per admin), WACRM's "Try a message" for the AI auto-reply, a metered LLM call
  (2026-12-15, [docs/wacrm.md](wacrm.md) §6a).

**`global` is keyed per signed-in account.** It runs before any route, on every request, keyed by
`globalKey`:
- a request whose `Authorization: Bearer` token **verifies** as an owner access token or an admin
  token counts against that account (`access:<sub>` / `admin:<sub>`);
- anything else counts against its IP: no token, or one that is made up, wrongly signed, expired, or
  of another kind (refresh, customer). So a fake header is no way round the ceiling.

**Why.** The admin panel, owner-web and the store pages (`www`) run on one host (one address for
`api`, `admin`, `business` and `www`), and they call the API from that host for their users. Counted
per IP and on every request, all of that was ONE bucket of 600 a minute. Past it, the platform
owner's `/admin/me` got a 429. The admin panel read the failed role as "not the owner": WACRM answered
a 404, and the sidebar lost Team, Billing, Inquiries and WACRM until the minute ended. The figures on
the page still showed, because they are cached for 1–5 minutes and the role is read fresh. The store
pages' own reads (`publicRead`, 60 a minute) shared that address too. Now a request that works uses up
nothing.

The admin panel no longer turns a failed role read into "not the owner". `getMe`
(`admin-panel/src/lib/server-api.ts`) falls back to the answer the same session last got, up to
10 minutes old. A 401 still goes to /login, and every API call checks the role again anyway.

**Tests:**
- `backend/tests/unit/global-rate-limit.test.ts`: the real limiters, every request from one address.
  It checks that:
  - successes are never limited;
  - 401s and 404s are;
  - 5xx never count;
  - one account's failures don't block the platform owner;
  - a made-up, wrongly signed, expired or refresh token counts against the address;
  - `publicRead` follows the same rule.
- `backend/scripts/smoke-global-limit.mjs`: a running API and a migrated throwaway DB.
  - It sends 700 working requests, signed out and as the owner, and none is refused.
  - Then 600 refused tokens, and the address is blocked.
  - The owner's `/admin/me` still answers from that address.
  - Run it against a freshly started API.
