// End-to-end smoke test for WACRM Campaigns (docs/wacrm.md "Campaigns"): one template to many stores,
// split into batches and sent a batch at a time, over real HTTP against a running API and a migrated
// throwaway database, which this script also reads and writes (stores in bulk, backdating, checks).
//
// No message can leave the machine: the script runs its own stand-in for Meta's Graph API and the
// API under test is pointed at it with WHATSAPP_API_BASE_URL. Store numbers are +91 5… (no Indian
// mobile starts with 5).
//
// RUNNING IT (the API must be FRESH: this spends all 30 of the admin's batch sends an hour: create, send
// and retry share that limiter, and the 30th is "Send only N now")
//   cd backend
//   DATABASE_URL=<throwaway> npm run migrate          (no seed; the demo admin comes from migrate)
//   DATABASE_URL=<throwaway> PORT=8081 SMS_ENABLED=false WHATSAPP_ENABLED=false \
//     WHATSAPP_API_BASE_URL=http://localhost:8791 WHATSAPP_ACCESS_TOKEN=smoke \
//     WHATSAPP_PHONE_NUMBER_ID=smoke WHATSAPP_MARKETING_PHONE_NUMBER_ID=smoke-marketing \
//     WHATSAPP_APP_SECRET=smoke-app-secret WHATSAPP_WEBHOOK_VERIFY_TOKEN=smoke-verify \
//     WHATSAPP_TEST_TO= WHATSAPP_MARKETING_SEND_INTERVAL_MS=50 WHATSAPP_DAILY_CAP=250 \
//     S3_ENDPOINT=http://127.0.0.1:9 S3_ACCESS_KEY_ID=smoke S3_SECRET_ACCESS_KEY=smoke S3_BUCKET=smoke \
//     MAILCRM_MAILBOXES= MAILCRM_TEST_TO=nobody@example.invalid \
//     npm run dev
//   SMOKE_BASE_URL=http://localhost:8081/api/v1 SMOKE_DATABASE_URL=<the same throwaway> \
//     node scripts/smoke-wacrm-campaigns.mjs
//   (The two MAILCRM_ settings keep the API from signing in to the real Zoho mailboxes a local
//   backend/.env may hold: MailCRM's jobs run in every API process.)
//
// WHATSAPP_DAILY_CAP must be 250 (SMOKE_DAILY_CAP if you change it) and SMOKE_WA_STUB_PORT (8791) /
// SMOKE_WA_APP_SECRET must match the API's. SMOKE_DATABASE_URL is refused when it is the database
// backend/.env points at. It takes 2–4 minutes: batch times are proven on the real clock.
//
// Re-runnable on the same throwaway database: each run makes its own stores (1,141, by SQL, in a city
// unique to the run) and template, and at the start pushes earlier runs' sends out of the last 24
// hours (sent_at and failed_at − 2 days) and cancels anything they left queued, so the daily cap
// starts empty.
//
// What it proves:
//   - /admin/wacrm/campaigns is 401 without a token and 403 for an EMPLOYEE admin;
//   - 1,120 ticked stores with 10 opted out, 5 invalid, 3 duplicate numbers and 2 that already got
//     this template make a campaign of 1,100, split at 200 into Batches 1–6 = 200 × 5 + 100, every
//     store in exactly one batch; "already received" can be switched off; requestId is idempotent;
//   - any batch may be sent (client 2026-12-14; until then batches went in order, NOT_NEXT_BATCH):
//     Send now is offered on every batch with a store ready, and a batch with none left is
//     NOTHING_TO_SEND; a batch goes through the shared background sender with
//     each store's own values — in the text header, the body and the URL button, whose {{1}} gets
//     the store's number alone (client 2026-12-24) — as source 'wacrm_campaign', never on Broadcasts or WhatsApp
//     Messaging's Failed list; WhatsApp Messaging's History lists each send with its campaign, and
//     refuses to cancel one there (CAMPAIGN_SEND);
//   - signed webhook statuses move recipients to delivered / read / failed (code + plain reason); an
//     "Interested" button marks the store interested and replied; a typed STOP opts it out;
//   - the retry rules against the real database: 131026 waits 24 h, then one retry, then
//     Undeliverable; 131049 moved to the next batch is held back until its 24 h; 131048 is left out of
//     "Retry all retryable" and raises the quality alert, but can be retried on its own; a store that
//     was delivered is never resent; at most 3 sends per store; Create retry batch; Mark invalid and
//     Edit contact;
//   - Pause cancels what is still queued and puts those stores back to waiting (the try not counted);
//     Send now is refused while paused; Resume; Cancel; Duplicate's prefill;
//   - the daily cap, the client's case of 2026-12-14: with Batch 1 still holding stores, Batch 2 goes
//     (200), and then Batch 3, bigger than what is left, is DAILY_LIMIT with the numbers; "Send only
//     N now" sends exactly N and leaves the rest of Batch 3 waiting, and "Remaining" says so;
//   - a failed message frees its number (2026-12-25, Meta's limit counts numbers DELIVERED to):
//     131026 and 131049 by webhook each give one back, while a message delivered and then failed,
//     and a 'network' failure (it may have reached Meta), still count; the room shows on /quota too;
//   - a time for each batch (0059), on our own scheduler: the audience's batch order (withOrder) is
//     exactly each batch's stores; Batch 1 goes at its minute with nobody clicking, and Batch 3, due
//     too, goes with it while the by-hand Batch 2 still waits for Send now; the times echo
//     back in the campaign's zone; a started batch can't be moved (BATCH_STARTED), another
//     campaign's batch is a 404, a time without a date a 400, a closed campaign CAMPAIGN_CLOSED; a
//     new time zone keeps 09:00 at 09:00; a retry batch goes the day after the last batch, or by
//     hand after a by-hand one; a body without a schedule makes every batch by hand; 0058's autoSend
//     on PATCH is a 400 (on create: the route unit test, to keep this script within its 30 sends).
import { createHmac, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const BASE = process.env.SMOKE_BASE_URL ?? 'http://localhost:8081/api/v1';
const STUB_PORT = Number(process.env.SMOKE_WA_STUB_PORT ?? 8791);
const APP_SECRET = process.env.SMOKE_WA_APP_SECRET ?? 'smoke-app-secret';
const ADMIN_MOBILE = process.env.SMOKE_ADMIN_MOBILE ?? '919399385943';
const ADMIN_PASSWORD = process.env.SMOKE_ADMIN_PASSWORD ?? 'admin456';
const WACRM_SENDER = process.env.SMOKE_WA_MARKETING_SENDER ?? 'smoke-marketing';
const DAILY_CAP = Number(process.env.SMOKE_DAILY_CAP ?? 250);
const TZ = 'Asia/Kolkata';

const dbUrl = process.env.SMOKE_DATABASE_URL;
if (!dbUrl) {
  console.error('SMOKE_DATABASE_URL is required: the throwaway database the API under test is using.');
  process.exit(1);
}
try {
  const here = dirname(fileURLToPath(import.meta.url));
  const dotenvUrl = readFileSync(join(here, '..', '.env'), 'utf8')
    .split(/\r?\n/)
    .find((l) => l.startsWith('DATABASE_URL='))
    ?.slice('DATABASE_URL='.length)
    .trim()
    .replace(/^["']|["']$/g, '');
  if (dotenvUrl && dotenvUrl === dbUrl) {
    console.error('Refusing: SMOKE_DATABASE_URL is the database backend/.env points at. Use a throwaway one.');
    process.exit(1);
  }
} catch {
  // No backend/.env — nothing to compare against.
}

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log('  ✓', m); } else { fail++; console.log('  ✗ FAIL:', m); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(method, path, { token, body } = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}
const cr = (method, path, opts) => call(method, `/admin/wacrm${path}`, opts);

// ── Unique per run ────────────────────────────────────────────────────────────────────────────
const run = String(Date.now()).slice(-7);
const CITY = `Campaign Smoke ${run}`;
const TEMPLATE = `campaign_smoke_${run}`;
// +91 5 <5 digits of the run> <4 digits>: the 1,100 stores are 0000–1099, block b's stores 2b00–2b99.
const RUN5 = String(Number(run) % 100_000).padStart(5, '0');
const bigNum = (i) => `915${RUN5}${String(i).padStart(4, '0')}`;
const num = (b, i) => `915${RUN5}${String(2000 + b * 100 + i)}`;

// ── The stand-in for Meta's Graph API ────────────────────────────────────────────────────────────
const sent = []; // every POST …/messages: { id, to, body }
let seq = 0;
/** number → Meta error code the send call fails with (every time). */
const FAIL_AT_SEND = new Map();
const stub = createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    const url = req.url ?? '';
    const json = (s, b) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(b)); };
    if (req.method === 'POST' && /\/messages$/.test(url)) {
      const body = JSON.parse(raw || '{}');
      const code = FAIL_AT_SEND.get(body.to);
      if (code) {
        sent.push({ id: null, to: body.to, body });
        return json(400, { error: { code: Number(code), message: `Smoke failure ${code}`, error_data: { details: `Smoke failure ${code}` } } });
      }
      const id = `wamid.smoke-campaign-${run}-${++seq}`;
      sent.push({ id, to: body.to, body });
      return json(200, { messaging_product: 'whatsapp', contacts: [], messages: [{ id }] });
    }
    if (req.method === 'POST' && /\/media$/.test(url)) return json(200, { id: `media-up-${++seq}` });
    res.writeHead(404).end();
  });
});

