# API reference

Express 4, TypeScript. Versioned prefix **`/api/v1`** (`config/constants.ts` `API_PREFIX`).
107 endpoints across 16 routers, as last counted. Since then WACRM, the admin panel's WhatsApp CRM
(2026-12-02), adds 72 more under `/admin/wacrm`, and its Campaigns (2026-12-11) another 16, all listed
in [docs/wacrm.md](../../docs/wacrm.md) §12.

Unversioned and outside auth: `GET /healthz`, `GET /readyz`, `GET /media/*`.

---

## 1. Conventions

Every authenticated route composes the same chain:

```
authenticate → limiters.<bucket> → requirePermission(module, level)
  → validate({ body, query, params })
  → [requireOwnRow('queue_entry'|'appointment')]
  → asyncHandler(handler)
```

- **`business_id` is never accepted from the client** — it comes from the token.
- Every request part is validated with zod via `validate(...)`.
- Money crosses the wire as `{ amount, currency }` with `amount` in **paise**.

### Error envelope

One shape for every failure (`domain/errors.ts` + `middleware/error-handler.ts`):

```json
{ "error": { "code": "NOT_FOUND", "message": "...", "requestId": "...", "details": {} } }
```

| Factory | Status |
|---|---|
| `validation` | 400 |
| `unauthenticated` / `invalidCredentials` / `tokenExpired` | 401 |
| `planLimit` | **402** |
| `forbidden` | 403 |
| `notFound` | 404 |
| `conflict` | 409 |
| `gone` | 410 |
| `invalidState` | 422 |
| `rateLimited` | 429 |
| `internal` | 500 |

The handler also translates **`ZodError`** → 400 with per-field `details`, and **`TEJO:<CODE>`**
plpgsql errors → their mapping (`NOT_FOUND`→404, `INVALID_STATE`→422, `SEAT_BUSY`→409,
`ALREADY_CHECKED_IN`→409).

In production, 500 messages are replaced with a generic `"Internal error"`; the real message is
logged with the same `requestId` returned to the caller.

### Rate limit buckets

In-memory, single-instance only (`middleware/rate-limit.ts`):

| Bucket | Limit |
|---|---|
| `global` | 600/min |
| `ownerRead` | 300/min (per user) |
| `ownerWrite` | 120/min (per user) |
| `publicRead` | 60/min |
| `publicWrite` | 20/hr |
| `inquiries` | 8/hr |
| `publicChat` | 20/hr — microsite help chat; own bucket because free text may fan out to a metered LLM free tier |
| `otp` | 5/hr |
| `login` | 10 **wrong passwords** per 5 min keyed on **(IP, number)** — `phone` (owner login) or `mobile` (admin login, verify-otp). Only a 401 counts: a sign-in that works, a 400, a 403 and a 500 never use one up (2026-12-04). After 10, the number is blocked, right password included, until its window ends |
| `loginIp` | 60 **wrong passwords** per 5 min per IP, owner login only — layered in front of `login` so rotating the phone isn't a bypass |
| `whatsappTestSend` / `whatsappBatchCreate` | 20/hr / 30/hr per admin — WhatsApp Messaging's test send and batch create; WACRM's broadcast send, draft send and retry share `whatsappBatchCreate` |
| `wacrmRead` / `wacrmWrite` | 600/min / 120/min per admin — WACRM reads and writes |
| `wacrmPoll` | 120/min per admin — WACRM's `GET /events` and presence beat, apart so a busy page never starves live updates |
| `wacrmSend` | 60/min per admin — WACRM inbox sends and reactions (billed Meta messages) |
| `wacrmTemplateWrite` / `wacrmUpload` | 30/hr / 120/hr per admin — Meta template sync/create/edit/delete; attachment upload signing |
| `wacrmAiTry` | 20/hr per admin, every request counts — WACRM's `POST /auto-reply/try` ("Try a message" for the AI auto-reply, one Groq call each; 2026-12-15) |

The `(IP, phone)` key exists so colleagues on one shop Wi-Fi cannot lock each other out.

---

## 2. Authentication

Five JWT types (`modules/auth/token.service.ts`):

| Token | Secret | TTL | `typ` | Claims |
|---|---|---|---|---|
| Owner access | `JWT_ACCESS_SECRET` | 900s | `access` | `sub`, `bid`, `role`, `plan`, `sid`, `sup` |
| Owner refresh | `JWT_REFRESH_SECRET` | 30d | `refresh` | `sub`, `jti` — **rotating**, `jti` stored as sha256 in `auth_session` |
| Admin | `JWT_ACCESS_SECRET` | 12h | `admin` | `sub` (admin mobile) |
| Customer | `CUSTOMER_TOKEN_SECRET` | 30m | `customer` | `phone`, `bid` |
| Socket ticket | `JWT_ACCESS_SECRET` | 60s | `socket` | `sub`, `bid`, `role`, `sid`: opens the `/owner` socket only (owner-web) |

