# Database

PostgreSQL, **raw SQL, no ORM**. `backend/src/db/pool.ts` is the only runtime data-access entry
point (`many` / `one` / `exec` / `transaction`). Concurrency-sensitive queue work runs in
`plpgsql` functions called through `db/rpc.ts`.

Extensions: `pgcrypto` (for `gen_random_uuid()`), `pg_trgm` (unused since 0052).
Conventions: UUID primary keys, `timestamptz` in UTC, money as **integer paise** (`*_paise`).

---

## 1. Migrations

Plain `.sql` files in `backend/db/migrations/`, applied in **filename order** by `db/migrate.ts`
(`npm run migrate`), each wrapped in its own transaction, recorded in `schema_migrations`, and
written to be **idempotent / re-runnable**.

| # | File | What it adds |
|---|---|---|
| 0001 | `init.sql` | All 20 core tables + 12 enum types |
| 0002 | `functions.sql` | The `queue_*` plpgsql primitives |
| 0003 | `business_phone.sql` | `country_code`, `phone_number`, generated `phone_full` |
| 0004 | `app_user_phone_login.sql` | phone-based login |
| 0005 | `admin_master_and_fields.sql` | `master_data` table, `about_heading`, `faqs` |
| 0006 | `business_about_image.sql` | `about_image_url` |
| 0007 | `admins.sql` | `admins` allow-list |
| 0008 | `business_hero_stats_reviews.sql` | `hero_subtitle`, `stat_value`, `stat_label` (**unused since 2026-10-05**: no longer written or returned; kept until old clients stop sending the fields, then drop), `reviews` |
| 0009 | `master_data_team_noun.sql` | `team_noun` |
| 0010 | `admin_analytics.sql` | admin analytics support |
| 0011 | `staff_avatar.sql` | `staff.avatar_url` |
| 0012 | `eta_15_whatsapp.sql` | `queue_entry.notified_eta_15_at`; also added `'whatsapp'` to `notification_channel`. It was dead after the first WhatsApp integration was removed, and is **live again since 2026-10-23**: +91 customers' messages are recorded with it ([docs/whatsapp-india.md](../../docs/whatsapp-india.md)) |
| 0013 | `admin_password.sql` | `admins.password_hash` |
| 0014 | `inquiries.sql` | `inquiry` table |
| 0015 | `visitor_type.sql` | `visitor_type` on `queue_entry` + `appointment` |
| 0016 | `business_theme_color.sql` | `theme_color` |
| 0016 | `fix_queue_add_overload.sql` | drops a stale `queue_add` signature |
| 0017 | `business_theme.sql` | `theme` jsonb |
| 0018 | `user_role_co_owner.sql` | `co_owner` role |
| 0019 | `business_users_permissions.sql` | `user_permission`, `is_super_owner`, `staff_id`, `created_by_user_id` |
| 0020 | `queue_checkout_amount.sql` | checkout amount override (+ drops old signature) |
| 0021 | `business_social_links.sql` | instagram/facebook/twitter/linkedin URLs |
| 0022 | `admin_roles.sql` | `admins.role`/`name`/`is_active`, `business.created_by_admin_id` |
| 0024 | `service_price_range.sql` | `service.price_type`/`price_max_paise` + `ck_service_price_shape`; `queue_checkout` refuses a derived total for a range |
| 0025 | `multi_service_selection.sql` | `appointment_service` table; `queue_attach_services()`; `appointment_check_in` carries every booked service into the queue entry |
| 0026 | `consent_log.sql` | cookie-consent audit log |
| 0027 | `sms_opt_in.sql` | `customer.sms_opt_in_at` / `sms_opt_out_at`; `sms_opt_in` on `queue_entry` and `appointment` (default false) |
| 0030 | `optional_seats.sql` | `_queue_renumber`, `queue_start`, `queue_move` made NULL-seat safe (a store with no stylists = one shared lane); `queue_checkout` refuses to derive an amount for an entry with no service and no add-ons. No signature changes. |
| 0031 | `store_draft.sql` | `store_draft(id, admin_id → admins on delete cascade, name, data jsonb, created_at, updated_at)` + index `(admin_id, updated_at desc)`: the admin panel's parked Create store forms. Private per admin; owner password never stored. |
| 0032 | `review_sms_opt_in.sql` | separate consent for the post-visit review SMS (per-visit flag + first-consent stamp on `customer`), see [docs/sms-opt-in-a2p.md](../../docs/sms-opt-in-a2p.md) |
| 0033 | `business_timezone_from_phone.sql` | backfills `business.timezone` from the dial code for stores still on the IST default |
| 0034 | `staff_commission.sql` | `staff_commission_rate` (dated pay rates) + the **`visit_commission` view** — the schema's first view. See below and [docs/staff-commission.md](../../docs/staff-commission.md). |
| 0036 | `recurring_appointments.sql` | `appointment_series`, `appointment_series_service`, `appointment_series_issue`; `appointment.series_id / series_version / occurrence_date / cancel_reason`; `business.recurring_enabled` (default true). See below and [docs/recurring-appointments.md](../../docs/recurring-appointments.md). |
| 0037 | `recurring_edit.sql` | `appointment.rescheduled_at` (a visit moved by hand — kept through a "change all future visits"), `appointment_series.anchor_index` (rule dates before the re-anchored first date, so `end_count` keeps its original total), and `admin_appointment_stats` re-created to ignore superseded rows. |
| 0038 | `business_gallery_heading.sql` | `business.gallery_heading` — the owner's heading for the page's photo gallery; NULL = the default for the store type ([docs/store-setup-review-2026-10-05.md](../../docs/store-setup-review-2026-10-05.md)) |
| 0040 | `unpriced_extras.sql` | `queue_entry_extra.price_type` (the catalog service's type for attached rows; NULL for chip add-ons and pre-0040 rows). `queue_attach_services` stores it, by the `serviceId` each item carries. `appointment_check_in` passes `appointment_service.service_id`. `queue_checkout` raises `AMOUNT_REQUIRED` for an `unset` extra when no amount is given. Same signatures throughout ([docs/checkout-add-ons.md](../../docs/checkout-add-ons.md)) |
| 0039 | `checkout_addons.sql` | `queue_extend` (same signature) raises `TEJO:ALREADY_ADDED` for a label already on the visit — one add-on label per visit; new `queue_remove_extra(biz, entry, label)` deletes those rows, takes their minutes off `extra_minutes` and their ` + Label` off `service_name` (never the first segment) ([docs/checkout-add-ons.md](../../docs/checkout-add-ons.md)) |
| 0044 | `notification_provider_message_idx.sql` | partial index on `notification.provider_message_id` (non-null only), which the WhatsApp webhook looks rows up by. No enum change: `'whatsapp'` already exists (0012). Numbered 0044 because 0042/0043 are the PayPal POS work ([docs/whatsapp-india.md](../../docs/whatsapp-india.md)) |
| 0045 | `customer_followup.sql` | `customer_followup` (one current-state row per customer: what a "Due to come back" call achieved — snooze or not interested) and the partial visit index `(business_id, customer_id, completed_at desc)` ([docs/customer-due-list.md](../../docs/customer-due-list.md)) |
| 0047 | `whatsapp_marketing.sql` | WhatsApp Messaging (platform owner → stores). `business` gains `whatsapp_phone` (a marketing-only number), `whatsapp_opted_out`, `whatsapp_invalid`, `whatsapp_interested`, `last_whatsapp_at`; new `whatsapp_batch` (`request_id` unique = idempotency key, `test_to` = which test number it was created under) and `whatsapp_message` (one row per store per batch; unique `wamid`; status queued → sending → sent → delivered → read → replied, or failed / skipped / cancelled; `resolved_at` closes a failure). Text + checks, no enums ([docs/whatsapp-marketing.md](../../docs/whatsapp-marketing.md)) |
| 0046 | `checkout_tips.sql` | `business.tip_enabled` (unused: the switch was dropped 2026-10-30), `visit.tip_paise`, `card_payment.tip_paise` (both `>= 0`). `queue_checkout` gains `p_tip_paise` (4-arg signature dropped) and `card_payment_start` gains `p_tip_paise` (old signature dropped); `card_payment_complete` banks `charged - tip` as the bill and the tip apart; `visit_commission` is dropped and recreated with `tip_paise` appended ([docs/checkout-tips.md](../../docs/checkout-tips.md)) |
| 0048 | `wacrm.sql` | WACRM, the WhatsApp CRM in the admin panel. **17 new `wacrm_*` tables** (§3 "WACRM tables"). `whatsapp_batch` gains `source` (`messaging` \| `wacrm`, default `messaging`), `name`, `template_id` → `wacrm_template`, `template_language`, `template_variables` jsonb, `header_media_key`, `scheduled_at`, and its status check widens to `draft` / `scheduled` (**a draft has no `whatsapp_message` rows**). New index on `business` `coalesce(nullif(whatsapp_phone,''), phone_full)` (inbound lookup, contact search). No triggers: every WACRM write sets `updated_at = now()` itself, because the admin panel polls on it. Additive and re-runnable ([docs/wacrm.md](../../docs/wacrm.md)) |
| 0049 | `wacrm_auto_reply.sql` | WACRM's auto-reply: `wacrm_settings.auto_reply_enabled` / `auto_reply_text` (≤ 1024 characters; `ck_wacrm_settings_auto_reply_on`: on only with words) and `wacrm_conversation.last_auto_reply_at`, its claim ([docs/wacrm.md](../../docs/wacrm.md) §6a). Since 2026-12-04 the reply goes within seconds unless we wrote to the store within `reply_target_minutes` (0048), and the claim holds the answered message's `last_inbound_at`, not the send time; there is no daily limit |
| 0050 | `wacrm_pipeline_currency.sql` | Each WACRM pipeline has its own currency: `wacrm_pipeline.currency` (ISO 4217, `ck_wacrm_pipeline_currency`), backfilled from the currency most of its deals used (ties to the newest), else the default currency, else INR. Deals in another currency are relabelled with the written amount kept (`value_minor` re-scaled only where the decimals differ). `uq_wacrm_pipeline_id_currency` + `fk_wacrm_deal_pipeline_currency` (`wacrm_deal (pipeline_id, currency)` → `wacrm_pipeline (id, currency)`, `ON UPDATE CASCADE`) hold a deal's currency equal to its pipeline's ([docs/wacrm.md](../../docs/wacrm.md) §9a) |
| 0052 | `customer_encryption.sql` | drops `idx_customer_name_trgm` and `idx_customer_phone_trgm`, useless on encrypted text. Encrypts nothing itself ([docs/customer-data-encryption.md](../../docs/customer-data-encryption.md)) |
| 0058 | `wacrm_campaigns.sql` | WACRM Campaigns ([docs/wacrm.md](../../docs/wacrm.md) §8a). `wacrm_campaign` (frozen template + category, variables, `batch_size` 1–5000, `skip_already_received`, `excluded` counts, `timezone`, the daily auto-send `auto_send` / `send_time` with its once-a-day claim `last_auto_send_on` + `auto_batch_id` (retired by 0059), status draft / active / paused / completed / cancelled, `quality_alert_at`, unique `request_id`), `wacrm_campaign_batch` (unique `(campaign_id, batch_no)`; status worked out when read), `wacrm_campaign_recipient` (unique `(campaign_id, business_id)`: one batch per store; `state` pending / sent / undeliverable / skipped / cancelled, `attempts` 0–3, `not_before`, `message_id` → its current `whatsapp_message`). `whatsapp_batch.source` may be `wacrm_campaign`, with a new `campaign_id`. Index on `whatsapp_message (sent_at)` for the daily limit's 24-hour count. Sorts after MailCRM's 0053–0057 |
| 0059 | `wacrm_campaign_schedule.sql` | A date and time on each campaign batch (client 2026-12-11, [docs/wacrm.md](../../docs/wacrm.md) §8a). `wacrm_campaign_batch.scheduled_at` (timestamptz; null = by hand, sent only with Send now) + partial index `idx_wacrm_campaign_batch_due` (set, batch not done) for `campaignSweep`. Backfill: a 0058 campaign with `auto_send` on gets its unstarted batches at its next auto-send day + k days at `send_time` in `timezone`, and a started unfinished batch `scheduled_at = started_at`; it fills only nulls, so it re-runs safely. 0058's `auto_send` / `send_time` / `last_auto_send_on` / `auto_batch_id` stay, commented as retired, so the image before 0059 still runs during a deploy; nothing reads them |
| 0061 | `wacrm_auto_reply_ai.sql` | WACRM's AI auto-reply (client 2026-12-15, [docs/wacrm.md](../../docs/wacrm.md) §6a): `wacrm_conversation.auto_reply_checked_at` (Meta's time of the newest store message the AI has judged; its claim to judge, handed back only when the model was busy). Drops `ck_wacrm_settings_auto_reply_on` (switching on needs no text now) and comments `auto_reply_text` as retired: kept and never read, so the image before it still runs during a deploy. `auto_reply_enabled` is unchanged. Re-runnable |
| 0062 | `wacrm_auto_reply_insights.sql` | What WACRM's AI made of each store message it judged (TSB-23, [docs/wacrm.md](../../docs/wacrm.md) §6a): `wacrm_message.ai_kind` (its seven kinds, `ck_wacrm_message_ai_kind`) and `ai_outcome` (`replied` / `quiet` / `held` / `failed`, `ck_wacrm_message_ai_outcome`), null on every other message; `ck_wacrm_notification_type` widened to `conversation_assigned` + `store_interested`. Re-runnable |