async function webhook(value) {
  const raw = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ id: 'WABA', changes: [{ field: 'messages', value }] }] });
  const res = await fetch(`${BASE}/webhooks/whatsapp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-hub-signature-256': `sha256=${createHmac('sha256', APP_SECRET).update(raw).digest('hex')}` },
    body: raw,
  });
  return res.status;
}
const ts = () => String(Math.floor(Date.now() / 1000));
const metadata = { display_phone_number: '15550000000', phone_number_id: WACRM_SENDER };
const status = (wamid, s, recipient, extra = {}) =>
  webhook({ messaging_product: 'whatsapp', metadata, statuses: [{ id: wamid, status: s, timestamp: ts(), recipient_id: recipient, ...extra }] });
const failStatus = (wamid, recipient, code) =>
  status(wamid, 'failed', recipient, { errors: [{ code, title: `Smoke ${code}`, error_data: { details: `Smoke ${code}` } }] });
const reply = (from, message) =>
  webhook({ messaging_product: 'whatsapp', metadata, contacts: [{ profile: { name: 'Smoke' }, wa_id: from }], messages: [{ from, id: `wamid.in-${run}-${++seq}`, timestamp: ts(), ...message }] });

const db = new pg.Client({ connectionString: dbUrl });
const q = async (sql, params) => (await db.query(sql, params)).rows;

async function waitFor(fn, ms = 30_000, every = 200) {
  const until = Date.now() + ms;
  let v = await fn();
  while (!v && Date.now() < until) {
    await sleep(every);
    v = await fn();
  }
  return v;
}

/**
 * Stores by SQL: [{ id, phone }] in order, `phone` being the number a message goes to. Later rows are
 * created later (the duplicate rule keeps the oldest). Two stores can't share a business number
 * (uq_business_phone_full), so a duplicate is a store whose marketing-only WhatsApp number
 * (`extra.whatsapp`) is another store's.
 */
async function makeStores(prefix, phones, extra = {}) {
  const rows = await q(
    `insert into business (slug, name, city, country_code, phone_number, whatsapp_phone, timezone, created_at,
                           whatsapp_opted_out, whatsapp_invalid)
     select $1 || '-' || p.n, $2 || ' ' || p.n, $3, '91', substr(p.phone, 3), p.wa, 'Asia/Kolkata',
            now() + make_interval(secs => p.n / 1000.0 + $4), $5, $6
       from unnest($7::text[], $8::text[]) with ordinality as p(phone, wa, n)
     returning id, coalesce(nullif(whatsapp_phone, ''), phone_full) as phone`,
    [
      `camp-${prefix}-${run}`,
      `Campaign ${prefix} ${run}`,
      CITY,
      extra.later ?? 0,
      extra.optedOut ?? false,
      extra.invalid ?? false,
      phones,
      extra.whatsapp ?? phones.map(() => null),
    ],
  );
  return rows;
}

/** The current message of a store in a campaign. */
async function messageOf(campaignId, businessId) {
  const [r] = await q(
    `select r.id as rid, r.state, r.attempts, r.not_before, r.batch_id, m.id, m.wamid, m.status, m.error_code
       from wacrm_campaign_recipient r left join whatsapp_message m on m.id = r.message_id
      where r.campaign_id = $1 and r.business_id = $2`,
    [campaignId, businessId],
  );
  return r;
}
/** Waits until the sender has dealt with every message of the campaign (none queued or sending). */
const drained = (campaignId) =>
  waitFor(async () => {
    const [x] = await q(
      `select count(*)::int as n from whatsapp_message m join whatsapp_batch wb on wb.id = m.batch_id
        where wb.campaign_id = $1 and m.status in ('queued', 'sending')`,
      [campaignId],
    );
    return x.n === 0;
  }, 60_000);

/** 'HH:MM' in Kolkata, `minutes` from now. */
function kolkataTime(minutes) {
  return new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hour12: false }).format(
    new Date(Date.now() + minutes * 60_000),
  );
}
const kolkataToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date());
/** A batch time `minutes` from now, as the wizard writes it: the date and time in Kolkata. */
function kolkataSlot(minutes) {
  const at = new Date(Date.now() + minutes * 60_000);
  return { date: new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(at), time: kolkataTime(minutes) };
}
/** 'YYYY-MM-DD' plus n calendar days. */
const plusDays = (date, n) => {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
};

async function main() {
  await new Promise((r) => stub.listen(STUB_PORT, r));
  await db.connect();

  console.log('SETUP');
  // Earlier runs' sends must not use up this run's daily cap (the database is a throwaway).
  await q(`update whatsapp_message set sent_at = sent_at - interval '2 days' where sent_at > now() - interval '24 hours'`);
  // A 'network' failure counts from failed_at (it may have reached Meta): an earlier run's too.
  await q(`update whatsapp_message set failed_at = failed_at - interval '2 days' where failed_at > now() - interval '24 hours'`);
  await q(`update whatsapp_message set status = 'cancelled' where status in ('queued', 'sending')`);
  await q(`update wacrm_message set created_at = created_at - interval '2 days' where created_at > now() - interval '24 hours'`);
  // Earlier runs' batches still to go become by hand, so the scheduler doesn't spend this run's cap.
  await q(`update wacrm_campaign_batch set scheduled_at = null where scheduled_at is not null and started_at is null`);
  const login = await call('POST', '/admin/auth/login', { body: { mobile: ADMIN_MOBILE, password: ADMIN_PASSWORD } });
  ok(login.status === 200 && login.json.token, `the platform owner logs in (${login.status})`);
  const owner = login.json.token;
  const empMobile = `9198${run}0`.slice(0, 12);
  const emp = await call('POST', '/admin/admins', { token: owner, body: { name: `Campaign emp ${run}`, mobile: empMobile, password: 'smoke-pass-1' } });
  const employee = (await call('POST', '/admin/auth/login', { body: { mobile: empMobile, password: 'smoke-pass-1' } })).json.token;
  ok(emp.status === 201 && !!employee, `an employee admin (${emp.status})`);

  const [tpl] = await q(
    `insert into wacrm_template (name, language, category, header_type, header_content, body_text, buttons, status, sample_values)
     values ($1, 'en', 'Marketing', 'text', 'TejoTime for {{1}}', 'Hello {{1}}, a Diwali offer for {{2}}', $2::jsonb, 'APPROVED', '{}'::jsonb)
     returning id`,
    [TEMPLATE, JSON.stringify([{ type: 'URL', text: 'Open page', url: 'https://www.tejotime.com/{{1}}' }])],
  );
  // Every slot, not the body alone (client 2026-12-24): the text header's {{1}}, the body's two,
  // and the URL button's {{1}}, which takes the store's number alone (Meta appends it to the link).
  const variables = {
    header: { type: 'field', value: 'company' },
    1: { type: 'field', value: 'company' },
    2: { type: 'field', value: 'city' },
    button_0: { type: 'field', value: 'store_number' },
  };

  console.log('OWNER ONLY');
  for (const [m, p] of [['GET', '/campaigns'], ['POST', '/campaigns/audience'], ['GET', `/campaigns/${randomUUID()}`]]) {
    const none = await cr(m, p, { body: m === 'POST' ? {} : undefined });
    const e = await cr(m, p, { token: employee, body: m === 'POST' ? {} : undefined });
    ok(none.status === 401 && e.status === 403, `${m} ${p}: 401 without a token, 403 for an employee (${none.status}, ${e.status})`);
  }

  // ── The small campaign: every send, status, reply and retry rule ────────────────────────────────
  console.log('SMALL CAMPAIGN: ORDER, SENDING, STATUSES');
  const keys = ['s1', 's2', 'f26', 'f00', 'f49', 'f48', 'fdel', 'fbad'];
  const smallRows = await makeStores('small', keys.map((_, i) => num(1, i)));
  const S = Object.fromEntries(keys.map((k, i) => [k, smallRows[i]]));
  FAIL_AT_SEND.set(S.f26.phone, '131026');
  FAIL_AT_SEND.set(S.f00.phone, '131000');
  FAIL_AT_SEND.set(S.fbad.phone, '133010');

  const sReq = randomUUID();
  const createS = await cr('POST', '/campaigns', {
    token: owner,
    body: { name: `Small ${run}`, template_id: tpl.id, contactIds: smallRows.map((s) => s.id), variables, batchSize: 2, requestId: sReq },
  });
  const small = createS.json.campaign;
  ok(createS.status === 201 && small?.total === 8 && small?.status === 'draft', `created: 8 stores, draft (${createS.status}, ${small?.total}, ${small?.status})`);
  const sb = createS.json.batches ?? [];
  ok(sb.length === 4 && sb.every((b) => b.size === 2 && b.counts.recipients === 2), `4 batches of 2 (${sb.map((b) => b.size)})`);
  ok(sb.every((b) => b.ready === 2), `Send now is offered on every batch: each has 2 stores ready (${sb.map((b) => b.ready)})`);
  const sId = small.id;
  const batchOf = Object.fromEntries((await q(
    `select r.business_id, cb.batch_no from wacrm_campaign_recipient r join wacrm_campaign_batch cb on cb.id = r.batch_id where r.campaign_id = $1`,
    [sId],
  )).map((r) => [r.business_id, r.batch_no]));
  ok(keys.every((k, i) => batchOf[S[k].id] === Math.floor(i / 2) + 1), 'the stores split in order: 1–2 in Batch 1, 3–4 in Batch 2…');


  const b1 = await cr('POST', `/campaigns/${sId}/batches/${sb[0].id}/send`, { token: owner, body: {} });
  ok(b1.status === 200 && b1.json.result?.sent === 2, `Batch 1 sent: 2 queued (${b1.status}, ${b1.json.result?.sent})`);
  ok(b1.json.campaign?.status === 'active', `the campaign is active (${b1.json.campaign?.status})`);
  await drained(sId);
  const toS1 = sent.find((x) => x.to === S.s1.phone);
  const partOf = (type) => (toS1?.body?.template?.components ?? []).find((c) => c.type === type);
  const params = partOf('body')?.parameters?.map((p) => p.text);
  ok(toS1?.body?.template?.name === TEMPLATE && params?.[0] === `Campaign small ${run} 1` && params?.[1] === CITY, `the store's own values reach Meta (${JSON.stringify(params)})`);
  const s1Header = partOf('header')?.parameters?.[0]?.text;
  const s1Btn = partOf('button');
  ok(
    s1Header === `Campaign small ${run} 1` && s1Btn?.sub_type === 'url' && s1Btn?.index === '0' && s1Btn?.parameters?.[0]?.text === S.s1.phone,
    `the header and the URL button get the store's own values too: its name, and its number alone for the link (${s1Header}, ${s1Btn?.sub_type} ${s1Btn?.index} ${s1Btn?.parameters?.[0]?.text})`,
  );
  const [wb] = await q(`select source, campaign_id from whatsapp_batch where campaign_id = $1 limit 1`, [sId]);
  ok(wb?.source === 'wacrm_campaign', `sent as a WhatsApp Messaging batch with source 'wacrm_campaign' (${wb?.source})`);
  const readyAfter1 = (await cr('GET', `/campaigns/${sId}`, { token: owner })).json.batches?.map((b) => b.ready) ?? [];
  ok(readyAfter1.join(',') === '0,2,2,2', `Batch 1 has none ready now; Send now stays on Batches 2–4 (${readyAfter1})`);
  const again1 = await cr('POST', `/campaigns/${sId}/batches/${sb[0].id}/send`, { token: owner, body: {} });
  ok(
    again1.status === 409 && again1.json.error?.code === 'NOTHING_TO_SEND' && again1.json.error?.message === 'Batch 1 has nothing left to send.',
    `Send now on Batch 1 again: NOTHING_TO_SEND, naming it (${again1.status} ${again1.json.error?.message})`,
  );

  const m1 = await messageOf(sId, S.s1.id);
  const m2 = await messageOf(sId, S.s2.id);
  await status(m1.wamid, 'delivered', S.s1.phone);
  await status(m1.wamid, 'read', S.s1.phone);
  await reply(S.s1.phone, { type: 'button', button: { text: 'Interested', payload: 'WA_INTERESTED' }, context: { id: m1.wamid } });
  await status(m2.wamid, 'delivered', S.s2.phone);
  await reply(S.s2.phone, { type: 'text', text: { body: 'STOP' } });
  const r1 = (await cr('GET', `/campaigns/${sId}/recipients?batchId=${sb[0].id}`, { token: owner })).json.recipients ?? [];
  const rs1 = r1.find((r) => r.contact_id === S.s1.id);
  const rs2 = r1.find((r) => r.contact_id === S.s2.id);
  ok(rs1?.status === 'replied' && rs1?.interested === true && rs1?.reply_text === 'Interested' && !!rs1?.read_at, `Interested: replied, flagged, its words kept (${rs1?.status})`);
  ok(rs2?.opted_out === true && rs2?.status === 'replied', `STOP: the store is opted out (${rs2?.status}, ${rs2?.opted_out})`);
  const [bizS2] = await q('select whatsapp_opted_out, whatsapp_interested from business where id = $1', [S.s2.id]);
  ok(bizS2.whatsapp_opted_out === true, 'and opted out everywhere (business.whatsapp_opted_out)');
  const interested = (await cr('GET', `/campaigns/${sId}/recipients?status=interested`, { token: owner })).json.recipients ?? [];
  ok(interested.length === 1 && interested[0].contact_id === S.s1.id, `the Interested filter (${interested.length})`);

  const b2 = await cr('POST', `/campaigns/${sId}/batches/${sb[1].id}/send`, { token: owner, body: {} });
  ok(b2.status === 200 && b2.json.result?.sent === 2, `Batch 2 sent (${b2.status})`);
  await drained(sId);
  const r2 = (await cr('GET', `/campaigns/${sId}/recipients?batchId=${sb[1].id}`, { token: owner })).json.recipients ?? [];
  const r26 = r2.find((r) => r.contact_id === S.f26.id);
  ok(r26?.status === 'failed' && r26?.error_code === '131026' && /cannot receive|Not on WhatsApp/i.test(r26?.error_reason ?? ''), `131026: failed, with the reason in plain words ("${r26?.error_reason}")`);
  ok(r26?.retry?.kind === 'after' && !!r26?.retry?.at, `131026 waits 24 hours before a retry (${r26?.retry?.kind})`);

  const b3 = await cr('POST', `/campaigns/${sId}/batches/${sb[2].id}/send`, { token: owner, body: {} });
  ok(b3.status === 200 && b3.json.result?.sent === 2, `Batch 3 sent (${b3.status})`);
  await drained(sId);
  const m49 = await messageOf(sId, S.f49.id);
  const m48 = await messageOf(sId, S.f48.id);
  await failStatus(m49.wamid, S.f49.phone, 131049);
  await failStatus(m48.wamid, S.f48.phone, 131048);
  ok((await messageOf(sId, S.f49.id)).error_code === '131049', 'a webhook failure lands on the campaign’s recipient (by wamid)');

  console.log('RETRY RULES');
  // 131049 → Add to next batch: Batch 4 has not started, so it goes there, held for 24 hours.
  const r49 = await messageOf(sId, S.f49.id);
  const toNext = await cr('POST', `/campaigns/${sId}/retry`, { token: owner, body: { recipientIds: [r49.rid], mode: 'next_batch' } });
  const moved49 = await messageOf(sId, S.f49.id);
  ok(toNext.status === 200 && toNext.json.result?.moved === 1, `131049 added to the next batch (${toNext.status})`);
  ok(moved49.batch_id === sb[3].id && moved49.state === 'pending' && moved49.not_before && new Date(moved49.not_before) > new Date(), 'it is in Batch 4, waiting, held for 24 hours');
  const b4 = await cr('POST', `/campaigns/${sId}/batches/${sb[3].id}/send`, { token: owner, body: {} });
  ok(b4.status === 200 && b4.json.result?.sent === 2, `Batch 4 sends its 2 stores, not the held one (${b4.json.result?.sent})`);
  await drained(sId);
  ok((await messageOf(sId, S.f49.id)).state === 'pending', 'the held store is still waiting');
  const held = await cr('POST', `/campaigns/${sId}/batches/${sb[3].id}/send`, { token: owner, body: {} });
  ok(held.status === 409 && held.json.error?.code === 'NOTHING_TO_SEND' && /24 hours/.test(held.json.error?.message ?? ''), `Send now again: nothing can go yet (${held.status})`);
  await q(`update wacrm_campaign_recipient set not_before = now() - interval '1 minute' where id = $1`, [r49.rid]);
  const b4b = await cr('POST', `/campaigns/${sId}/batches/${sb[3].id}/send`, { token: owner, body: {} });
  ok(b4b.status === 200 && b4b.json.result?.sent === 1, `after its 24 hours it goes (${b4b.status}, ${b4b.json.result?.sent})`);
  await drained(sId);
  ok((await messageOf(sId, S.f49.id)).attempts === 2, 'that was its 2nd send');

  // Delivered, then failed: never resent.
  const mdel = await messageOf(sId, S.fdel.id);
  await status(mdel.wamid, 'delivered', S.fdel.phone);
  await failStatus(mdel.wamid, S.fdel.phone, 131000);
  const noDel = await cr('POST', `/campaigns/${sId}/retry`, { token: owner, body: { recipientIds: [mdel.rid], mode: 'now' } });
  ok(noDel.status === 409 && noDel.json.error?.code === 'NOTHING_TO_RETRY', `a store that was delivered is never resent (${noDel.status})`);

  // 131026: refused before 24 hours; once after; a second 131026 is final.
  const r26m = await messageOf(sId, S.f26.id);
  const early = await cr('POST', `/campaigns/${sId}/retry`, { token: owner, body: { recipientIds: [r26m.rid], mode: 'now' } });
  ok(early.status === 409 && /24 hours/.test(early.json.error?.message ?? ''), `131026 within 24 hours: refused, with when (${early.status})`);
  await q(`update whatsapp_message set failed_at = now() - interval '25 hours' where id = $1`, [r26m.id]);
  const again = await cr('POST', `/campaigns/${sId}/retry`, { token: owner, body: { recipientIds: [r26m.rid], mode: 'now' } });
  ok(again.status === 200 && again.json.result?.sent === 1, `after 24 hours: retried once (${again.status})`);
  await drained(sId);
  const u = ((await cr('GET', `/campaigns/${sId}/recipients?status=undeliverable`, { token: owner })).json.recipients ?? []).find((r) => r.contact_id === S.f26.id);
  ok(u?.status === 'undeliverable' && u?.retry?.kind === 'never', `a second 131026: Undeliverable (${u?.status})`);
  const final = await cr('POST', `/campaigns/${sId}/retry`, { token: owner, body: { recipientIds: [r26m.rid], mode: 'now' } });
  ok(final.status === 409, `…and never sent again (${final.status})`);

  // 131000 (retryable at once): at most 3 sends per store.
  const r00 = await messageOf(sId, S.f00.id);
  for (const n of [2, 3]) {
    const r = await cr('POST', `/campaigns/${sId}/retry`, { token: owner, body: { recipientIds: [r00.rid], mode: 'now' } });
    ok(r.status === 200 && r.json.result?.sent === 1, `131000 retried (send ${n})`);
    await drained(sId);
  }
  const fourth = await cr('POST', `/campaigns/${sId}/retry`, { token: owner, body: { recipientIds: [r00.rid], mode: 'now' } });
  ok(fourth.status === 409 && (await messageOf(sId, S.f00.id)).attempts === 3, `a 4th send is refused: 3 at most (${fourth.status})`);

  // "Retry all retryable" leaves out 131048 (and everything above): nothing to do.
  const all = await cr('POST', `/campaigns/${sId}/retry`, { token: owner, body: { all: true, mode: 'now' } });
  ok(all.status === 409 && all.json.error?.code === 'NOTHING_TO_RETRY', `Retry all retryable skips 131048 (${all.status})`);
  const detail = await cr('GET', `/campaigns/${sId}`, { token: owner });
  ok(detail.json.quality_alert?.count === 1 && detail.json.retry?.one_by_one >= 1, `131048 raises the quality alert (${JSON.stringify(detail.json.quality_alert)})`);
  // …but can be retried on its own: into a new retry batch at the end.
  const r48 = await messageOf(sId, S.f48.id);
  const retryBatch = await cr('POST', `/campaigns/${sId}/retry`, { token: owner, body: { recipientIds: [r48.rid], mode: 'new_batch' } });
  const nb = (retryBatch.json.batches ?? []).find((b) => b.batch_no === 5);
  ok(retryBatch.status === 200 && nb?.is_retry === true && nb?.counts?.recipients === 1, `Create retry batch: Batch 5 holds it (${retryBatch.status})`);
  ok(nb?.scheduled_at === null && nb?.status === 'pending', `after a by-hand last batch, the retry batch is by hand too (${nb?.status})`);
  const b5 = await cr('POST', `/campaigns/${sId}/batches/${nb?.id}/send`, { token: owner, body: {} });
  ok(b5.status === 200 && b5.json.result?.sent === 1, `Batch 5 sent (${b5.status})`);
  await drained(sId);
  const once = await q(`select count(*)::int as n from wacrm_campaign_recipient where campaign_id = $1 and business_id = $2`, [sId, S.f48.id]);
  ok(once[0].n === 1, 'the store is still in exactly one batch of the campaign');

  // A bad number: no retry; Mark invalid / Edit contact.
  const rbad = ((await cr('GET', `/campaigns/${sId}/recipients?status=failed`, { token: owner })).json.recipients ?? []).find((r) => r.contact_id === S.fbad.id);
  ok(rbad?.retry?.kind === 'never' && rbad?.retry?.action === 'mark_invalid', `133010: no retry, Mark invalid offered (${rbad?.retry?.reason})`);
  const mi = await cr('POST', `/campaigns/${sId}/recipients/${rbad?.id}/mark-invalid`, { token: owner });
  const [bizBad] = await q('select whatsapp_invalid from business where id = $1', [S.fbad.id]);
  ok(mi.status === 200 && bizBad.whatsapp_invalid === true, `Mark invalid (${mi.status})`);
  const badEdit = await cr('PUT', `/campaigns/${sId}/recipients/${rbad?.id}/whatsapp-number`, { token: owner, body: { phone: '123' } });
  const goodEdit = await cr('PUT', `/campaigns/${sId}/recipients/${rbad?.id}/whatsapp-number`, { token: owner, body: { phone: `+${num(9, 1)}` } });
  ok(badEdit.status === 400 && goodEdit.status === 200, `Edit contact: a bad number is refused, a good one saved (${badEdit.status}, ${goodEdit.status})`);

  const end = (await cr('GET', `/campaigns/${sId}`, { token: owner })).json;
  const c = end.campaign?.counts ?? {};
  ok(end.campaign?.status === 'completed' && c.remaining === 0, `the campaign is completed, 0 remaining (${end.campaign?.status}, ${c.remaining})`);
  ok(c.recipients === 8 && c.replied === 2 && c.interested === 1 && c.opted_out === 1, `header counts: 8 · 2 replied · 1 interested · 1 opted out (${JSON.stringify({ r: c.recipients, rep: c.replied, i: c.interested, o: c.opted_out })})`);
  ok(c.failed >= 3 && c.delivered >= 2, `failed ${c.failed}, delivered ${c.delivered}`);
  const prefill = await cr('GET', `/campaigns/${sId}/prefill`, { token: owner });
  ok(prefill.json.name === `Small ${run} (copy)` && prefill.json.contact_ids?.length === 8 && prefill.json.batch_size === 2, 'Duplicate: the wizard gets its settings and its 8 stores');
  const repeat = await cr('POST', '/campaigns', {
    token: owner,
    body: { name: `Small ${run}`, template_id: tpl.id, contactIds: smallRows.map((s) => s.id), variables, batchSize: 2, requestId: sReq },
  });
  ok(repeat.json.campaign?.id === sId, 'the same requestId is the same campaign');

  console.log('NOT ON BROADCASTS OR THE FAILED LIST');
  const bl = await cr('GET', '/broadcasts', { token: owner });
  ok(bl.status === 200 && !(bl.json.broadcasts ?? []).some((b) => String(b.name).startsWith(`Small ${run}`)), 'Broadcasts lists no campaign send');
  const fl = await call('GET', '/admin/whatsapp/failed', { token: owner });
  ok(fl.status === 200 && Array.isArray(fl.json.data) && !JSON.stringify(fl.json).includes(`Campaign small ${run}`), 'WhatsApp Messaging’s Failed list has no campaign failure');
  // History lists every send (it is the sender's log), under the campaign's name and with its id, so
  // the panel opens the campaign; WhatsApp Messaging's own Cancel would strand the stores as "sent".
  const hist = await call('GET', '/admin/whatsapp/batches', { token: owner });
  const sends = (hist.json.data ?? []).filter((b) => b.campaignId === sId);
  ok(
    hist.status === 200 && sends.length > 0 && sends.every((b) => b.source === 'wacrm_campaign' && String(b.name).startsWith(`Small ${run} · `)),
    `WhatsApp Messaging’s History lists the campaign’s sends by name, with their campaign (${sends.length})`,
  );
  const stopThere = await call('POST', `/admin/whatsapp/batches/${sends[0]?.id}/cancel`, { token: owner });
  ok(stopThere.status === 409 && stopThere.json.error?.code === 'CAMPAIGN_SEND', `…and refuses to cancel one there: that is the campaign’s Pause or Cancel (${stopThere.status})`);

  // ── A time for each batch, on our own scheduler (0059) ──────────────────────────────────────────
  console.log('A TIME FOR EACH BATCH');
  const schedRows = await makeStores('sched', [0, 1, 2].map((i) => num(2, i)));
  // Batch 3's store fails at send (131000, retryable), for the retry batch's time below.
  FAIL_AT_SEND.set(schedRows[2].phone, '131000');
  const ord = await cr('POST', '/campaigns/audience', {
    token: owner,
    body: { contactIds: schedRows.map((s) => s.id), template_id: tpl.id, skipAlreadyReceived: true, withOrder: true },
  });
  ok(ord.status === 200 && ord.json.order?.length === 3, `the audience in batch order (withOrder): ${ord.json.order?.length} stores`);
  // 0058's autoSend / sendTime on CREATE are a 400: proven by wacrm-campaigns-routes.test.ts, not
  // here, because create shares the 30-an-hour batch limiter and this script needs all 30. The PATCH
  // half (wacrmWrite) is checked below with the rename.

  // Batch 1 at the next minute, Batch 2 by hand, Batch 3 at the next minute too.
  const soon = kolkataSlot(new Date().getSeconds() > 45 ? 2 : 1);
  const createA = await cr('POST', '/campaigns', {
    token: owner,
    body: { name: `Sched ${run}`, template_id: tpl.id, contactIds: schedRows.map((s) => s.id), variables, batchSize: 1, timezone: TZ, schedule: [soon, null, soon] },
  });
  const aId = createA.json.campaign?.id;
  const ab = createA.json.batches ?? [];
  ok(createA.status === 201 && ab.map((b) => b.status).join(',') === 'scheduled,pending,scheduled', `3 batches: scheduled, by hand, scheduled (${ab.map((b) => b.status)})`);
  ok(
    ab[0]?.scheduled_date === soon.date && ab[0]?.scheduled_time === soon.time && ab[1]?.scheduled_at === null && ab[2]?.scheduled_time === soon.time,
    `the times echo back in the campaign's zone (${ab[0]?.scheduled_date} ${ab[0]?.scheduled_time})`,
  );
  const batchNoOf = Object.fromEntries((await q(
    `select r.business_id, cb.batch_no from wacrm_campaign_recipient r join wacrm_campaign_batch cb on cb.id = r.batch_id where r.campaign_id = $1`,
    [aId],
  )).map((r) => [r.business_id, r.batch_no]));
  ok((ord.json.order ?? []).every((id, i) => batchNoOf[id] === i + 1), 'each store is in the batch the wizard showed it in (withOrder, chunked by the batch size)');

  const started = await waitFor(async () => (await q('select started_at from wacrm_campaign_batch where id = $1', [ab[0].id]))[0].started_at, 190_000, 2000);
  ok(!!started, 'the sweep sent Batch 1 at its time, with nobody clicking');
  // Until 2026-12-14 Batch 3 waited here for the by-hand Batch 2. Batches no longer wait for each other.
  const b3went = await waitFor(async () => (await q('select started_at from wacrm_campaign_batch where id = $1', [ab[2].id]))[0].started_at, 70_000, 2000);
  const [b2wait] = await q('select started_at from wacrm_campaign_batch where id = $1', [ab[1].id]);
  ok(!!b3went && !b2wait.started_at, "Batch 3's time came too, and it went, while Batch 2, by hand, still waits for Send now");
  const aDetail = (await cr('GET', `/campaigns/${aId}`, { token: owner })).json;
  ok(
    aDetail.batches?.[1]?.ready === 1 && aDetail.campaign?.next_scheduled_at === null,
    `left: Batch 2, by hand, with Send now on it; nothing goes by itself (${aDetail.campaign?.next_scheduled_at})`,
  );

  const startedEdit = await cr('PATCH', `/campaigns/${aId}/schedule`, { token: owner, body: { batches: [{ id: ab[0].id, date: soon.date, time: '23:00' }] } });
  ok(startedEdit.status === 409 && startedEdit.json.error?.code === 'BATCH_STARTED', `a started batch can't be moved (${startedEdit.status})`);
  const foreign = await cr('PATCH', `/campaigns/${aId}/schedule`, { token: owner, body: { batches: [{ id: sb[1].id, date: soon.date, time: '23:00' }] } });
  ok(foreign.status === 404, `another campaign's batch is a 404 (${foreign.status})`);
  const half = await cr('PATCH', `/campaigns/${aId}/schedule`, { token: owner, body: { batches: [{ id: ab[1].id, date: null, time: '10:00' }] } });
  ok(half.status === 400, `a time without a date is a 400 (${half.status})`);

  const send2 = await cr('POST', `/campaigns/${aId}/batches/${ab[1].id}/send`, { token: owner, body: {} });
  ok(send2.status === 200 && send2.json.result?.sent === 1, `Send now on Batch 2 (${send2.status})`);
  await drained(aId);

  // "Create retry batch" for Batch 3's failure: the day after the last batch, at its time.
  const r3 = await messageOf(aId, schedRows[2].id);
  const rb = await cr('POST', `/campaigns/${aId}/retry`, { token: owner, body: { recipientIds: [r3.rid], mode: 'new_batch' } });
  const retry4 = (rb.json.batches ?? []).find((b) => b.batch_no === 4);
  ok(
    rb.status === 200 && retry4?.status === 'scheduled' && retry4?.scheduled_date === plusDays(soon.date, 1) && retry4?.scheduled_time === soon.time,
    `the retry batch goes the day after the last batch, at its time (${retry4?.scheduled_date} ${retry4?.scheduled_time})`,
  );
  const nextWeek = plusDays(kolkataToday(), 7);
  const moved = await cr('PATCH', `/campaigns/${aId}/schedule`, { token: owner, body: { batches: [{ id: retry4?.id, date: nextWeek, time: '09:00' }] } });
  const m4 = (moved.json.batches ?? []).find((b) => b.batch_no === 4);
  ok(moved.status === 200 && m4?.scheduled_date === nextWeek && m4?.scheduled_time === '09:00', `Change time: Batch 4 on ${nextWeek} at 09:00 (${moved.status})`);
  const zoned = await cr('PATCH', `/campaigns/${aId}/schedule`, { token: owner, body: { timezone: 'America/New_York' } });
  const z4 = (zoned.json.batches ?? []).find((b) => b.batch_no === 4);
  ok(
    zoned.status === 200 && zoned.json.campaign?.timezone === 'America/New_York' && z4?.scheduled_date === nextWeek && z4?.scheduled_time === '09:00',
    `a new time zone keeps 09:00 at 09:00 (${z4?.scheduled_date} ${z4?.scheduled_time})`,
  );
  ok(new Date(z4?.scheduled_at).getTime() - new Date(m4?.scheduled_at).getTime() >= 9.5 * 3600_000, '…so the instant moves (Kolkata to New York: 9.5 or 10.5 hours later)');

  console.log('CANCEL');
  const cancel = await cr('POST', `/campaigns/${aId}/cancel`, { token: owner });
  ok(cancel.status === 200 && cancel.json.campaign?.status === 'cancelled' && cancel.json.campaign?.counts?.cancelled === 1, `cancelled: the retry batch's waiting store too (${cancel.json.campaign?.counts?.cancelled})`);
  const afterCancel = await cr('POST', `/campaigns/${aId}/batches/${retry4?.id}/send`, { token: owner, body: {} });
  ok(afterCancel.status === 409 && afterCancel.json.error?.code === 'CAMPAIGN_CANCELLED', `nothing is sent after Cancel (${afterCancel.status})`);
  const closedEdit = await cr('PATCH', `/campaigns/${aId}/schedule`, { token: owner, body: { batches: [{ id: retry4?.id, date: nextWeek, time: '10:00' }] } });
  ok(closedEdit.status === 409 && closedEdit.json.error?.code === 'CAMPAIGN_CLOSED', `a cancelled campaign's times can't change (${closedEdit.status})`);

  // ── 1,100 stores ──────────────────────────────────────────────────────────────────────────────
  console.log('1,100 STORES: BATCHES 1–6, EXCLUSIONS');
  const bigRows = await makeStores('big', Array.from({ length: 1100 }, (_, i) => bigNum(i)));
  const optedOut = await makeStores('opted', Array.from({ length: 10 }, (_, i) => num(3, i)), { optedOut: true });
  const invalid = await makeStores('invalid', Array.from({ length: 5 }, (_, i) => num(4, i)), { invalid: true });
  const dups = await makeStores('dup', [0, 1, 2].map((i) => num(6, i)), { later: 5, whatsapp: [0, 1, 2].map((i) => bigNum(i)) });
  const recv = await makeStores('recv', [0, 1].map((i) => num(5, i)));
  // The two "already received" stores got this template before (a delivered message 3 days ago).
  const [oldBatch] = await q(`insert into whatsapp_batch (template_name, status, total, source) values ($1, 'completed', 2, 'messaging') returning id`, [TEMPLATE]);
  await q(
    `insert into whatsapp_message (batch_id, business_id, phone, template_name, language, status, wamid, sent_at, delivered_at)
     select $1, x.id, x.phone, $2, 'en', 'delivered', 'wamid.old-' || x.phone || '-' || $3, now() - interval '3 days', now() - interval '3 days'
       from unnest($4::uuid[], $5::text[]) as x(id, phone)`,
    [oldBatch.id, TEMPLATE, run, recv.map((r) => r.id), recv.map((r) => r.phone)],
  );
  const ticked = [...bigRows, ...optedOut, ...invalid, ...dups, ...recv].map((s) => s.id);
  ok(ticked.length === 1120, `1,120 stores ticked (${ticked.length})`);

  const preview = await cr('POST', '/campaigns/audience', { token: owner, body: { contactIds: ticked, template_id: tpl.id, skipAlreadyReceived: true } });
  const ex = preview.json.excluded ?? {};
  ok(preview.status === 200 && preview.json.count === 1100, `1,100 selected (${preview.json.count})`);
  ok(ex.opted_out === 10 && ex.invalid === 5 && ex.duplicate === 3 && ex.already_received === 2, `20 removed: 10 opted out, 5 invalid, 3 duplicates, 2 already received (${JSON.stringify(ex)})`);
  ok(preview.json.cost?.messages === 1100 && preview.json.cost?.totalInr > 0, `estimated cost for 1,100 messages: ₹${preview.json.cost?.totalInr}`);
  const keep = await cr('POST', '/campaigns/audience', { token: owner, body: { contactIds: ticked, template_id: tpl.id, skipAlreadyReceived: false } });
  ok(keep.json.count === 1102 && keep.json.excluded?.already_received === 0, `with "already received" off, they stay (${keep.json.count})`);

  const createBig = await cr('POST', '/campaigns', {
    token: owner,
    body: { name: `Big ${run}`, template_id: tpl.id, contactIds: ticked, variables, batchSize: 200 },
  });
  const big = createBig.json.campaign;
  const bb = createBig.json.batches ?? [];
  ok(createBig.status === 201 && big?.total === 1100, `the campaign has 1,100 stores (${createBig.status}, ${big?.total})`);
  ok(bb.map((b) => b.counts.recipients).join(',') === '200,200,200,200,200,100', `Batches 1–6: ${bb.map((b) => b.counts.recipients).join(', ')}`);
  const [one] = await q(
    `select count(*)::int as n, count(distinct business_id)::int as stores from wacrm_campaign_recipient where campaign_id = $1`,
    [big.id],
  );
  ok(one.n === 1100 && one.stores === 1100, 'each store is in exactly one batch');
  ok(big.counts?.remaining === 1100 && big.excluded?.duplicate === 3, 'Remaining 1,100; the exclusions are kept on the campaign');
  ok(bb.every((b) => b.scheduled_at === null && b.status === 'pending'), 'made without a schedule: every batch by hand, nothing goes by itself');

  console.log('PAUSE AND RESUME');
  const sendBig1 = await cr('POST', `/campaigns/${big.id}/batches/${bb[0].id}/send`, { token: owner, body: {} });
  const paused = await cr('POST', `/campaigns/${big.id}/pause`, { token: owner });
  ok(sendBig1.status === 200 && sendBig1.json.result?.sent === 200, `Batch 1: 200 queued (${sendBig1.json.result?.sent})`);
  ok(paused.status === 200 && paused.json.campaign?.status === 'paused', `paused (${paused.json.campaign?.status})`);
  await drained(big.id);
  const [back] = await q(
    `select count(*) filter (where state = 'pending')::int as pending, count(*) filter (where state = 'pending' and attempts = 0)::int as fresh
       from wacrm_campaign_recipient where campaign_id = $1 and batch_id = $2`,
    [big.id, bb[0].id],
  );
  ok(back.pending > 0 && back.fresh === back.pending, `what was still queued is waiting again, the try not counted (${back.pending})`);
  const whilePaused = await cr('POST', `/campaigns/${big.id}/batches/${bb[0].id}/send`, { token: owner, body: {} });
  ok(whilePaused.status === 409 && whilePaused.json.error?.code === 'CAMPAIGN_PAUSED', `Send now while paused: refused (${whilePaused.status})`);
  const resumed = await cr('POST', `/campaigns/${big.id}/resume`, { token: owner });
  ok(
    resumed.status === 200 && resumed.json.campaign?.status === 'active' && resumed.json.batches?.[0]?.ready === back.pending,
    `resumed; Batch 1 has its ${back.pending} stores ready again`,
  );

  // The client's case (2026-12-14): Batch 1 still has stores waiting, and Batch 2 is sent anyway.
  console.log('BATCH 2 WHILE BATCH 1 STILL HAS STORES WAITING');
  const send2big = await cr('POST', `/campaigns/${big.id}/batches/${bb[1].id}/send`, { token: owner, body: {} });
  ok(send2big.status === 200 && send2big.json.result?.sent === 200, `Batch 2: 200 queued, with Batch 1's ${back.pending} still waiting (${send2big.status} ${send2big.json.error?.message ?? ''})`);
  await drained(big.id);

  console.log('THE DAILY CAP: BATCH 3 GETS ONLY WHAT IS LEFT');
  const cap = (await cr('GET', '/campaigns/daily-cap', { token: owner })).json;
  ok(cap.cap === DAILY_CAP && cap.remaining < 200 && cap.remaining > 0, `${cap.used} of ${cap.cap} used in 24 hours, ${cap.remaining} left`);
  const quota = (await cr('GET', `/campaigns/${big.id}/batches/${bb[2].id}/quota`, { token: owner })).json;
  ok(quota.needed === 200 && quota.fits === false && quota.remaining === cap.remaining, `Batch 3 needs 200, ${quota.remaining} left: it does not fit`);
  const over = await cr('POST', `/campaigns/${big.id}/batches/${bb[2].id}/send`, { token: owner, body: {} });
  const det = Object.fromEntries((over.json.error?.details ?? []).map((d) => [d.field, Number(d.rule)]));
  ok(over.status === 409 && over.json.error?.code === 'DAILY_LIMIT' && det.remaining === cap.remaining && det.needed === 200, `DAILY_LIMIT with the numbers (${JSON.stringify(det)})`);
  const only = await cr('POST', `/campaigns/${big.id}/batches/${bb[2].id}/send`, { token: owner, body: { limit: cap.remaining } });
  ok(only.status === 200 && only.json.result?.sent === cap.remaining && only.json.result?.held === 200 - cap.remaining, `Send only ${cap.remaining} now: ${only.json.result?.sent} sent, ${only.json.result?.held} wait`);
  const b3row = (only.json.batches ?? []).find((b) => b.batch_no === 3);
  ok(b3row?.counts?.pending === 200 - cap.remaining, `Batch 3 keeps ${b3row?.counts?.pending} waiting`);
  await drained(big.id);
  const afterOnly = (await cr('GET', `/campaigns/${big.id}`, { token: owner })).json;
  const leftBig = 1100 - (200 - back.pending) - 200 - cap.remaining;
  ok(afterOnly.campaign?.counts?.remaining === leftBig, `Remaining: ${afterOnly.campaign?.counts?.remaining} (= 1,100 − ${200 - back.pending} − 200 − ${cap.remaining})`);
  const readyBig = (afterOnly.batches ?? []).map((b) => b.ready);
  ok(
    readyBig.join(',') === [back.pending, 0, 200 - cap.remaining, 200, 200, 100].join(','),
    `Send now stays on Batches 1 and 3–6, each with what it has left (${readyBig})`,
  );
  const full = (await cr('GET', '/campaigns/daily-cap', { token: owner })).json;
  ok(full.remaining === 0, `the cap is now used up (${full.used} of ${full.cap})`);

  // Meta's limit counts the numbers a business can DELIVER to (docs/wacrm.md §8a, 2026-12-25), so a
  // message Meta accepted and then reported failed frees its number. One delivered first and failed
  // after still counts, and so does a send that broke on our side (it may have reached Meta). Here
  // every batch of this run is by hand or cancelled, so the sweep can't move the count; only reads
  // and signed webhooks, none of the hour's 30 batch sends.
  console.log('THE DAILY CAP: A FAILED MESSAGE FREES ITS NUMBER');
  const four = await q(
    `select m.id, m.wamid, m.phone from whatsapp_message m join whatsapp_batch wb on wb.id = m.batch_id
      where wb.campaign_id = $1 and m.status = 'sent' and m.sent_at > now() - interval '24 hours'
      order by m.sent_at desc, m.id limit 4`,
    [big.id],
  );
  ok(four.length === 4, `4 of the big campaign's sent messages to fail (${four.length})`);
  const [fA, fB, fC, fD] = four;
  const capNow = async () => (await cr('GET', '/campaigns/daily-cap', { token: owner })).json;
  const landed = (id, s) => waitFor(async () => (await q('select status from whatsapp_message where id = $1', [id]))[0]?.status === s, 10_000);
  const used0 = (await capNow()).used;
  await failStatus(fA.wamid, fA.phone, 131026);
  await landed(fA.id, 'failed');
  const usedA = (await capNow()).used;
  ok(usedA === used0 - 1, `131026 by webhook, never delivered: its number no longer counts (${used0} → ${usedA})`);
  await failStatus(fB.wamid, fB.phone, 131049);
  await landed(fB.id, 'failed');
  const usedB = (await capNow()).used;
  ok(usedB === used0 - 2, `131049 by webhook, never delivered: one more freed (${usedA} → ${usedB})`);
  await status(fC.wamid, 'delivered', fC.phone);
  await landed(fC.id, 'delivered');
  await failStatus(fC.wamid, fC.phone, 131000);
  await landed(fC.id, 'failed');
  const usedC = (await capNow()).used;
  ok(usedC === usedB, `delivered, then failed: it reached the store, so it still counts (${usedC})`);
  // A send that broke between us and Meta ('network'; 'interrupted' by a restart) never got a
  // sent_at, but Meta may have it: counted by when it failed.
  await q(`update whatsapp_message set status = 'failed', error_code = 'network', sent_at = null, failed_at = now() where id = $1`, [fD.id]);
  const capD = await capNow();
  ok(capD.used === usedB, `a 'network' failure may have reached Meta: it still counts (${capD.used})`);
  const quotaD = (await cr('GET', `/campaigns/${big.id}/batches/${bb[2].id}/quota`, { token: owner })).json;
  ok(
    capD.remaining === Math.max(0, capD.cap - capD.used) && quotaD.remaining === capD.remaining && capD.remaining === full.remaining + 2,
    `the two freed numbers are room again, for Send now too (${capD.remaining} left; Batch 3's quota: ${quotaD.remaining})`,
  );

  console.log('TIMES FOR THE REST, WHILE BATCHES 1 AND 3 STILL HAVE STORES WAITING');
  // Batches 4–6 from tomorrow at 10:00, a day apart ("Reschedule the rest" sends exactly this).
  const tomorrow = plusDays(kolkataToday(), 1);
  const rest = await cr('PATCH', `/campaigns/${big.id}/schedule`, {
    token: owner,
    body: { batches: bb.slice(3).map((b, i) => ({ id: b.id, date: plusDays(tomorrow, i), time: '10:00' })) },
  });
  const rb46 = (rest.json.batches ?? []).slice(3);
  ok(
    rest.status === 200 && rb46.map((b) => `${b.scheduled_date} ${b.scheduled_time}`).join(',') === [0, 1, 2].map((i) => `${plusDays(tomorrow, i)} 10:00`).join(','),
    `Batches 4–6 a day apart from ${tomorrow} 10:00`,
  );
  ok(
    rb46.every((b) => b.status === 'scheduled') && rest.json.campaign?.next_scheduled_at === rb46[0]?.scheduled_at,
    `Batch 4 goes by itself tomorrow, though Batches 1 and 3 still have stores waiting (${rest.json.campaign?.next_scheduled_at})`,
  );
  const renamed = await cr('PATCH', `/campaigns/${big.id}`, { token: owner, body: { name: `  Big ${run} renamed  ` } });
  const oldPatch = await cr('PATCH', `/campaigns/${big.id}`, { token: owner, body: { autoSend: false } });
  ok(renamed.status === 200 && renamed.json.campaign?.name === `Big ${run} renamed` && oldPatch.status === 400, `rename works; 0058's autoSend is a 400 (${renamed.status}, ${oldPatch.status})`);
  // The pencil by the campaign's name (2026-12-18): only the name changes, and a blank one is refused.
  const plan = (d) => JSON.stringify([d.campaign?.status, (d.batches ?? []).map((b) => [b.id, b.batch_no, b.scheduled_at, b.counts.recipients])]);
  ok((renamed.json.batches ?? []).length === 6 && plan(renamed.json) === plan(rest.json), 'and leaves the status, the batches, their times and their stores as they were');
  const blank = await cr('PATCH', `/campaigns/${big.id}`, { token: owner, body: { name: '   ' } });
  const kept = await cr('GET', `/campaigns/${big.id}`, { token: owner });
  ok(blank.status === 400 && kept.json.campaign?.name === `Big ${run} renamed`, `a blank name is a 400 and the name stays (${blank.status})`);

  const list = await cr('GET', '/campaigns', { token: owner });
  const row = (list.json.campaigns ?? []).find((x) => x.id === big.id);
  ok(list.status === 200 && row?.batches_total === 6 && row?.counts?.sent >= 0 && row?.template_name === TEMPLATE, `the list shows it: ${row?.batches_done}/${row?.batches_total} batches done`);

  console.log('BOOK-KEEPING');
  const [undeliv] = await waitFor(async () => {
    const r = await q(`select state from wacrm_campaign_recipient where campaign_id = $1 and business_id = $2 and state = 'undeliverable'`, [sId, S.f26.id]);
    return r.length ? r : null;
  }, 70_000, 2000) ?? [];
  ok(undeliv?.state === 'undeliverable', 'the sweep wrote Undeliverable for the second 131026');
  const [sDone] = await q(`select status, completed_at, quality_alert_at from wacrm_campaign where id = $1`, [sId]);
  ok(sDone.status === 'completed' && !!sDone.completed_at && !!sDone.quality_alert_at, `the small campaign is stamped completed, with its quality alert (${sDone.status})`);

  // The Interested and STOP replies opened inbox chats nobody answers. Closed, they leave the
  // dashboard's reply queue (6 rows), which smoke-wacrm.mjs checks on the same database.
  await q(`update wacrm_conversation set status = 'closed', updated_at = now() where business_id = any($1::uuid[])`, [[S.s1.id, S.s2.id]]);
  // Batches 3–6 of the big campaign are timed from tomorrow: cancelled, nothing of it goes later.
  const bigCancel = await cr('POST', `/campaigns/${big.id}/cancel`, { token: owner });
  ok(bigCancel.status === 200, `the big campaign is cancelled at the end (${bigCancel.status})`);
}

main()
  .catch((err) => {
    fail++;
    console.error('  ✗ FAIL: threw', err);
  })
  .finally(async () => {
    await db.end().catch(() => {});
    stub.close();
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
  });