Admin tokens share the owner secret; only the `typ` discriminator stops `authenticate` from
accepting one. Plus `TICKET_URL_HMAC_SECRET` → `ticketKey(ticketId)`, an unguessable HMAC used for
anonymous public ticket access and the `/customer` socket handshake.

Passwords: `bcrypt.hash(password + PASSWORD_PEPPER, 10)`. **`PASSWORD_PEPPER` must match the value
used when the DB was seeded** — changing it breaks every owner and admin login.

Login nuances:
- Owner login is **phone + password**. The `accountType` (`owner`/`staff`) guard rail is checked
  only *after* the password verifies, so it cannot leak which numbers are owners.
- `findLoginByPhone` tolerates a missing country code on either side (two historical writers stored
  bare national numbers). A match must be **unique** or it is treated as no match.
- Refresh **rotates** and re-reads role / seat / super-owner from the DB, so a permission change
  takes effect within one access-token lifetime.

---

## 3. Endpoint catalogue

Legend: `perm=module:level` is `requirePermission`; `ownRow` is row-level scoping for staff logins.

### `/auth` (6)

| Method | Path | Guards |
|---|---|---|
| POST | `/login` | `loginIp` + `login` |
| POST | `/refresh` | — (rotates the refresh token) |
| POST | `/logout` | — |
| GET | `/me` | returns the **resolved** permission map |
| POST | `/password` | `ownerWrite` |
| POST | `/socket-ticket` | `ownerRead`; returns `{ ticket, expiresIn: 60 }`, built from the caller token only |

`/auth/me` returns the same `effectiveAccess` the route guards use, so the UI cannot drift from
the API.

### `/queue` (10)

| Method | Path | Guards |
|---|---|---|
| GET | `/` | `perm=queue:view` |
| POST | `/` | `perm=queue:manage` |
| GET | `/:id` | `perm=queue:view`, `ownRow` |
| POST | `/:id/start` | `perm=queue:manage`, `ownRow` |
| POST | `/:id/checkout` | `perm=queue:manage`, `ownRow` |
| POST | `/:id/no-show` | `perm=queue:manage`, `ownRow` |
| POST | `/:id/reassign` | `perm=queue:manage`, `ownRow` |
| POST | `/:id/extend` | `perm=queue:manage`, `ownRow` |
| POST | `/:id/remove-extra` | `perm=queue:manage`, `ownRow` |
| POST | `/:id/move` | `perm=queue:manage`, `ownRow` |
| DELETE | `/:id` | `perm=queue:manage`, `ownRow` |

`GET /:id` returns the checkout sheet's billing: `serviceName` (the booked service on its own;
the card's `service` carries every add-on), `extras[].priceRequired` (0040: a booked no-price service
stored at a placeholder 0 — it also forces `amountRequired`), `serviceAmount`, `servicePriceType`,
`serviceMaxAmount`, `extrasAmount`, `extras[]`, `amountRequired`, and `suggestedAmount` — which
is **null** whenever `amountRequired` is true (a range-priced or unpriced service). `POST
/:id/checkout` then requires `amountPaise` for those and answers **422 `AMOUNT_REQUIRED`**
without it; a fixed-price service still checks out on an empty body. See `business-logic.md`.

`POST /:id/extend` takes `{ label, minutes, pricePaise? }`. The owner's `pricePaise` wins; it is
optional only for app builds already in the field, which get the `SERVICE_EXTRAS` default. A label
already on the visit (any case) → **409 `ALREADY_ADDED`** (0039). `POST /:id/remove-extra`
`{ label }` takes an add-on back off (404 if none has that label, 422 if not in service). See
[docs/checkout-add-ons.md](../../docs/checkout-add-ons.md).