> **`0016` is duplicated** across two independent files. Ordering relies on the filename sort, which
> is deterministic. **Use a strictly increasing prefix from 0025 onward.**
>
> Note `0023_eta_2_sms.sql` (adds `queue_entry.notified_eta_2_at` / `notified_two_away_at`): this
> used to warn that the file was missing from the repo. It is present now — on 2026-10-03 a fresh
> local database was built from `db/migrations/` alone (0001–0036) and passed `smoke-rest.mjs`.

Migrations are **manual in deploy** — nothing runs them automatically. See `deployment.md`.

Seeds: `db/seed.ts` (Sharp Cuts demo tenant) and `db/seed-demo.ts`.
**Never run `npm run seed` against a database with real data** — it deletes and recreates the
`sharp-cuts` tenant.

---

## 2. Enum types

Defined in `0001_init.sql` and mirrored **exactly** by `backend/src/domain/enums.ts`. Changing one
without the other is a silent runtime break.

| Type | Values |
|---|---|
| `plan_type` | `free`, `premium` |
| `subscription_status` | `trialing`, `active`, `past_due`, `canceled` |
| `user_role` | `owner`, `manager`, `staff` (+ `co_owner` added in 0018) |
| `queue_status` | `waiting`, `in_service`, `completed`, `no_show`, `cancelled` |
| `queue_source` | `walk_in`, `online` |
| `appointment_status` | `pending`, `confirmed`, `checked_in`, `completed`, `cancelled`, `no_show` |
| `appointment_source` | `online`, `owner` |
| `color_token` | `primary`, `secondary`, `amber500`, `green500` |
| `notification_channel` | `sms`, `email`, `push`, `in_app`, `whatsapp` (0012; written since 2026-10-23 for +91 customers) |
| `notification_status` | `queued`, `sent`, `delivered`, `failed` |
| `otp_purpose` | `join_queue`, `booking`, `customer_login`, `owner_login`, `phone_verify` |
| `payment_status` | `created`, `authorized`, `captured`, `failed`, `refunded` |

