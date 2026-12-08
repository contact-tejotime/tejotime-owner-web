# Customer names and phones are encrypted

**Date:** 2026-12-08 · **Applies to:** `backend/` (and the admin panel, which no longer shows them)

## Why

A store that was shown TejoTime worried that its customers' data could leak: names and phone numbers
could be read by anyone who got into the database or a backup. Now the database holds scrambled text,
and only a server with the key can read it.

Store owners, staff and customers notice nothing. owner-web, the app and the booking page did not change.

## What is encrypted

| Table | Columns |
|---|---|
| `customer` | `name`, `phone` |
| `appointment` | `customer_name`, `customer_phone` |
| `queue_entry` | `customer_name`, `customer_phone` |
| `appointment_series` | `customer_name`, `customer_phone` |
| `notification` | `body` (the message, which has the name in it), `to_address` |

**Not encrypted:**
- **Free-text notes** (`customer.notes`, `appointment.notes`): whatever the owner typed there.
- **Everything else about a visit:** service, amount, time, stylist.
- **Server logs**, which show customers' numbers: see "Known gaps".

**It does not protect against:**
- **Someone with the key**, such as anyone with access to Coolify.
- **An admin logging in as the owner**, by resetting the owner's password.
- **Twilio and Meta**, who need the number and the message to deliver it.

## How it works

- **The key** is `ENCRYPTION_DATA_KEY`, 32 random bytes in base64, one per environment.
  - The API does not start without it, or when it isn't the key of the database it is connected to
    (`observability/customer-data-key.ts`). So a developer's machine can't add customers to a database
    under another key.
  - Unit tests run with it blank, which means no encryption (`backend/vitest.config.mts`).
- **The format** is `enc1:` and then base64, AES-256-GCM (`lib/customer-crypto.ts`, Node's own `crypto`).
  - **A phone always scrambles to the same text.** Finding a customer by number, and "one customer per
    number per store", still work inside the database. It does show that two rows have the same number,
    but not which number.
  - **A name or message scrambles differently every time.**
- **A value without `enc1:`** is a row from before encryption. It is read as it is, so nothing breaks while
  old rows wait to be converted, and the seeds can stay plain.

### The rules for code

Import from `domain/customer-data.ts`:

| When | Use |
|---|---|
| Saving what a person typed | `seal(name)`, `sealPhone(phone)` |
| Turning a row into a response, event or message | `unseal(value)` |
| Finding rows by phone | `customer_phone = any($2::text[])` with `phoneMatches(phone)`, which is the encrypted and the plain form |
| Copying one row's columns to another (a series to its visits, a booking to the queue) | Nothing. The scrambled text is copied |

- **Never search, sort or compare digits of these columns in SQL.** Load the store's rows, `unseal`, and do
  it in code, as the customer search and the "Due to come back" list do.
- **Decrypt once, and always encrypt what was typed**, even if it starts with `enc1:`. Otherwise someone with
  a stolen copy of the database could check in with a scrambled value as their name and read it on screen.

## Putting it live

Preprod first, then production. **Each has its own key.**

1. **Make a key:** `node -p "require('crypto').randomBytes(32).toString('base64')"`
2. **Keep a copy somewhere safe outside the server** (a password manager). **If the key is lost, every
   customer's name and number is lost with it.** It can never be swapped for a new one.
3. **Add it in Coolify** as `ENCRYPTION_DATA_KEY` on that environment's API, **before** deploying. Without it
   the new version refuses to start, and Coolify keeps the old one running.
4. **Back up the database.**
5. **Deploy** the backend and the admin panel. Migration 0052 runs by itself. New customers are encrypted
   from here; old ones still work.
6. **Convert the old rows**, in the API's terminal in Coolify:
   ```
   npm run encrypt:customers               # counts only, changes nothing
   npm run encrypt:customers -- --apply    # encrypts
   npm run encrypt:customers               # "plain values" must be 0 everywhere
   ```
   It can run while the store is busy, and can be run again.
7. **Clear the old readable copies**, at a quiet hour (each table is locked while it runs):
   ```sql
   vacuum full customer;
   vacuum full appointment;
   vacuum full queue_entry;
   vacuum full appointment_series;
   vacuum full notification;
   ```
   Then delete the backups from before step 6, once you are sure.

**A developer's machine:** put the key of the database that `DATABASE_URL` points at in `backend/.env`.
If that is preprod's, do it only once preprod runs this version. The old version would show owners the
scrambled text.

**Going back to an older version:** run `npm run encrypt:customers -- --decrypt` first, deploy the old
version, then run `--decrypt` once more from a checkout of this version, for whatever was saved in
between. The old version can't read encrypted customers.

## Known gaps

- **The server logs are readable.** Whoever can read them in Coolify sees:
  - the number and the whole text of every SMS sent (`integrations/sms.ts`);
  - the number of every WhatsApp message sent (`integrations/whatsapp.ts`: the logger's `*.phone` rule hides
    a phone only inside another object);
  - the search word of `GET /customers?search=`, in the request log.
- A customer who exists twice in one store, once plain and once encrypted, is reported by the script and
  left for a person to sort out. It can only come from writing to the database by hand.

## Tests

| What | How |
|---|---|
| The encryption itself | `backend/tests/unit/customer-crypto.test.ts` |
| Owner and admin API over encrypted rows; the key check | `backend/tests/unit/customer-encryption.test.ts` |
| The whole journey on a real database, and the script there and back | `backend/scripts/smoke-customer-encryption.mjs` (its header says how to run it) |