A staff login's own seat **overrides** any `staffId` in the query, so the whole-shop view is not
one query string away. Walk-ins added by a staff login are forced onto that login's own chair
(`'auto'` would let the engine seat them in someone else's lane).

### `/appointments` (21)

| Method | Path | Guards |
|---|---|---|
| GET | `/` | `perm=appointments:view` |
| POST | `/` | `perm=appointments:manage` — an owner books a customer ("Due to come back" → Book, and Appointments "+" → Book appointment): `{customerId \| customerName+customerPhone (the phone REQUIRED and valid without customerId, else 400), serviceIds[] (legacy serviceId), staffId?: uuid \| 'any', slotStart (legacy scheduledStartAt), notes?, visitorType?: 'mr'\|'patient'}`; a known phone is that customer. Same `isBookable` as public booking under the `appt:` lock, today…today+60; 409 `SLOT_UNAVAILABLE`; staff → own chair only (403); `source='owner'`, `sms_opt_in` false; clears the customer's `customer_followup` |
| GET | `/slots?date&serviceIds&staffId` | `perm=appointments:manage` — free times for that new booking (length = the services' sum) + `today`/`lastDay` |
| GET | `/series` | `perm=appointments:view`; `?status=open\|active\|paused\|ended\|cancelled\|all` (default open); staff → own chair |
| GET | `/series/issues` | `perm=appointments:view`; Needs attention; staff → own chair |
| POST | `/series/issues/:issueId/resolve` | `perm=appointments:manage` |
| GET | `/series/:id` | `perm=appointments:view`, `ownRow(appointment_series)` → `{ series, visits, issues, laterDates }` |
| POST | `/series/:id/pause` · `/resume` · `/cancel` | `perm=appointments:manage`, `ownRow`; resume takes `{ staffId?: uuid \| 'any' }` |
| GET | `/:id` | `perm=appointments:view`, `ownRow` |
| POST | `/:id/check-in` | `perm=appointments:manage`, `ownRow` — puts the customer on the **booked** stylist when still active, else the soonest seat |
| POST | `/:id/cancel` | `perm=appointments:manage`, `ownRow` |
| POST | `/:id/skip` | `perm=appointments:manage`, `ownRow` — series visits only (one-off → 400) |
| GET | `/:id/slots?date&staffId` | `perm=appointments:manage`, `ownRow` — times to move this booking to (today…today+60) |
| POST | `/:id/reschedule` | `perm=appointments:manage`, `ownRow` — `{slotStart, staffId?}`; any booking; a staff login may not move it to another chair (403) |
| GET | `/series/:id/slots?date&staffId&fromDate?` | `perm=appointments:manage`, `ownRow(appointment_series)` |
| POST | `/series/:id/preview-change` · PATCH `/series/:id` | `perm=appointments:manage`, `ownRow` — `{fromDate, slotStart?, staffId?, resolutions?}`; 409 `CHANGE_CONFLICTS` names dates needing a choice |
| POST | `/series/issues/:issueId/book` | `perm=appointments:manage` — Book another time; seat-scoped in the service |
| POST | `/:id/no-show` | `perm=appointments:manage`, `ownRow`; 2 in a row pause the visit's series |

The `/series…` and `/slots` routes are registered **before** `/:id` — `:id`'s UUID check would 400
on the word "series" or "slots". The appointment DTO carries `seriesId`, `occurrenceDate`, `cancelReason`. Recurring
appointments: [docs/recurring-appointments.md](../../docs/recurring-appointments.md).

### `/customers` (8)

`GET /` · `GET /:id` · `GET /:id/visits` (`perm=customers:view`) — `POST /` · `PATCH /:id`
(`perm=customers:manage`).

"Due to come back" ([docs/customer-due-list.md](../../docs/customer-due-list.md)), registered
**before** `/:id`:
- `GET /due` (`perm=customers:view`; staff → customers whose last visit was in their chair) returns
  `{ today, callBackRange, counts, data, hidden }`.
- `PUT /:id/followup` (`perm=customers:manage`) takes `{outcome: 'no_answer'}`,
  `{outcome: 'call_later', callBackOn}` (tomorrow…today+60, otherwise 400) or
  `{outcome: 'not_interested'}`. A customer with no visits gives 422; another chair's customer gives
  404 for staff. It emits `customer:followup`.
- `DELETE /:id/followup` undoes it, and is idempotent.

`GET /` returns the newest `limit` customers (default 100, max 200) on **every** plan. The free
plan's cut to 2 was removed on 2026-10-28. `meta.lockedCount` is kept but always 0, and `plan` is
kept, because shipped app builds read both
([docs/customer-list-no-limit.md](../../docs/customer-list-no-limit.md)).

### `/business` (6)

`GET /` · `GET /qr` (`perm=profile:view`) — `PATCH /` · `PUT /gallery` · `PUT /amenities`
(`perm=profile:manage`) — `PUT /hours` (`perm=hours:manage`). `PATCH /` accepts
`recurringEnabled` (owner/co-owner only, like the other public-face fields). There is no Tips switch
([docs/checkout-tips.md](../../docs/checkout-tips.md)); `tipEnabled` is a 400.

**Tips (0046):** `POST /queue/:id/checkout` takes an optional `tipPaise` (beside `amountPaise`, the
bill; 400 if negative, fractional or over 100,000,000), `GET /queue/:id` carries no tip flag (the Tip row is always there),
`POST /card-payments` takes `tipPaise` (the part of `amountPaise` that is the tip; > amount → 400),
and `GET /commission/summary` / `/visits` return `tips` / `tip`.

### `/services` (4) and `/staff` (4)

`GET /` (`ownerRead`, no module permission) — `POST /` · `PATCH /:id` · `DELETE /:id`
(`perm=services:manage` / `perm=staff:manage`).

**Service pricing** crosses as a triple, all paise: `priceType` (`'fixed' | 'range' | 'unset'`),
`priceAmount` (the fixed price, or the range floor, `>= 1`; **optional and ignored for `unset`**,
which is stored as `0`) and `priceMaxAmount` (the ceiling — required for a range, refused on a
fixed price). The three move **together**: a `PATCH` that sends one without `priceType` (and, for
a priced mode, `priceAmount`) is a 400, so a service switched back from a range cannot keep a
ceiling the check constraint would reject. `unset` means "no price" — the microsite shows none.

The DTO mirrors that with `price` (fixed amount, or range minimum), `priceType` and `priceMax`
(null unless a range). See `database.md` and `business-logic.md`.

Pictures, stylists and services are optional everywhere: `POST /admin/businesses` and
`PUT /admin/businesses/:id` default `services` and `staff` to `[]`, a service's `priceRupees` may be
omitted for `unset`, and `POST /queue` (walk-in) needs no service for any category. See
[docs/optional-store-data.md](../../docs/optional-store-data.md).

### `/users` (8) — team logins

`GET /modules` · `GET /` · `GET /:id` — `POST /` · `PATCH /:id` · `PUT /:id/permissions` ·
`POST /:id/password` · `DELETE /:id`.

Gated by the `team` module, which is **not grantable** — see `business-logic.md`.

### `/dashboard` (2), `/notifications` (2), `/subscription` (3), `/uploads` (1)

`GET /dashboard/summary` · `GET /dashboard/by-staff` (`perm=dashboard:view`). Both take
`?range=today|week|month|custom&from=&to=` (`lib/report-window.ts`: store-local days, weeks start
Monday, custom ≤ 366 days, half-open windows) and return `from`, `to`, `today`. `/by-staff` keeps a
stylist removed mid-period who has work in it (`isActive: false`).
`GET /notifications` · `POST /notifications/read` (`perm=notifications:view`).
`GET /subscription` (`perm=billing:view`) · `POST /upgrade` · `POST /cancel`
(`perm=billing:manage`).
`POST /uploads/sign` (`ownerWrite`).

### `/commission` (5) — staff commission

Every visit at the latest rate whose start instant is at or before checkout — see
[docs/staff-commission.md](../../docs/staff-commission.md).

| Method | Path | Guards |
|---|---|---|
| GET | `/summary` | `perm=commission:view` (every role; not grantable); a staff login gets only its own chair (`scope: 'self'`) |
| GET | `/visits` | `perm=commission:view`; owner must pass `staffId`; staff: own chair only (other → 403) |
| GET | `/rates` | `perm=commission:manage` |
| PUT | `/rates/:staffId` | owner **role** + `perm=commission:manage`; `{ rateBp, effectiveFrom? }` (`effectiveFrom` is a store-local day); today or omitted starts at `now()` as a new row; a future day starts at store midnight and replaces that instant; past day → 409 `COMMISSION_RATE_LOCKED` |
| DELETE | `/rates/:staffId/:effectiveFrom` | owner role + `perm=commission:manage`; `effectiveFrom` is the UTC instant; only a future instant; a started rate → 409 |

### `/card-payments` (8) — PayPal reader, MAIN OWNER ONLY

All routes are `requireSuperOwner` (a co-owner or staff gets 403). Full rules:
[docs/card-payments-paypal.md](../../docs/card-payments-paypal.md).

| Method | Path | Does |
|---|---|---|
| GET / PUT | `/settings` | card charging on/off `{ enabled, paypalOrgRef? }` |
| POST | `/disconnect` | the app's "Sign out of PayPal": off **and** `paypal_org_ref` cleared, so another PayPal account can connect; 409 `CARD_PAYMENT_IN_PROGRESS` while any charge is pending; under the `card_payment_start` lock |
| GET | `/` | attempts, `?status=&needsReview=&limit=` |
| POST | `/` | `{ queueEntryId, amountPaise > 0 }` → pending row (the reader reference); `resumed` if one was in flight; 409 `CARD_PAYMENTS_OFF` |
| POST | `/:id/complete` | the reader approved → paid + visit completed (returns the board); idempotent; never refused — `needs_review` instead |
| POST | `/:id/fail` | `{ reason }`, pending only |
| POST | `/:id/refund` | `{ refundReference? }` → refunded; visit leaves revenue/commission/customer spend; idempotent |

`POST /queue/:id/checkout` also takes `paymentMethod`:
- 400 for a method the store's currency does not offer;
- 403 `CARD_OWNER_ONLY` for Card from anyone but the main owner while card charging is on;
- 409 `CARD_PAYMENT_IN_PROGRESS` while a card charge is in flight.

`GET /queue/:id` adds `cardPaymentsEnabled`, `cardAllowed` (for the caller) and
`pendingCardPayment`.

### `/public` (18) — no auth

| Method | Path | Bucket |
|---|---|---|
| GET | `/businesses/:slug` | `publicRead` — microsite DTO. Since 2026-10-05: `+city` (the page shows it when `area` is blank), `+galleryHeading` (null = default for the store type), `−statValue/statLabel` |
| GET | `/businesses/:slug/vcard` | `publicRead` — locality is the city |
| GET | `/businesses/by-phone/:phone` | `publicRead` |
| GET | `/businesses/by-phone/:phone/review-link` | `publicRead` — `{url}` or 404; `no-store`. Read by the review-SMS short link `www.tejotime.com/<phone>/r` |
| GET | `/businesses/:slug/availability` | `publicRead` |
| GET | `/businesses/:slug/staff` | `publicRead` |
| GET | `/businesses/:slug/slots` | `publicRead` |
| POST | `/businesses/:slug/queue` | `publicWrite` |
| POST | `/businesses/:slug/appointments` | `publicWrite` — re-checks the slot under a per-store lock; not offered by `/slots` → **409 `SLOT_UNAVAILABLE`**; stylist not active at this store → 400 |

Join and book accept optional `smsOptIn` (boolean, default `false`). Missing/false never
dispatches Twilio or WhatsApp; see [docs/sms-opt-in-a2p.md](../../docs/sms-opt-in-a2p.md). A +91
customer's messages go on WhatsApp instead of SMS ([docs/whatsapp-india.md](../../docs/whatsapp-india.md)).
| POST | `/businesses/:slug/track` | `publicWrite` — position only: no `socket.ticketKey`, no `customerName` |
| POST | `/businesses/:slug/appointments/lookup` | `publicWrite` — `{phone}` must start with `+` (else 400); upcoming bookings **with** `appointmentKey` (only where `canChange`) + `series[{seriesId, manageToken, status}]` (active/paused) — client decision 2026-10-05 |
| GET | `/appointments/:appointmentId` | `publicRead` — needs header `X-Appointment-Key`; wrong/missing key → 404 |
| GET | `/appointments/:appointmentId/slots` | `publicRead` — `X-Appointment-Key`; `?date&staffId`; `lastDay` = today+20 |
| POST | `/appointments/:appointmentId/reschedule` | `publicWrite` — body `{key, slotStart, staffId?}`; beyond today+20 / taken → 409 `SLOT_UNAVAILABLE`; started/checked-in → 422 |
| POST | `/appointments/:appointmentId/cancel` | `publicWrite` — body `{key}`; past/checked-in/cancelled → 422 |
| POST | `/businesses/:key/chat` | `publicChat` |
| POST | `/chat` | `publicChat` |
| GET | `/chat/status` | `publicRead` |
| POST | `/inquiries` | `inquiries` |
| GET | `/tickets/:ticketId` | `publicRead` |
| DELETE | `/tickets/:ticketId` | `publicWrite` — needs header `X-Ticket-Key`; missing/wrong → 404 |
| POST | `/businesses/:slug/series-preview` | `publicRead` (read-only) — `{serviceIds, preferredStaffId, slotStart, repeat}` → the first 6 dates, each `ok\|later\|closed\|taken\|outside_hours` |
| GET | `/series` | `publicRead` — header `X-Series-Token`; missing/wrong → 404 |
| POST | `/series/visits/:appointmentId/skip` | `publicWrite` — header `X-Series-Token` |
| POST | `/series/cancel` | `publicWrite` — header `X-Series-Token`; already cancelled → 422 |
| GET | `/series/slots?date&staffId&appointmentId?\|fromDate?` | `publicRead` — token; customer range today…today+20 |
| POST | `/series/visits/:appointmentId/reschedule` | `publicWrite` — token; only the token's series |
| POST | `/series/preview-change` | `publicRead` — token |
| POST | `/series/change` | `publicWrite` — token; 409 `CHANGE_CONFLICTS` |

**Recurring appointments.** `POST /businesses/:slug/appointments` takes an optional
`repeat: { everyDays 7–90, end: {type:'never'} | {type:'count', count 2–26} | {type:'until', date} }`
and then also answers `series: { seriesId, manageToken, everyDays, startTime, visits[], skipped[] }`.
409 `SERIES_EXISTS` (one open series per phone per store — checked before anything is written),
409 `RECURRING_DISABLED` (store switch off), 400 for a rule `lib/recurrence.ts` `ruleProblem`
refuses. The microsite payload has `recurringEnabled`; lookups carry `repeats`. The manage token is
the customer's link (`/{phone}/v#token`) — 16 random url-safe chars, header-only, never in a URL a
server sees. See [docs/recurring-appointments.md](../../docs/recurring-appointments.md).

Leaving a ticket and the `/customer` ticket room authenticate with the HMAC `ticketKey` (returned
only by the join that created the ticket — never by `/track` or a duplicate join); reading a ticket
by id (`GET /tickets/:id`) stays open (position only, no personal data).

`/slots` and booking share one rule, `lib/booking-slots.ts` `computeSlots`: overlap-aware capacity
(active stylists; a named stylist can't overlap itself; stylist-less bookings use a unit), store
hours, future only, within `BOOKING_WINDOW_DAYS` (14). `preferredStaffId` is `'any'` or a UUID
(malformed → 400). See [docs/customer-chatbot-booking.md](../../docs/customer-chatbot-booking.md).

Booking returns `appointmentKey`, which is `ticketKey("appt:" + id)`. It is the only thing that
reads, moves or cancels an appointment publicly.
- **Since 2026-10-05** the phone lookup returns the key as well (client decision), so the phone
  number alone manages a booking from any device.
- **Fences:** only a `+<cc>` number is accepted, keys are given only for bookings that can still
  change, and no customer details come back.
- See [docs/customer-my-appointments.md](../../docs/customer-my-appointments.md).

`/chat` is the **marketing landing page's** bot (no business context — it answers about the
product from a fixed fact sheet), and `/chat/status` just reports the flag so that statically
rendered page can decide whether to show the launcher.

`/businesses/:key/chat` takes a slug **or** the digits-only phone, answers `404 CHATBOT_DISABLED`
while `CHATBOT_ENABLED=false`, and never mutates — it answers from FAQs/page facts (or a free
Gemini/Groq model behind `CHATBOT_PROVIDER`) and only *suggests* the page's buttons. See
[docs/customer-chatbot-v1.md](../../docs/customer-chatbot-v1.md).

> Public writes are **not idempotent** — the `idempotency_key` table exists but no middleware
> uses it. A double-tapped "join queue" creates two entries.

### `/admin` (26) — separate admin JWT

Auth: `POST /auth/request-otp` · `POST /auth/verify-otp` · `POST /auth/login`.
Platform: `GET /me` · `GET /lookups` · `GET /analytics/overview` · `GET /inquiries` ·
`POST /uploads/sign` · `POST /store-import` (read a web page and propose store-form values;
read-only, SSRF-guarded, 10/hour/admin, 503 unless `AUTOFILL_ENABLED` — see
[docs/store-autofill-from-link.md](../../docs/store-autofill-from-link.md)).
Create-store drafts (private to the calling admin, owner or employee; another admin's draft is a
**404**): `GET /store-drafts` (`{ data: [...] }`, no form blobs) · `GET /store-drafts/:id` ·
`POST /store-drafts` (201; 409 `DRAFT_LIMIT` past 50) · `PUT /store-drafts/:id` (autosave) ·
`DELETE /store-drafts/:id` (204, idempotent). The body is `{ data }`, deliberately **not** validated
against the store schema (a draft is incomplete by definition), capped at 256 KB, and the owner
password is stripped server-side — see [docs/admin-store-drafts.md](../../docs/admin-store-drafts.md).
Admin management: `GET /admins` · `POST /admins` · `PATCH /admins/:id`.
Stores: `GET /businesses` · `GET /businesses/:id` · `POST /businesses` · `PUT /businesses/:id` ·
`POST /businesses/:id/owner/password` · `GET /businesses/:id/analytics` ·
`GET /businesses/:id/visits` (rows carry `rateBp` + `commission`, never the customer) ·
`GET /businesses/:id/commission` (read-only commission by stylist) ·
staff on `POST` / `PUT /businesses` may carry optional `rateBp` (basis points; null = no rate; a change starts at `now()`; clearing a started rate is 400).

**No admin endpoint returns a customer's name or phone** (2026-12-08): `/businesses/:id/customers`,
`…/customers/:customerId/visits` and `/businesses/:id/appointments` were removed, and `/analytics/overview`
gained `newCustomersByMonth` (`[{ month: "2026-12", count }]`) for the dashboard chart
([docs/admin-customer-data.md](../../docs/admin-customer-data.md)).

**A store's phone number is write-once.** It is the microsite address (`/{phone_full}`) and is
baked into every printed QR code, so `PUT /businesses/:id` with a number different from the stored
one is **409 `PHONE_LOCKED`** (a legacy store with no number may still set one). The admin form
disables the field in edit mode; owner-web and the app already showed it read-only.

**The nine homepage demo stores can't be disabled** (`backend/src/domain/demo-stores.ts`):
`PUT /businesses/:id` with `isActive: false` for one is **409 `DEMO_STORE_ALWAYS_ON`**, checked
before the body is validated. `GET /businesses` rows and `GET /businesses/:id` carry `isDemo` and
`demoIndustry` (the homepage card, e.g. "Hair salons", shown instead of the shared category);
`/analytics/overview` and `GET /admins` (`storesCount`) leave those stores out.
See [docs/demo-stores.md](../../docs/demo-stores.md).

**WhatsApp Messaging** (`/admin/whatsapp/*`, [docs/whatsapp-marketing.md](../../docs/whatsapp-marketing.md)):
**owner-only**: `requireOwner` is mounted on the whole sub-router, so an employee gets **403**
everywhere.
- Templates: `GET /templates` (from `config/whatsapp-templates.ts`, with sample previews and the
  server's sending state) · `GET /templates/:name/preview?businessId=`.
- Stores and sends: `GET /stores?<filters>` · `POST /audience` · `POST /test` (to the admin's own
  mobile, 20/h) · `POST /batches` (201, 30/h, idempotent on `requestId`).
- History: `GET /batches` · `GET /batches/:id` · `GET /batches/:id/messages` ·
  `POST /batches/:id/cancel`.
- Failures: `GET /failed` · `GET /failed/count` · `POST /failed/retry`.
- One store: `GET /businesses/:id/messages` · `PUT /stores/:id/invalid` ·
  `PUT /stores/:id/whatsapp-phone`.
- `selection` is `{ mode: 'all', excludeIds }` (every store matching `filters`, re-run on the
  server) or `{ mode: 'ids', ids }`.
- 409 `WHATSAPP_DISABLED` / `EMPTY_AUDIENCE` / `TOO_MANY_STORES`; 422 `WHATSAPP_SEND_FAILED`
  (a refused test send).
- **WACRM broadcasts in WhatsApp Messaging** (0048):
  - `GET /batches` also lists WACRM broadcasts: rows carry `source` (`messaging` | `wacrm`) and
    `name`, and drafts and scheduled broadcasts are left out.
  - Since 0058 it lists WACRM campaign sends too: `source` `wacrm_campaign`, `name`
    "<campaign> · Batch N", and `campaignId`. `POST /batches/:id/cancel` refuses one with 409
    `CAMPAIGN_SEND`; it is paused or cancelled from the campaign
    ([docs/wacrm.md](../../docs/wacrm.md) §8a).
  - The Failed endpoints (`/failed`, `/failed/count`, `/failed/retry`) see `source='messaging'` only.
    A WACRM failure is retried from WACRM, which can render its own templates.

**WACRM** (`/admin/wacrm/*`, 72 routes, [docs/wacrm.md](../../docs/wacrm.md) §12) is the WhatsApp CRM
in the admin panel.
- **Access:** **owner-only** (`requireOwner` on the whole sub-router, mounted in `admin.routes.ts`),
  with every bucket keyed per admin.
- **Areas:** session (`/me`, `/health`, `/members`, `/settings`), live updates (`/events`,
  `/presence`), dashboard, contacts (**the stores, read-only**; a demo store is 404), tags / custom
  fields / notes / quick replies, inbox (`/conversations…`, whose store messages carry the AI auto-reply's `ai_kind` / `ai_outcome` since 0062; `/send`, `/react`, `/notifications`, which also carry `store_interested`),
  media (`/uploads/sign`, `/media/*`, `/media/meta/:mediaId`), pipelines / stages / deals,
  broadcasts, Meta templates, and **campaigns** (`/campaigns…`, 2026-12-11, §8a there: batches of N
  sent one at a time within `WHATSAPP_DAILY_CAP`, each at its own date and time or by hand, set on
  create (`schedule`) and edited with `PATCH /campaigns/:id/schedule` (0059), plus pause, resume,
  cancel and retry; `PATCH /campaigns/:id` takes the name only).
- **Responses use the CRM's snake_case row shapes.** This is the one exception to the API's
  camelCase DTOs, so the ported screens run unchanged.
- **Errors** are the normal envelope. The admin panel's BFF reshapes them into the CRM's
  `{ error: "<message>", code }`.
- **Notable codes:**
  - 409 `TEMPLATE_PROTECTED` (a template TejoTime itself sends);
  - 409 `BROADCAST_SENT` (a sent broadcast is never deleted);
  - 409 `AUDIENCE_TOO_LARGE` (over 5,000 stores);
  - 409 `STAGE_HAS_DEALS`;
  - Campaigns: 409 `DAILY_LIMIT` (`details`: `remaining`, `needed`, `cap`), `NO_NEXT_BATCH`,
    `NOTHING_TO_SEND` (names the batch; any batch may be sent since 2026-12-14, so `NOT_NEXT_BATCH` is gone), `NOTHING_TO_RETRY`, `CAMPAIGN_PAUSED`,
    `CAMPAIGN_CANCELLED`, `CAMPAIGN_NOT_PAUSED`.

The admin router **re-checks the `admins` row on every request**, so a demotion or deactivation
bites immediately rather than at token expiry.

Admin roles (`admins.role`, migration 0022): `owner` sees the whole platform; `employee` sees only
stores where `business.created_by_admin_id` matches. **Employee denial on a store is a 404, not a
403**, so the endpoint cannot be walked as an enumeration oracle.

> `POST /admin/auth/verify-otp` is a **stub that accepts a hardcoded constant**. It is hard-refused
> unless `OTP_ENABLED=true` (default false everywhere, including production). Do not enable it
> until real OTP verification exists — it is a complete auth bypass.

### `/webhooks` (4) and `/media` (1)

`POST /webhooks/payments` · `POST /webhooks/sms`. Both handlers are scaffolding.

`GET /webhooks/whatsapp` · `POST /webhooks/whatsapp` — Meta WhatsApp Cloud API (2026-10-23,
[docs/whatsapp-india.md](../../docs/whatsapp-india.md)). No auth middleware, global limiter only.
- GET is Meta's handshake: `hub.verify_token` must equal `WHATSAPP_WEBHOOK_VERIFY_TOKEN`, and the
  answer is `hub.challenge` as text/plain. Anything else gets 403.
- POST needs `X-Hub-Signature-256` over the raw body with `WHATSAPP_APP_SECRET`; `app.ts` keeps the
  raw bytes for this path. Without a valid signature it is a 401 and nothing runs. With one, the
  answer is always 200.
  - `statuses[]` move the `notification` row (only `channel='whatsapp'`, forward only).
  - A STOP message sets `customer.sms_opt_out_at` for that number at every store.
  - The same POST feeds WhatsApp Messaging and WACRM, each in its own `try`
    ([docs/wacrm.md](../../docs/wacrm.md) §6):
    - **Statuses** also move `whatsapp_message` (both batch sources) and `wacrm_message`. A status
      no row knows yet is buffered in `wacrm_pending_status`.
    - **A store's message to the marketing sender** goes into WACRM's inbox. WhatsApp Messaging
      still records replies and Stop / Interested.
    - **`message_template_status_update` / `_quality_update`** update `wacrm_template`.

`GET /media/*` — unversioned, unauthenticated, 302-redirects to a freshly signed S3 GET. It serves
only the `logo|hero|about|gallery|avatar|admin/…` keys (`KEY_PATTERN`). WACRM's private `wacrm/…`
chat media is reachable only through the owner-only `/admin/wacrm/media/*`.

---

> **Store setup review (2026-10-05, [docs/store-setup-review-2026-10-05.md](../../docs/store-setup-review-2026-10-05.md)).**
> - **Admin create/update** (`/admin/businesses`):
>   - `area` is optional;
>   - new `galleryHeading` (≤40 characters; `''` clears it; written only when sent);
>   - `tagline` is still required.
> - **Owner `PATCH /business`:** `galleryHeading` is an owner-only field (a staff login gets 403),
>   and a blank `tagline` is ignored.
> - **Both:** `statValue` / `statLabel` are still **accepted and ignored** (strict schemas; old app
>   builds send them) and are no longer returned.

## 4. Image upload flow

The bucket is **private** (Railway Buckets has no public-object mode):

1. Client asks `POST /uploads/sign` (or `/admin/uploads/sign`) for a short-lived signed **PUT**.
   Max 5 MB; `jpeg`/`png`/`webp` only.
2. Client PUTs the bytes **straight to the bucket** — they never transit the API.
3. The **stable** URL persisted in the database is `{APP_BASE_URL}/media/{fileKey}`.
4. `GET /media/*` 302-redirects to a freshly signed GET, so bytes stream from the bucket (free
   egress) and the stored URL never expires.

> `APP_BASE_URL` is baked into every stored `/media/...` URL. **Changing the API domain later means
> rewriting those stored URLs.**

---

## 5. Consuming the API from the web apps

`owner-web` and `admin-panel` mirror the backend DTOs **by hand** in `lib/server-api.ts`, and
`call<T>` casts parsed JSON straight to `T`. There is **no compiler between the two sides**, so a
drifted interface type-checks perfectly and renders `undefined` at runtime. This has already
shipped a bug. **Change both sides in the same commit.**

BFF error behaviour: `unreachable(e)` returns a uniform **502** when the API is down; cached reads
in `server-api.ts` return `null` on failure so a page degrades rather than crashes, and rethrow
`UNAUTHORIZED` on 401 so callers redirect to `/login`.

WACRM is the exception in admin-panel ([docs/wacrm.md](../../docs/wacrm.md) §11):
- **Its screens are client components.** They call `/api/wacrm/[...path]` through `wacrmFetch()`
  (`src/wacrm/data/client.ts`), which returns supabase-js's `{ data, error }`.
- **Its types** (`src/wacrm/types/index.ts`) are hand-kept against the backend services' snake_case
  rows, with no compiler between them, as above.
- **The BFF** checks `assertSameOrigin` on writes and passes media 302s through.