---

## 3. Tables

### `business` — the tenant root

Everything cascades from here (`on delete cascade` throughout).

`id`, `slug` (unique), `name`, `category`, `area`, `address`, `city`, `description`, `tagline`,
`established_year`, `rating` `numeric(2,1)`, `review_count`, `logo_url`, `hero_image_url`,
`timezone` (default `Asia/Kolkata`), `currency` `char(3)` (default `INR`), `token_prefix`
(default `A`), `payments` `text[]`, `is_active`, `created_at`, `updated_at`.

Added later: `country_code`, `phone_number`, **`phone_full` (generated column,
`country_code || phone_number`, uniquely indexed)**, `about_heading`, `faqs` jsonb,
`about_image_url`, `hero_subtitle`, `stat_value`, `stat_label` (unused), `reviews` jsonb, `gallery_heading` (0038), `theme_color`,
`theme` jsonb, `instagram_url`, `facebook_url`, `twitter_url`, `linkedin_url`, `yelp_url`,
`created_by_admin_id`, and (0047, WhatsApp Messaging) `whatsapp_phone`, `whatsapp_opted_out`,
`whatsapp_invalid`, `whatsapp_interested`, `last_whatsapp_at`: the store as a RECIPIENT of the
platform owner's WhatsApp templates, apart from its customers' `sms_opt_out_at`. The store is also
WACRM's contact (0048, read-only, built when read). `coalesce(nullif(whatsapp_phone,''), phone_full)`
is indexed so an inbound WhatsApp message finds its store.

`phone_full` is the microsite's by-phone lookup key (`/{phone}` route → `GET
/public/businesses/by-phone/:phone`).

### `app_user` — owner and staff logins

`id`, `business_id`, `handle` (unique — **vestigial**, login is by phone), `email` (vestigial),
`phone`, `password_hash`, `role` `user_role`, `name`, `dark_mode`, `last_login_at`, `is_active`.
Added in 0019: `is_super_owner`, `staff_id` → `staff(id) on delete set null`, `created_by_user_id`.

Constraints: `uq_app_user_super_owner` (exactly one super owner per business),
`uq_app_user_staff` (a chair backs at most one login).

### `staff` — seats / providers

`id`, `business_id`, `user_id` → `app_user` (`on delete set null`), `name`, `role_label`,
`color_token`, `accepts_walk_ins`, `is_active`, `position`, `avatar_url`.

A seat is a queue lane. Deleting staff sets `queue_entry.staff_id` to null rather than deleting
the entry — see `buildSeatGroups` in `business-logic.md`.

### `service`

`id`, `business_id`, `name`, `duration_minutes`, `price_paise`, `price_type`,
`price_max_paise`, `currency`, `color_token`, `is_active`, `position`.

**Pricing modes** (migration 0024). `price_type` is `'fixed' | 'range' | 'unset'`, enforced by
`ck_service_price_shape`:

| `price_type` | `price_paise` | `price_max_paise` | Meaning |
|---|---|---|---|
| `fixed` | `> 0` | null | One amount. |
| `range` | `> 0` (the floor) | `>= price_paise` | A band. The customer sees it; whoever checks the customer out types the real figure. |
| `unset` | `0` | null | No price. The microsite shows none; the amount is typed at checkout. |

`unset` exists because "not priced yet" used to be encoded as `price_paise = 0`, and each
surface guessed what that zero meant (the microsite said "Price varies", the checkout sheet
banked ₹0). The 0024 backfill records those rows as what they are. It started as legacy-only (the
write schemas refused it), but **price is now optional**, so `unset` is a mode an owner or admin
can choose on purpose: the write APIs accept it, store `price_paise = 0`, and need no amount.

`queue_checkout` raises **`TEJO:AMOUNT_REQUIRED`** (→ 422) when `p_amount_paise` is null and the
booked service is `range` or `unset` — deriving would bank the band's minimum, which is the
same under-reporting 0020 was written to stop. Since 0030 the same applies to an entry with no
service and no add-ons, which would otherwise bank ₹0.

**NULL seats (0030).** `queue_entry.staff_id` is NULL for a business with no stylists, or after a
seat was deleted. `_queue_renumber` / `queue_move` match it with `is not distinct from`, and
`queue_start` skips `SEAT_BUSY` for it: the seatless lane is one shared queue where several can be
in service at once (`uq_one_in_service_per_seat` never blocked it — NULLs are distinct). Checkout
does not auto-promote from it.

### `appointment_service`

`id`, `appointment_id` (cascade), `service_id` (`on delete set null`), `name`, `minutes`,
`price_paise`, `position`.

One row per service on a booking, `position` 0 being the primary (the one mirrored onto
`appointment.service_id`). Name/minutes/price are **denormalised on purpose** — deleting a
service from the menu must not rewrite what a customer already agreed to.

Queue entries need no equivalent table: a multi-service visit is stored the way `queue_extend`
already stores add-ons — `service_id` is the first service, `service_name` the combined label,
`extra_minutes` the sum of the rest (read by `estMins`), and one `queue_entry_extra` row per
extra service (summed by `billingFor`). `appointment_service` exists only because a booking is
made now and checked in later, so check-in has to be able to rebuild those extras.

### `customer`

`id`, `business_id`, `name`, `phone`, `email`, `is_vip`, `visits_count`, `total_spend_paise`
`bigint`, `last_visit_at`, `notes`, `sms_opt_in_at`, `sms_opt_out_at` (0027). Unique on `(business_id, phone)`.

Index: `(business_id, created_at desc)`. The trigram indexes went in 0052.

**Encrypted** (`enc1:…`, [docs/customer-data-encryption.md](../../docs/customer-data-encryption.md)): `name`
and `phone` here, `customer_name` / `customer_phone` on `queue_entry`, `appointment` and
`appointment_series`, and `notification.body` / `to_address`. One phone always encrypts to the same value, so
equality and the unique rules work; nothing else does in SQL.

### `customer_followup` — what a "Due to come back" call achieved (0045)

One **current-state** row per customer (PK `customer_id`, cascade), not a history:
- **Columns:** `business_id`, `outcome`, `snooze_until` `date`, `about_last_visit` `date`,
  `updated_by_user_id` (→ `app_user`, set null), `created_at`, `updated_at`.
- **Outcomes** (check `no_answer|call_later|not_interested`):
  - `no_answer` hides the customer until the store's tomorrow;
  - `call_later` hides them until `snooze_until`;
  - `not_interested` hides them until the row is deleted (Undo).
- **Shape check:** a snooze day is present exactly for the first two.
- **`about_last_visit`** is the store-local last visit day when the call was logged. A snooze only
  holds while that is still the latest visit.
- **Booking deletes the row.**
- **No due state is stored:** who is due is computed when read, from `visit`.

See [docs/customer-due-list.md](../../docs/customer-due-list.md).

### `queue_entry` — the live queue and public tickets

`id`, `business_id`, `customer_id`, `customer_name`, `customer_phone`, `service_id`,
`service_name`, `staff_id`, `preferred_staff_id`, `token`, `token_day`, `status` `queue_status`,
`source` `queue_source`, `position`, `extra_minutes`, `base_wait_minutes`, `appointment_id`,
`joined_at`, `started_at`, `completed_at`, `notified_two_away_at`, `notified_turn_at`,
`notified_eta_15_at` (0012), `visitor_type` (0015, check `mr`|`patient`), `sms_opt_in` (0027, default false).

Indexes and constraints:
- `idx_queue_business_seat_status` on `(business_id, staff_id, status, position)`
- `uq_one_in_service_per_seat` — **partial unique** on `(business_id, staff_id) where status =
  'in_service'`. At most one person in the chair.
- `uq_token_per_day` — partial unique on `(business_id, token, token_day)`.

`service_name` is denormalised on purpose: it may carry add-ons (`"Haircut + Shave"`) and must
survive the service row being edited or deleted.

### `queue_entry_extra` — service add-ons

`id`, `queue_entry_id` (cascade), `label`, `minutes`, `price_paise`, `price_type` (0040: the
catalog service's type for a booked service attached as an extra; NULL for chip add-ons — an
`unset` row's `price_paise` is a placeholder 0 that checkout must not derive from). One row per label
(case-insensitive) per entry is the rule since 0039. `queue_extend` refuses a repeat, and
`queue_attach_services` already skipped a label present in `service_name`. No index enforces it,
because rows from before 0039 can hold duplicates; `queue_remove_extra` removes them all.

### `appointment`

`id`, `business_id`, `customer_id`, `customer_name`, `customer_phone`, `service_id`,
`service_name`, `staff_id`, `scheduled_start_at`, `scheduled_end_at`, `status`, `source`,
`queue_entry_id` (FK added after `queue_entry` exists), `notes`, `visitor_type`, `sms_opt_in` (0027, default false).
0036 adds `series_id` (→ `appointment_series`, on delete set null), `series_version`,
`occurrence_date` `date` (the rule date — it does not move when one visit is rescheduled) and
`cancel_reason` (`skipped` / `cancelled` / `superseded`, null on a one-off; `superseded` = replaced by
a "change all future visits" — nobody cancelled it, so every list and count hides it), and 0037's
`rescheduled_at`. Partial unique index
`uq_appointment_series_occurrence (series_id, series_version, occurrence_date) where series_id is
not null` — a skipped visit keeps its row, so the series job can never book that date again.

### `appointment_series` — recurring appointments (0036)

The repeat **rule**, not the visits: `customer_*`, `staff_id` + `staff_locked` (a stylist WAS
chosen — so a deleted stylist is flagged, not read as "any"), `visitor_type`, `start_time` `time`
(store-local), `anchor_date` `date`, `interval_days` (7–90), `end_type` `never|count|until` +
`end_count` (2–26) / `end_date`, `status` `active|paused|ended|cancelled` (text + check, not an
enum), `pause_reason` `owner|stylist_unavailable|no_shows`, `version`, `generated_through` `date`
(the job's cursor: the last rule date handled), `sms_opt_in`, `review_sms_opt_in` (copied onto every
visit), `source` (`appointment_source`), `manage_token` (unique, 16 url-safe chars — the
customer's link credential). Partial unique `uq_appointment_series_open_phone (business_id,
customer_phone) where status in ('active','paused')`: one open series per phone per store.
`appointment_series_service (series_id, service_id on delete set null, name, position)` holds only
the service ids; names/durations/prices are copied when each visit is booked.
`appointment_series_issue` is the owner's Needs attention list: dates the job could not book
(`reason` `outside_hours|stylist_unavailable|slot_taken|service_missing`), unique per
`(series_id, series_version, occurrence_date)`, closed by `resolved_at` / `resolution`.
Select the `date`/`time` columns as text (`series.service.ts` `SERIES_COLS`) for the same reason
as `visit_commission` below.

### `visit` — completed-service ledger

`id`, `business_id`, `customer_id`, `queue_entry_id`, `staff_id`, `service_name`,
`amount_paise` `bigint`, `completed_at`. Written by `queue_checkout`.
Indexes: `(business_id, completed_at)`, `(customer_id)`, and (0045) a partial
`(business_id, customer_id, completed_at desc) where customer_id is not null` for the
"Due to come back" list, which reads each customer's recent visits newest first.
Later columns:
- `payment_method` (0042): text, check `card|cash|venmo|zelle|cash_app|upi|other`, null before 0042
  and from old app builds. "Paid by" at checkout.
- `refunded_at`, `refunded_by` (0043): a refunded card visit. It stays a completed visit in every
  count, but its money leaves every revenue sum and its commission is 0.
- `tip_paise` (0046): `bigint not null default 0`, `ck_visit_tip_nonneg`. What the customer tipped,
  **beside** `amount_paise` (the bill): revenue, commission and `customer.total_spend_paise` never
  include it. It goes to `staff_id`. Sum it with `refunded_at is null`: a refund returns the whole
  charge, tip included. `card_payment.tip_paise` is the tip inside a card charge (`amount_paise` is
  the whole charge).

### `card_payment` — a charge on the PayPal reader (0043)

One row per attempt; **`id` is the reference handed to the reader**.

| Group | Columns |
|---|---|
| Keys | `business_id`, `queue_entry_id`, `visit_id` |
| Amounts | `amount_paise` (asked), `charged_amount_paise` (what the reader reported), `currency` |
| State | `status` (check `pending|paid|failed|refunded`), `needs_review` |
| Card | `provider`, `provider_payment_id`, `card_brand`, `card_last4` (never the masked number), `entry_mode` |
| History | `failure_reason`, `created_by`, `created_at`, `paid_at`, `refunded_at`, `refunded_by`, `refund_reference` |

- `uq_card_payment_pending` allows **one pending row per visit**. Paid rows are not unique: a real
  double charge must be recorded.
- Written only by plpgsql: `card_payment_start`, `card_payment_complete` (paid first, then
  `queue_checkout` with `'card'`, in one transaction) and `card_payment_refund`.
- A recent pending row (< 15 min) makes `queue_checkout` / `queue_no_show` raise
  `CARD_PAYMENT_IN_PROGRESS`.
- `business.card_payments_enabled` and `paypal_org_ref` are written only by
  `PUT /card-payments/settings` and `POST /card-payments/disconnect` (main owner). Only
  disconnect can clear `paypal_org_ref`; `PUT` with no account keeps it.
- See [docs/card-payments-paypal.md](../../docs/card-payments-paypal.md).

### `staff_commission_rate` — pay rates that start at an instant (0034, 0035)

`id`, `business_id`, `staff_id` (both `on delete cascade`), `rate_bp` `int` (basis points,
`check 0..10000`: 2000 = 20%), `effective_at` `timestamptz` (0035 replaced 0034's `effective_from
date`), `set_by_user_id`, `created_at`, `updated_at`. `uq_staff_commission_rate_at unique
(staff_id, effective_at)` — one rate per stylist per instant. Several rates on the same calendar
day are allowed. Writers: `modules/commission` (the owner rate API, including a future midnight)
and the admin store save (`syncStaff`), which only inserts `now()` and only when the percent
changed. `set_by_user_id` is null on an admin-written row. A rate with `effective_at <= now()` cannot
be edited or deleted, which is what keeps history frozen. Saving today inserts `now()`; a future
day is that day's midnight in `business.timezone`.

### `visit_commission` — view (0034, recreated by 0035 and 0043)

0043 appended `refunded_at` and makes `commission_paise` 0 for a refunded visit (the row stays).
0046 appended `tip_paise` (dropped and recreated, the only way to add a column to a view at the end
of a changed definition). `commission_paise` is still a percentage of `amount_paise`, the bill, so a
tip is never in the base.
Readers that sum `amount_paise` as revenue filter `refunded_at is null`.

Every `visit` plus `local_at` / `local_date` (in `business.timezone`), the `rate_bp` and
`rate_from` (`timestamptz`, the rate's `effective_at`) of the latest rate with
`effective_at <= completed_at` (a lateral lookup), and `commission_paise =
round(amount_paise × rate_bp / 10000)`, NULL when there is no rate or no stylist. The one place
commission is computed. Filter it on `business_id` + a `completed_at` range (reaches
`idx_visit_business_completed`), never on `local_date`. **First view in the schema:** `create or
replace view` may only append columns, and retyping or dropping a column it reads needs the view
dropped and recreated — 0035 drops it because `rate_from` changed from `date` to `timestamptz`.
Select its `date` columns as `::text` — `db/pool.ts` has no date parser, so node-pg turns a
`date` into a JS Date at the server's local midnight. `rate_from` is a `timestamptz`; leave it
as a Date and normalise in TS.

### Supporting tables

| Table | Purpose | State |
|---|---|---|
| `business_hour` | per-day open/close, unique `(business_id, day_of_week)` | live |
| `amenity`, `gallery_image` | microsite content, ordered by `position` | live |
| `subscription` | one row per business, `plan` + `status` | live |
| `auth_session` | refresh tokens as `sha256(jti)` | live (see below) |
| `user_permission` | **sparse** overrides: `(user_id, module)` → `none`/`view`/`manage` | live |
| `admins` | platform admin allow-list, keyed by mobile; + `password_hash`, `role`, `name`, `is_active` | live |
| `store_draft` | admin-panel Create store form, parked; `admin_id`-scoped jsonb snapshot (no password) | live |
| `master_data` | admin lookup values, `team_noun` | live |
| `inquiry` | marketing lead capture | live |
| `notification` | outbound message log | partial |
| `whatsapp_batch`, `whatsapp_message` | The platform owner's template sends to stores and each message's status, matched by the webhook on `wamid` (0047). `source` (0048) says whose batch it is: `messaging` (WhatsApp Messaging), `wacrm` (a WACRM broadcast) or, since 0058, `wacrm_campaign` (one send of a WACRM campaign, with `campaign_id`); all are drained by the same background sender | live |
| `token_counter` | daily ticket numbering | live |
| `payment` | payments | **scaffolding only** |
| `otp_verification` | OTP | **scaffolding only** |
| `audit_log` | audit trail | **table exists, nothing writes to it** |
| `idempotency_key` | request de-dup | **table exists, no middleware uses it** |

`auth_session` has `user_agent` and `ip` columns that are **never written**, so there is no session
list and no targeted revoke.

### WACRM tables (0048)

The admin panel's WhatsApp CRM ([docs/wacrm.md](../../docs/wacrm.md)). Platform-wide, not
per-tenant: the rows belong to the platform owner, and a store appears only as `business_id`.
Most tables carry `updated_at`, and **every write to one sets `updated_at = now()` in its SQL**:
there are no triggers, and `GET /admin/wacrm/events` polls on it.

| Table | Purpose |
|---|---|
| `wacrm_settings` | one row (`id boolean pk check (id)`): `default_currency`, `reply_target_minutes` 1–1440 (the auto-reply's gap, and the dashboard's "late" line; it was the "Reply time target"), `auto_reply_enabled`, `auto_reply_text` (0049; retired by 0061, never read), `auto_reply_delay_minutes` (0051) |
| `wacrm_presence` | `admin_id` pk → `admins`, online / away, `last_seen_at` |
| `wacrm_tag`, `wacrm_business_tag` | tags (unique `lower(name)`) and which store carries which |
| `wacrm_custom_field`, `wacrm_custom_value` | field definitions (unique `lower(field_name)`) and each store's value |
| `wacrm_note` | notes about a store, by an admin |
| `wacrm_conversation` | **one per store** (unique `business_id`): status open / pending / closed, `assigned_admin_id`, `unread_count`, `last_message_*`, `first_inbound_at`, `last_inbound_at`, `last_reply_at`, `closed_at`, `wa_profile_name`, `last_auto_reply_at` (0049), `auto_reply_checked_at` (0061) |
| `wacrm_message` | sender customer / agent / bot, content type, text, `media_key` (our private `wacrm/…` copy) or `media_id` (still on Meta) + `media_attempts`, template name/language, **unique `wamid`**, status sending → sent → delivered → read, or failed with `error_code` / `error_title` / `error_details`, reply-to, interactive payloads, `ai_kind` / `ai_outcome` (0062: what the AI auto-reply made of a store message) |
| `wacrm_reaction` | one per message per actor (`coalesce(actor_admin_id, zero uuid)`), soft-deleted with `deleted_at` |
| `wacrm_pending_status` | a delivery status that arrived before its message was stored; applied by the send, purged hourly |
| `wacrm_notification` | for an admin (recipient): `conversation_assigned`, or `store_interested` (0062: the AI found a store interested; once per store, to every active owner admin) |
| `wacrm_template` | Meta templates synced from the WABA, unique `(name, language)`, with Meta's status, rejection reason and quality |
| `wacrm_quick_reply` | text or interactive canned replies |
| `wacrm_pipeline`, `wacrm_stage`, `wacrm_deal` | sales pipelines, each with its own `currency` (0050); a deal links a store and its conversation, `value_minor bigint` (integer minor units) + `currency`, always its pipeline's (`fk_wacrm_deal_pipeline_currency`, `ON UPDATE CASCADE`) |
| `wacrm_campaign`, `wacrm_campaign_batch`, `wacrm_campaign_recipient` | Campaigns (0058): one template to many stores in batches sent one at a time. A recipient is one store in one batch (`unique (campaign_id, business_id)`) and reads its status from its current `whatsapp_message` (`message_id`); each send is a `whatsapp_batch` with `source = 'wacrm_campaign'`. Each batch goes at its own `scheduled_at` (0059; null = by hand), still in batch order |

---

## 4. Queue operations live in plpgsql

`0002_functions.sql` (amended by 0015, 0016, 0020) defines the atomic primitives:

`queue_add`, `queue_start`, `queue_checkout`, `queue_no_show`, `queue_reassign`, `queue_extend`,
`queue_move`, `queue_leave`, `appointment_check_in`, plus helpers `next_token` and
`_queue_renumber`.

Rules these functions enforce:

- **Every mutating function takes `pg_advisory_xact_lock(hashtext(business_id))`.** Concurrent
  queue changes within one business are serialised, so ordering cannot corrupt.
- **Positions are maintained only among a seat's `waiting` entries**, contiguous `0..n-1`.
  `_queue_renumber` restores that invariant after any removal.
- Errors are raised as `TEJO:<CODE>` and mapped to HTTP by `middleware/error-handler.ts`:
  `NOT_FOUND` → 404, `INVALID_STATE` → 422, `SEAT_BUSY` → 409, `ALREADY_CHECKED_IN` → 409.

### Calling them from TypeScript

`db/rpc.ts` `callRpc(fn, namedArgs)` uses **named argument notation** and `select * from fn(...)`.

> Never write `select fn(...)` — that stringifies a `returns table` result into a single column.

### The overload trap

Adding a trailing parameter with a `DEFAULT` creates a **second overload**, which makes every
existing call ambiguous and fails at runtime, not at migration time.
`0016_fix_queue_add_overload.sql` and the `drop function` at the end of
`0020_queue_checkout_amount.sql` exist for exactly this reason.

**If you add a parameter to a `queue_*` function, drop the old signature in the same migration.**

---

## 5. Tenant isolation

There is **no row-level security**. Isolation is enforced entirely in the service layer:

- `business_id` **always** comes from the JWT, never from client input
  (`middleware/authenticate.ts`).
- Therefore **every query must scope by `business_id` explicitly.** A missing `where business_id =
  $1` is a cross-tenant data leak that nothing else will catch.
- Staff logins are narrowed further by `scopeStaffId(principal)` — a staff login with no chair
  linked sees **nothing** rather than everything (fails safe).
