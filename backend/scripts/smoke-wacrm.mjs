// End-to-end smoke test for WACRM (docs/wacrm.md): the WhatsApp CRM inside the admin panel, over
// real HTTP against a running API and a migrated throwaway database, which this script also reads
// and writes (to make a second owner admin, to opt a store out, and to check what was stored).
//
// No message can leave the machine: the script runs its own stand-in for Meta's Graph API (messages,
// media, template list/create/delete) and the API under test is pointed at it with
// WHATSAPP_API_BASE_URL. Store numbers are +91 5… (no Indian mobile starts with 5) and +1 555….
//
// RUNNING IT
//   cd backend
//   DATABASE_URL=<throwaway> npm run migrate          (a seed is not needed; the demo admin comes from migrate)
//   DATABASE_URL=<throwaway> PORT=8081 SMS_ENABLED=false WHATSAPP_ENABLED=false \
//     WHATSAPP_API_BASE_URL=http://localhost:8790 WHATSAPP_ACCESS_TOKEN=smoke \
//     WHATSAPP_PHONE_NUMBER_ID=smoke WHATSAPP_MARKETING_PHONE_NUMBER_ID=smoke-marketing \
//     WHATSAPP_WABA_ID=smoke-waba WHATSAPP_APP_SECRET=smoke-app-secret WHATSAPP_WEBHOOK_VERIFY_TOKEN=smoke-verify \
//     WHATSAPP_TEST_TO= WHATSAPP_MARKETING_SEND_INTERVAL_MS=50 \
//     S3_ENDPOINT=http://127.0.0.1:9 S3_ACCESS_KEY_ID=smoke S3_SECRET_ACCESS_KEY=smoke S3_BUCKET=smoke \
//     AUTOFILL_API_KEY=smoke NODE_OPTIONS="--import ./scripts/smoke-groq-standin.mjs" \
//     npm run dev
//   SMOKE_BASE_URL=http://localhost:8081/api/v1 SMOKE_DATABASE_URL=<the same throwaway> node scripts/smoke-wacrm.mjs
//
// S3 points nowhere on purpose: nothing may be written to a real bucket. So an inbound photo is NOT
// copied to the bucket here; it is served from "Meta" on demand instead, which is what the panel does
// until the copy lands (the copy itself needs a bucket and is not proven by this script).
//
// No prompt leaves the machine either: the AI auto-reply's model is a stand-in too (SMOKE_AI_STUB_PORT,
// 8791). The API calls Groq at a fixed address, so scripts/smoke-groq-standin.mjs, preloaded through
// NODE_OPTIONS, redirects that address to the stand-in inside the API's process. It answers the way the real model is told
// to (a greeting is skipped, a question answered), so this proves the plumbing, not the model's
// judgement: scripts/eval-wacrm-auto-reply.ts asks the real one. SMOKE_AI_KEY (smoke) must match the
// API's AUTOFILL_API_KEY.
//
// SMOKE_WA_STUB_PORT (8790) and SMOKE_WA_APP_SECRET must match the API's WHATSAPP_API_BASE_URL /
// WHATSAPP_APP_SECRET. SMOKE_DATABASE_URL is refused when it is the database backend/.env points at
// (the live preprod DB). The admin login defaults to the demo admin `npm run migrate` gives a throwaway
// database (919399385943 / admin456): SMOKE_ADMIN_MOBILE, SMOKE_ADMIN_PASSWORD.
//
// It spends 3 admin logins and 12 of the admin's 30 broadcast sends an hour (whatsappBatchCreate),
// creates 2 admins and 11 stores of its own (in a city unique to the run, so it is re-runnable) and
// leaves them behind. It makes no public writes. It leaves the auto-reply switched off, with no wait
// and the default 5-minute gap. It takes a few minutes: the auto-reply's section runs on the real clock.
//
// What it proves:
//   - /admin/wacrm is 401 without a token and 403 for an EMPLOYEE admin, on every area;
//   - contacts ARE the stores: named by the store, without the " Owner" Create store gives the owner's
//     login (on /contacts, the dashboard, the activity feed and the assignment notification), the
//     store's WhatsApp number, read-only;
//   - tags, custom values and notes about a store;
//   - a signed inbound message to the WACRM sender opens the store's conversation (unread 1); a replay,
//     a stranger's number and a message to the CUSTOMER sender each add nothing;
//   - /events delivers the new conversation and message after a cursor;
//   - the dashboard's reply queue holds the store until an agent replies; the reply reaches "Meta"
//     at the store's number from the WACRM sender; statuses move forward only; a failure keeps its
//     reason in plain words;
//   - a reaction is sent, listed and removed; an inbound photo is served to owners only;
//   - assigning a conversation notifies the other owner admin;
//   - template sync, with WhatsApp Messaging's own templates locked (409 on delete);
//   - (2026-12-17) a Hindi template made in WhatsApp Manager gets its text, footer and buttons from
//     Meta's approval event alone, with no sync; one Meta can't read still shows, empty;
//   - a broadcast: the audience preview and its exclusions (opted out, other country), the send
//     through the shared background sender with each store's own values, idempotent requestId, a
//     refused send failing with its reason and NOT on WhatsApp Messaging's Failed list, retry, the
//     funnel from webhook statuses; draft → send, and a sent broadcast refusing delete;
//   - the wizard's store tick list: every store of the audience with why it can't be messaged; only the
//     ticked stores counted and sent to; nothing ticked is nobody (EMPTY_AUDIENCE), never everyone;
//   - typed numbers (0054): judged (a repeat, an invalid one, a store's own number), refused without a
//     value for typed numbers, sent with it; the new number kept as a prospect and marked on the
//     recipient list; its Stop is kept there, opens no inbox chat, and leaves it out next time;
//   - a deal won shows on the dashboard; the activity feed lists the store's message;
//   - each pipeline has its own currency (0050): made in yen, a code that is no currency refused; a
//     deal is in its pipeline's currency whatever an older form sends; the dashboard's won value is
//     one figure per currency, the default first, and the pipeline card is in the pipeline's own;
//     changing the currency relabels its deals with the written amount kept (re-scaled for the
//     yen's missing decimals); a deal moved to a dollar pipeline is in dollars; the database itself
//     refuses a deal in another currency than its pipeline;
//   - the AI auto-reply (Settings → Inbox; client 2026-12-15), with a 1-minute gap: switched on with no
//     text, the retired fixed text accepted from an older panel and never sent; "Try a message" judges a
//     greeting, answers a question and refuses a price, sending nothing; with NO WAIT a store's WhatsApp
//     Business greeting is judged once and gets NOTHING (no gap started), and its person's question gets
//     the model's answer once it has settled (~10 s), from the WACRM sender, stored as an AI `bot`
//     message, the chat still unread and in the reply queue, and counted as an AI reply; the model saw
//     the greeting as context and only the question as new; a greeting and a question at once, plus a
//     re-delivery, make ONE model call and one reply; the store writing again within the minute of the AI's
//     reply is not even judged, and is answered again once the minute has passed; a chat a person
//     answered stays the person's (24 hours); nothing for a Stop, an opted-out store, a message delivered
//     two hours late, or a reply with a price; a model that is down sends nothing and gives the message
//     back, which is judged again a minute later and answered; with a 1-MINUTE WAIT nothing before the
//     minute, then the answer, and nothing for a chat a person closed; nothing while it is switched off.
//   - a two-button Yes / No template (client 2026-12-16): the send marks the buttons INTERESTED / NOT_INTERESTED;
//     a Yes tap ticks Interested, rings each owner admin once (a repeat tap rings nothing) and gets the
//     fixed thank-you with no model call, stored as a bot message without the AI badge; a No tap (Meta's own
//     "No-Button-Payload", so the label decides) opts the store out, gets nothing back and leaves it out of a
//     later campaign; both campaign rows read "replied" with their labels.
import { createHmac, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const BASE = process.env.SMOKE_BASE_URL ?? 'http://localhost:8080/api/v1';
const STUB_PORT = Number(process.env.SMOKE_WA_STUB_PORT ?? 8790);
const APP_SECRET = process.env.SMOKE_WA_APP_SECRET ?? 'smoke-app-secret';
const ADMIN_MOBILE = process.env.SMOKE_ADMIN_MOBILE ?? '919399385943';
const ADMIN_PASSWORD = process.env.SMOKE_ADMIN_PASSWORD ?? 'admin456';
// The API's WHATSAPP_MARKETING_PHONE_NUMBER_ID and WHATSAPP_PHONE_NUMBER_ID.
const WACRM_SENDER = process.env.SMOKE_WA_MARKETING_SENDER ?? 'smoke-marketing';
const CUSTOMER_SENDER = process.env.SMOKE_WA_CUSTOMER_SENDER ?? 'smoke';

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

async function call(method, path, { token, body, raw } = {}) {
  const res = await fetch(BASE + path, {
    method,
    redirect: 'manual',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (raw) return { status: res.status, bytes: Buffer.from(await res.arrayBuffer()), type: res.headers.get('content-type') };
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}
const cr = (method, path, opts) => call(method, `/admin/wacrm${path}`, opts);

// ── Unique per run ────────────────────────────────────────────────────────────────────────────
const run = String(Date.now()).slice(-7);
const CITY = `WACRM Smoke ${run}`;
const inNational = (n) => `5${String((Number(run) * 10 + n) % 1_000_000_000).padStart(9, '0')}`;
const usNational = () => `555${String((Number(run) + 7) % 10_000_000).padStart(7, '0')}`;
const TEMPLATE = `wacrm_smoke_${run}`;
let PROTECTED = ''; // one of WhatsApp Messaging's code-defined templates, read at setup
const PHOTO = Buffer.from('ffd8ffe000104a46494600010100000100010000ffd9', 'hex'); // a tiny JPEG

// ── The stand-in for Meta's Graph API ────────────────────────────────────────────────────────────
// A Hindi template made in WhatsApp Manager, never synced: its event names it, its text comes from a read.
const MANAGER_TEMPLATE = {
  id: `meta-manager-${run}`,
  name: `wacrm_smoke_hi_${run}`,
  language: 'hi',
  status: 'APPROVED',
  category: 'MARKETING',
  components: [
    { type: 'BODY', text: 'नमस्ते {{1}} 🙏 क्या आप TejoTime के बारे में जानना चाहेंगे?', example: { body_text: [['स्टोर']] } },
    { type: 'FOOTER', text: 'TejoTime' },
    { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'हाँ, रुचि है' }, { type: 'QUICK_REPLY', text: 'नहीं, धन्यवाद' }] },
  ],
};
const templateReads = []; // every single-template GET
const sent = []; // every POST …/messages: { id, url, body, at }
let seq = 0;
let FAIL_TO = null;
const stub = createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    const url = req.url ?? '';
    const json = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.method === 'POST' && /\/messages$/.test(url)) {
      const body = JSON.parse(raw || '{}');
      if (FAIL_TO && body.to === FAIL_TO) {
        sent.push({ id: null, url, body });
        return json(400, { error: { code: 131026, message: 'Message undeliverable', error_data: { details: 'Recipient is not a valid WhatsApp user' } } });
      }
      const id = `wamid.smoke-wacrm-${run}-${++seq}`;
      sent.push({ id, url, body, at: Date.now() });
      return json(200, { messaging_product: 'whatsapp', contacts: [], messages: [{ id }] });
    }
    if (req.method === 'POST' && /\/media$/.test(url)) return json(200, { id: `media-up-${++seq}` });
    if (req.method === 'GET' && /\/message_templates/.test(url)) {
      return json(200, {
        data: [
          {
            id: `meta-${TEMPLATE}`,
            name: TEMPLATE,
            language: 'en_US',
            status: 'APPROVED',
            category: 'MARKETING',
            components: [{ type: 'BODY', text: 'Hello {{1}}, from TejoTime', example: { body_text: [['Store']] } }],
          },
          {
            id: `meta-${PROTECTED}`,
            name: PROTECTED,
            language: 'en',
            status: 'APPROVED',
            category: 'MARKETING',
            components: [{ type: 'BODY', text: 'Protected body' }],
          },
        ],
      });
    }
    if (req.method === 'DELETE' && /\/message_templates/.test(url)) return json(200, { success: true });
    // One template by its id: what the webhook reads after a template event (2026-12-17). Only
    // MANAGER_TEMPLATE exists; any other id is Meta's "does not exist".
    if (req.method === 'GET' && /\/v[\d.]+\/meta-manager-/.test(url)) {
      templateReads.push(url);
      if (url.includes(`/meta-manager-${run}?`)) return json(200, MANAGER_TEMPLATE);
      return json(400, { error: { code: 100, message: 'Unsupported get request. Object does not exist' } });
    }
    // An inbound photo: Meta's media info, then the bytes behind its (authenticated) URL.
    if (req.method === 'GET' && /\/v[\d.]+\/media-in-/.test(url)) {
      const id = url.split('/').pop().split('?')[0];
      return json(200, { url: `http://localhost:${STUB_PORT}/files/${id}`, mime_type: 'image/jpeg', file_size: PHOTO.length, id });
    }
    if (req.method === 'GET' && url.startsWith('/files/')) {
      res.writeHead(200, { 'content-type': 'image/jpeg', 'content-length': String(PHOTO.length) });
      return res.end(PHOTO);
    }
    res.writeHead(404).end();
  });
});

// ── The stand-in for the AI auto-reply's model (Groq's chat completions) ────────────────────────────
// It judges the NEW lines of the prompt the way the real model is told to: a store's greeting is
// "automated" and skipped, a question about TejoTime is answered, and "send details" is interest
// (answered, and the store marked Interested: 0062). Two lines make it misbehave on purpose: "model
// down" gets a 500 the first time for each store (down for a moment, as Groq's rate limit is), and
// "price" gets a reply with a price, which the API must refuse.
const AI_STUB_PORT = Number(process.env.SMOKE_AI_STUB_PORT ?? 8791);
const AI_KEY = process.env.SMOKE_AI_KEY ?? 'smoke';
const AI_ANSWER =
  'TejoTime is an online booking and queue system for your salon. Customers see the live wait time and book online.\n\nWhen can we call you for a quick 5-minute demo?';
const aiCalls = []; // every model call: { store, newLines, user, auth, format, at }
const downOnce = new Set(); // stores the stand-in has already been "down" for
const aiStub = createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    const json = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.method !== 'POST' || !/\/chat\/completions$/.test(req.url ?? '')) return json(404, {});
    const body = JSON.parse(raw || '{}');
    const user = body.messages?.find((m) => m.role === 'user')?.content ?? '';
    const store = /^Business: (.*?)(?: \(|$)/m.exec(user)?.[1] ?? '';
    const newLines = user.split('\n').filter((l) => l.startsWith('[Business, NEW] ')).map((l) => l.slice('[Business, NEW] '.length));
    aiCalls.push({ store, newLines, user, auth: req.headers.authorization, format: body.response_format?.type, at: Date.now() });
    const said = newLines.join('\n').toLowerCase();
    const answer = (o) => json(200, { choices: [{ message: { role: 'assistant', content: JSON.stringify(o) } }] });
    if (said.includes('model down') && !downOnce.has(store)) {
      downOnce.add(store);
      return json(500, { error: { message: 'stand-in outage' } });
    }
    if (said.includes('price')) return answer({ action: 'reply', kind: 'question', reply: 'Only Rs 499 a month!' });
    if (/send (me )?details/.test(said)) return answer({ action: 'reply', kind: 'interested', reply: AI_ANSWER });
    if (/how does (this|it) work|what is this/.test(said)) return answer({ action: 'reply', kind: 'question', reply: AI_ANSWER });
    return answer({ action: 'skip', kind: 'automated', reply: '' });
  });
});

/** POSTs a webhook delivery the way Meta does: signed over the exact bytes. */
async function webhook(value, { field = 'messages' } = {}) {
  const raw = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ id: 'WABA', changes: [{ field, value }] }] });
  const res = await fetch(`${BASE}/webhooks/whatsapp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-hub-signature-256': `sha256=${createHmac('sha256', APP_SECRET).update(raw).digest('hex')}` },
    body: raw,
  });
  return res.status;
}
const ts = () => String(Math.floor(Date.now() / 1000));
const inbound = (from, message, { to = WACRM_SENDER, name = 'Smoke Owner' } = {}) =>
  webhook({
    messaging_product: 'whatsapp',
    metadata: { display_phone_number: '15550000000', phone_number_id: to },
    contacts: [{ profile: { name }, wa_id: from }],
    messages: [{ from, timestamp: ts(), ...message }],
  });
const status = (wamid, s, recipient, extra = {}) =>
  webhook({
    messaging_product: 'whatsapp',
    metadata: { display_phone_number: '15550000000', phone_number_id: WACRM_SENDER },
    statuses: [{ id: wamid, status: s, timestamp: ts(), recipient_id: recipient, ...extra }],
  });

const db = new pg.Client({ connectionString: dbUrl });
const q = async (sql, params) => (await db.query(sql, params)).rows;

async function waitFor(fn, ms = 20_000) {
  const until = Date.now() + ms;
  let v = await fn();
  while (!v && Date.now() < until) {
    await sleep(150);
    v = await fn();
  }
  return v;
}

async function main() {
  await new Promise((r) => stub.listen(STUB_PORT, r));
  await new Promise((r) => aiStub.listen(AI_STUB_PORT, r));
  await db.connect();

  console.log('SETUP');
  // Every run leaves its store A's conversation waiting for a reply, and the dashboard's reply queue
  // shows only the 6 longest waits, so from the 7th run on this run's store fell off it. Close the
  // earlier runs' conversations (this run's stores don't exist yet; the database is a throwaway).
  await q(`update wacrm_conversation c set status = 'closed', updated_at = now()
             from business b where b.id = c.business_id and b.name like 'WACRM %' and c.status <> 'closed'`);
  // The auto-reply would judge every inbound message below; its own section switches it on.
  await q('update wacrm_settings set auto_reply_enabled = false');
  const login = await call('POST', '/admin/auth/login', { body: { mobile: ADMIN_MOBILE, password: ADMIN_PASSWORD } });
  ok(login.status === 200 && login.json.token, `the platform owner logs in (${login.status})`);
  const owner = login.json.token;
  const me = await cr('GET', '/me', { token: owner });
  ok(me.status === 200 && me.json.profile?.account_role === 'owner', `/me answers for the owner (${me.status})`);
  ok(me.json.sending?.ready === true && me.json.sending?.separateSender === true, 'sending is ready, from the WACRM sender');
  const ownerId = me.json.profile?.user_id;

  const configured = (await call('GET', '/admin/whatsapp/templates', { token: owner })).json.data ?? [];
  PROTECTED = configured[0]?.name ?? 'smoke_protected';

  // An employee admin (no WACRM), and a second OWNER admin (made one in the database: the API only
  // ever creates employees) for assignment notifications.
  async function newAdmin(label) {
    const mobile = `91${label}${run}`.slice(0, 12).padEnd(12, '0');
    const r = await call('POST', '/admin/admins', { token: owner, body: { name: `WACRM ${label} ${run}`, mobile, password: 'smoke-pass-1' } });
    return { mobile, status: r.status, id: r.json.id ?? r.json.admin?.id };
  }
  const emp = await newAdmin('97');
  const second = await newAdmin('96');
  ok(emp.status === 201 && second.status === 201, `two admins created (${emp.status}, ${second.status})`);
  await q(`update admins set role = 'owner' where mobile = $1`, [second.mobile]);
  const employee = (await call('POST', '/admin/auth/login', { body: { mobile: emp.mobile, password: 'smoke-pass-1' } })).json.token;
  const owner2 = (await call('POST', '/admin/auth/login', { body: { mobile: second.mobile, password: 'smoke-pass-1' } })).json.token;
  ok(!!employee && !!owner2, 'both log in');
  const owner2Id = (await cr('GET', '/me', { token: owner2 })).json.profile?.user_id;

  async function store(key, { cc = '91', national, tz = 'Asia/Kolkata', currency = 'INR', googleReviewUrl }) {
    const r = await call('POST', '/admin/businesses', {
      token: owner,
      body: {
        name: `WACRM ${key} ${run}`,
        category: 'Salon & Barber',
        area: 'Centre',
        address: '1 Smoke Road',
        city: CITY,
        tagline: 'Smoke test store',
        countryCode: cc,
        phoneNumber: national,
        timezone: tz,
        currency,
        hours: [],
        services: [],
        staff: [],
        owner: { password: 'smoke-pass-123' },
        ...(googleReviewUrl ? { googleReviewUrl } : {}),
      },
    });
    if (r.status !== 201) console.log('    store create failed:', r.status, JSON.stringify(r.json));
    return { key, id: r.json.id ?? r.json.business?.id, phone: `${cc}${national}`, name: `WACRM ${key} ${run}`, status: r.status };
  }
  const REVIEW_A = `https://g.page/r/smoke-wacrm-${run}/review`;
  const A = await store('A', { national: inNational(1), googleReviewUrl: REVIEW_A });
  const B = await store('B', { national: inNational(2) });
  const C = await store('C', { cc: '1', national: usNational(), tz: 'America/New_York', currency: 'USD' });
  const D = await store('D', { national: inNational(4) });
  ok([A, B, C, D].every((s) => s.status === 201 && s.id), 'four stores created in this run’s city');
  await q('update business set whatsapp_opted_out = true where id = $1', [D.id]);

  console.log('OWNER ONLY');
  for (const [m, p] of [['GET', '/me'], ['GET', '/contacts'], ['GET', '/conversations'], ['GET', '/broadcasts'], ['GET', '/dashboard'], ['GET', '/templates'], ['GET', '/pipelines'], ['GET', '/events']]) {
    const none = await cr(m, p);
    const empR = await cr(m, p, { token: employee });
    ok(none.status === 401 && empR.status === 403, `${m} ${p}: 401 without a token, 403 for an employee (${none.status}, ${empR.status})`);
  }
  ok((await cr('POST', '/send', { token: employee, body: { contact_id: A.id, message_type: 'text', content_text: 'x' } })).status === 403, 'an employee cannot send');

  console.log('CONTACTS = STORES');
  const found = await cr('GET', `/contacts?search=${encodeURIComponent(A.name)}`, { token: owner });
  const ca = found.json.contacts?.[0];
  ok(found.status === 200 && found.json.total === 1 && ca?.id === A.id, `search finds the store (${found.json.total})`);
  ok(ca?.company === A.name && ca?.phone === `+${A.phone}` && !!ca?.name, `company = store name, phone = its number, name = "${ca?.name}"`);
  // Create store names the owner's login "<store> Owner"; WACRM shows the store's name without it.
  ok(ca?.name === A.name, `the name has no " Owner" ending ("${ca?.name}")`);
  const byDigits = await cr('GET', `/contacts?search=${A.phone.slice(-6)}`, { token: owner });
  ok(byDigits.json.contacts?.some((c) => c.id === A.id), 'and by the last digits of its number');
  ok((await cr('POST', '/contacts', { token: owner, body: { name: 'x', phone: '+15550000000' } })).status === 404, 'contacts cannot be added (no such route)');

  console.log('TAGS, FIELDS, NOTES');
  const tag = await cr('POST', '/tags', { token: owner, body: { name: `smoke-${run}` } });
  ok(tag.status === 201 && tag.json.id, `a tag (${tag.status})`);
  ok((await cr('POST', '/tags', { token: owner, body: { name: `SMOKE-${run}` } })).status === 409, 'the same name in other case is a 409');
  for (const s of [A, B, C, D]) await cr('POST', `/contacts/${s.id}/tags`, { token: owner, body: { tag_id: tag.json.id } });
  const aTags = await cr('GET', `/contacts/${A.id}/tags`, { token: owner });
  ok(aTags.json?.some?.((t) => t.tag_id === tag.json.id), 'the store carries it');
  const field = await cr('POST', '/custom-fields', { token: owner, body: { field_name: `Plan ${run}` } });
  ok(field.status === 201 && field.json.id, 'a custom field');
  const vals = await cr('PUT', `/contacts/${A.id}/custom-values`, { token: owner, body: { values: [{ custom_field_id: field.json.id, value: 'Gold' }] } });
  ok(vals.status === 200 && vals.json.some?.((v) => v.value === 'Gold'), 'a value about the store');
  const note = await cr('POST', `/contacts/${A.id}/notes`, { token: owner, body: { note_text: 'Called about the plan' } });
  ok(note.status === 201, 'a note');

  console.log('INBOX: INBOUND');
  const c0 = (await cr('GET', '/events', { token: owner })).json.cursor;
  ok(typeof c0 === 'string', 'an events cursor');
  const inId = `wamid.in-${run}-1`;
  ok((await inbound(A.phone, { id: inId, type: 'text', text: { body: 'Hello WACRM' } })) === 200, 'a signed inbound message is accepted');
  await inbound(A.phone, { id: inId, type: 'text', text: { body: 'Hello WACRM' } }); // a replay
  await inbound(`91${inNational(9)}`, { id: `wamid.in-${run}-stranger`, type: 'text', text: { body: 'Who?' } });
  await inbound(B.phone, { id: `wamid.in-${run}-cust`, type: 'text', text: { body: 'to the customer number' } }, { to: CUSTOMER_SENDER });
  const conv = (await cr('GET', '/conversations', { token: owner })).json.conversations?.find((c) => c.contact_id === A.id);
  ok(!!conv && conv.unread_count === 1 && conv.last_message_text === 'Hello WACRM', `the store's conversation, unread ${conv?.unread_count}`);
  const inRows = await q(`select count(*)::int as n from wacrm_message where wamid = $1`, [inId]);
  ok(inRows[0].n === 1, 'the replay added nothing');
  const others = await q(
    `select count(*)::int as n from wacrm_message m join wacrm_conversation c on c.id = m.conversation_id
      where m.wamid in ($1, $2)`,
    [`wamid.in-${run}-stranger`, `wamid.in-${run}-cust`],
  );
  ok(others[0].n === 0, 'a stranger’s number and a message to the customer sender add nothing');
  // The deal form links a deal to its store's thread through ?contactId (one conversation per store).
  const byStore = await cr('GET', `/conversations?contactId=${A.id}`, { token: owner });
  ok(
    byStore.status === 200 && byStore.json.conversations?.length === 1 && byStore.json.conversations[0].id === conv?.id,
    `?contactId gives the store's one conversation (${byStore.json.conversations?.length})`,
  );
  const noConv = await cr('GET', `/conversations?contactId=${B.id}`, { token: owner });
  ok(noConv.status === 200 && noConv.json.conversations?.length === 0, 'and none for a store that has only written to the customer sender');
  ok((await cr('GET', '/conversations?contactId=not-a-uuid', { token: owner })).status === 400, 'a malformed contactId is a 400');
  const ev = await cr('GET', `/events?since=${encodeURIComponent(c0)}`, { token: owner });
  ok(ev.json.conversations?.some((c) => c.id === conv?.id) && ev.json.messages?.some((m) => m.message_id === inId), '/events after the cursor has the conversation and the message');
  ok(ev.json.totals?.unreadConversations >= 1, 'and the unread total');

  const dashBefore = (await cr('GET', '/dashboard?days=7&tz=Asia/Kolkata', { token: owner })).json;
  const queued = dashBefore.attention?.queue?.find((x) => x.conversationId === conv?.id);
  ok(!!queued, 'the dashboard’s reply queue holds the store');
  // The dashboard names stores in SQL (dashboard.service CONTACT_NAME): the same name as /contacts.
  ok(queued?.contactName === A.name, `under the store's name, no " Owner" ("${queued?.contactName}")`);
  ok(dashBefore.volume?.series?.length === 7 && dashBefore.volume?.hourly?.length === 24, 'a 7-day series and 24 hours');

  console.log('INBOX: REPLY, STATUSES, REACTIONS');
  const before = sent.length;
  const reply = await cr('POST', '/send', { token: owner, body: { conversation_id: conv?.id, message_type: 'text', content_text: 'Hi from TejoTime' } });
  const out = sent[before];
  ok(reply.status === 200 && reply.json.whatsapp_message_id, `the reply is sent (${reply.status})`);
  ok(out?.body?.to === A.phone && out?.url?.includes(`/${WACRM_SENDER}/messages`) && out?.body?.text?.body === 'Hi from TejoTime', 'to the store’s number, from the WACRM sender');
  const wamid = reply.json.whatsapp_message_id;
  await status(wamid, 'read', A.phone);
  await status(wamid, 'delivered', A.phone); // late, must not move it back
  const [stored] = await q('select status from wacrm_message where wamid = $1', [wamid]);
  ok(stored?.status === 'read', `statuses move forward only (${stored?.status})`);
  const dashAfter = (await cr('GET', '/dashboard?days=7&tz=Asia/Kolkata', { token: owner })).json;
  ok(!dashAfter.attention?.queue?.some((x) => x.conversationId === conv?.id), 'replied: off the reply queue');

  const second2 = await cr('POST', '/send', { token: owner, body: { conversation_id: conv?.id, message_type: 'text', content_text: 'Second' } });
  await status(second2.json.whatsapp_message_id, 'failed', A.phone, {
    errors: [{ code: 131047, title: 'Re-engagement message', message: 'Re-engagement message', error_data: { details: 'More than 24 hours have passed' } }],
  });
  const msgs = (await cr('GET', `/conversations/${conv?.id}/messages`, { token: owner })).json.messages ?? [];
  const failedMsg = msgs.find((m) => m.message_id === second2.json.whatsapp_message_id);
  ok(failedMsg?.status === 'failed' && typeof failedMsg?.error_reason === 'string' && failedMsg.error_reason.length > 0, `a failure keeps a plain reason: “${failedMsg?.error_reason}”`);

  const inMsg = msgs.find((m) => m.message_id === inId);
  const react = await cr('POST', '/react', { token: owner, body: { message_id: inMsg?.id, emoji: '👍' } });
  ok(react.status === 200 && sent.at(-1)?.body?.type === 'reaction' && sent.at(-1)?.body?.reaction?.message_id === inId, 'a reaction reaches “Meta” on the store’s message');
  const reactions = (await cr('GET', `/conversations/${conv?.id}/reactions`, { token: owner })).json;
  const list = reactions.reactions ?? reactions;
  ok(Array.isArray(list) && list.some((r) => r.emoji === '👍' && r.message_id === inMsg?.id), 'and is listed');
  await cr('POST', '/react', { token: owner, body: { message_id: inMsg?.id, emoji: '' } });
  const [gone] = await q(`select deleted_at from wacrm_reaction where message_id = $1 and actor_type <> 'customer'`, [inMsg?.id]);
  ok(!!gone?.deleted_at, 'removing it soft-deletes it');

  console.log('INBOX: PHOTO');
  await inbound(A.phone, { id: `wamid.in-${run}-photo`, type: 'image', image: { id: `media-in-${run}`, mime_type: 'image/jpeg', caption: 'Our new chair' } });
  const photoOwner = await cr('GET', `/media/meta/media-in-${run}`, { token: owner, raw: true });
  ok(photoOwner.status === 200 && photoOwner.bytes.equals(PHOTO), `an owner gets the photo (${photoOwner.status})`);
  ok((await cr('GET', `/media/meta/media-in-${run}`, { token: employee, raw: true })).status === 403, 'an employee does not');

  console.log('ASSIGNMENT');
  const before2 = (await cr('GET', '/notifications', { token: owner2 })).json.unread ?? 0;
  const assign = await cr('PATCH', `/conversations/${conv?.id}`, { token: owner, body: { assigned_agent_id: owner2Id } });
  ok(assign.status === 200, `assigned to the other owner admin (${assign.status})`);
  const n2 = (await cr('GET', '/notifications', { token: owner2 })).json;
  ok(n2.unread === before2 + 1 && n2.notifications?.[0]?.type === 'conversation_assigned', 'who is notified');
  ok(String(n2.notifications?.[0]?.body).endsWith(`a conversation with ${A.name}`), `naming the store, no " Owner" ("${n2.notifications?.[0]?.body}")`);
  ok((await cr('PATCH', `/conversations/${conv?.id}`, { token: owner, body: { assigned_agent_id: emp.id } })).status !== 200, 'an employee cannot be assigned');

  console.log('TEMPLATES');
  const sync = await cr('POST', '/templates/sync', { token: owner });
  ok(sync.status === 200 && sync.json.total === 2, `synced from “Meta” (${sync.status}, ${sync.json.total})`);
  const templates = (await cr('GET', '/templates', { token: owner })).json.templates ?? [];
  const tpl = templates.find((t) => t.name === TEMPLATE);
  const locked = templates.find((t) => t.name === PROTECTED);
  ok(tpl?.status === 'APPROVED' && tpl?.protected === false, 'the CRM’s template, approved');
  ok(locked?.protected === true, `WhatsApp Messaging’s “${PROTECTED}” is locked`);
  ok((await cr('DELETE', `/templates/${locked?.id}`, { token: owner })).json.error?.code === 'TEMPLATE_PROTECTED', 'and cannot be deleted');

  // A template made in WhatsApp Manager (2026-12-17): Meta's event names it but carries no text, and
  // the card stayed empty until someone pressed Sync. Now the webhook reads it from Meta at once.
  const tplByName = async (name) => ((await cr('GET', '/templates', { token: owner })).json.templates ?? []).find((t) => t.name === name);
  const managerEvent = await webhook(
    { event: 'APPROVED', message_template_id: MANAGER_TEMPLATE.id, message_template_name: MANAGER_TEMPLATE.name, message_template_language: 'hi' },
    { field: 'message_template_status_update' },
  );
  ok(managerEvent === 200, `Meta's approval of a Hindi template made in WhatsApp Manager is taken (${managerEvent})`);
  const filled = await waitFor(async () => {
    const t = await tplByName(MANAGER_TEMPLATE.name);
    return t?.body_text ? t : null;
  }, 10_000);
  ok(
    filled?.language === 'hi' && filled?.status === 'APPROVED' && filled?.body_text === MANAGER_TEMPLATE.components[0].text,
    `its Hindi text arrives with no sync (“${filled?.body_text ?? '(empty)'}”)`,
  );
  ok(
    filled?.footer_text === 'TejoTime' && filled?.buttons?.map((b) => b.text).join('|') === 'हाँ, रुचि है|नहीं, धन्यवाद',
    'and its footer and both buttons',
  );
  ok(templateReads.some((u) => u.includes(`/meta-manager-${run}?`)), 'read from Meta by its id');
  // Negative: Meta no longer has the template. The event's row still shows; nothing breaks.
  const goneName = `wacrm_smoke_gone_${run}`;
  const goneEvent = await webhook(
    { event: 'APPROVED', message_template_id: `meta-manager-gone-${run}`, message_template_name: goneName, message_template_language: 'hi' },
    { field: 'message_template_status_update' },
  );
  await waitFor(async () => templateReads.some((u) => u.includes(`/meta-manager-gone-${run}?`)), 10_000);
  await sleep(300);
  const goneRow = await tplByName(goneName);
  ok(goneEvent === 200 && goneRow?.status === 'APPROVED' && goneRow?.body_text === '', 'a template Meta cannot read still shows, empty, for the next sync');
  await q('delete from wacrm_template where name = any($1)', [[MANAGER_TEMPLATE.name, goneName]]);

  console.log('BROADCASTS');
  const audience = { type: 'tags', tagIds: [tag.json.id] };
  const preview = (await cr('POST', '/broadcasts/audience', { token: owner, body: { audience } })).json;
  ok(preview.count === 2 && preview.matched === 4, `2 of 4 tagged stores can be messaged (${preview.count}/${preview.matched})`);
  ok(preview.excluded?.opted_out === 1 && preview.excluded?.other_country === 1, 'the opted-out and the US store are left out, and counted');
  // The cost (client, 2026-12-03, docs/wacrm.md §8): Meta's INR rate per DELIVERED message, by the
  // store's country and the template's category (Marketing to India: ₹0.8631), plus 18% GST.
  const est = (await cr('POST', '/broadcasts/audience', { token: owner, body: { audience, template_id: tpl?.id } })).json.cost;
  ok(
    est?.currency === 'INR' && est?.basis === 'estimate' && est?.category === 'Marketing' && est?.messages === 2 &&
      est?.lines?.length === 1 && est.lines[0].market === 'India' && est.lines[0].rateInr === 0.8631 &&
      est?.gstPercent === 18 && est?.totalInr === 2.04,
    `the Send step’s estimate: the 2 stores it will reach × ₹0.8631 + 18% GST = ₹${est?.totalInr}`,
  );
  const variables = { 1: { type: 'field', value: 'company' } };
  const requestId = randomUUID();
  FAIL_TO = B.phone;
  const sentBefore = sent.length;
  const bc = await cr('POST', '/broadcasts', { token: owner, body: { mode: 'send', name: `Smoke ${run}`, template_id: tpl?.id, audience, variables, requestId } });
  ok(bc.status === 201 && bc.json.broadcast?.status === 'sending' && bc.json.broadcast?.total_recipients === 2, `sent to 2 (${bc.status})`);
  const again = await cr('POST', '/broadcasts', { token: owner, body: { mode: 'send', name: `Smoke ${run}`, template_id: tpl?.id, audience, variables, requestId } });
  ok(again.json.broadcast?.id === bc.json.broadcast?.id, 'the same requestId makes no second broadcast');
  const bid = bc.json.broadcast?.id;
  const done = await waitFor(async () => {
    const b = (await cr('GET', `/broadcasts/${bid}`, { token: owner })).json.broadcast;
    return b && b.status !== 'sending' ? b : null;
  });
  ok(done?.sent_count === 1 && done?.failed_count === 1, `the background sender sent 1 and 1 failed (${done?.sent_count}/${done?.failed_count})`);
  const toA = sent.slice(sentBefore).find((s) => s.body.to === A.phone);
  const bodyParam = toA?.body?.template?.components?.find((c) => c.type === 'body')?.parameters?.[0]?.text;
  ok(toA?.body?.template?.name === TEMPLATE && bodyParam === A.name && toA.url.includes(`/${WACRM_SENDER}/`), `each store gets its own value ({{1}} = “${bodyParam}”)`);
  const failedR = (await cr('GET', `/broadcasts/${bid}/recipients?status=failed`, { token: owner })).json.recipients ?? [];
  ok(failedR.length === 1 && failedR[0].contact_id === B.id && failedR[0].error_message, `B failed, in plain words: “${failedR[0]?.error_message}”`);
  const mktFailed = (await call('GET', '/admin/whatsapp/failed', { token: owner })).json.data ?? [];
  ok(!mktFailed.some((m) => m.batchId === bid), 'and it is not on WhatsApp Messaging’s Failed list');
  FAIL_TO = null;
  const retry = await cr('POST', `/broadcasts/${bid}/retry-failed`, { token: owner });
  ok(retry.status === 200 && retry.json.retried === 1, `retry re-queues it (${retry.status})`);
  const after = await waitFor(async () => {
    const b = (await cr('GET', `/broadcasts/${bid}`, { token: owner })).json.broadcast;
    return b && b.status !== 'sending' ? b : null;
  });
  ok(after?.sent_count === 2 && after?.failed_count === 0 && after?.status === 'sent', `then both are sent (${after?.sent_count}, ${after?.status})`);
  ok(after?.cost?.basis === 'delivered' && after?.cost?.messages === 0 && after?.cost?.totalInr === 0, `sent but not yet delivered costs nothing (₹${after?.cost?.totalInr})`);
  const aRec = ((await cr('GET', `/broadcasts/${bid}/recipients`, { token: owner })).json.recipients ?? []).find((r) => r.contact_id === A.id);
  await status(aRec?.whatsapp_message_id, 'delivered', A.phone);
  await status(aRec?.whatsapp_message_id, 'read', A.phone);
  const funnel = (await cr('GET', `/broadcasts/${bid}`, { token: owner })).json.broadcast;
  ok(funnel?.delivered_count === 1 && funnel?.read_count === 1, `the funnel follows the webhook (delivered ${funnel?.delivered_count}, read ${funnel?.read_count})`);
  ok(
    funnel?.cost?.messages === 1 && funnel?.cost?.lines?.[0]?.market === 'India' && funnel?.cost?.totalInr === 1.02,
    `history charges only the delivered (and read) message: 1 × ₹0.8631 + GST = ₹${funnel?.cost?.totalInr}`,
  );
  const listedCost = ((await cr('GET', '/broadcasts', { token: owner })).json.broadcasts ?? []).find((b) => b.id === bid)?.cost;
  ok(listedCost?.totalInr === 1.02, `and the history list shows the same (₹${listedCost?.totalInr})`);
  ok((await cr('DELETE', `/broadcasts/${bid}`, { token: owner })).json.error?.code === 'BROADCAST_SENT', 'a sent broadcast cannot be deleted');

  // Store Details (2026-12-03): the draft fills {{1}} with the store's own page link, read from the
  // store when it is sent; an unknown source is refused before anything is queued.
  const unknownSource = await cr('POST', '/broadcasts', {
    token: owner,
    body: { mode: 'send', name: `Bad ${run}`, template_id: tpl?.id, audience, variables: { 1: { type: 'field', value: 'pincode' } } },
  });
  ok(
    unknownSource.status === 400 && /not a store detail/.test(unknownSource.json.error?.message ?? ''),
    `an unknown store detail → 400 (${unknownSource.status})`,
  );
  const pageVars = { 1: { type: 'field', value: 'page_url' } };
  const draft = await cr('POST', '/broadcasts', { token: owner, body: { mode: 'draft', name: `Draft ${run}`, template_id: tpl?.id, audience, variables: pageVars } });
  const did = draft.json.broadcast?.id;
  ok(draft.status === 201 && draft.json.broadcast?.status === 'draft', `a draft is saved (${draft.status})`);
  ok(draft.json.broadcast?.cost === null, 'a draft has no cost');
  ok((await q('select count(*)::int as n from whatsapp_message where batch_id = $1', [did]))[0].n === 0, 'with no messages queued');
  const draft2 = await cr('POST', '/broadcasts', { token: owner, body: { mode: 'draft', name: `Draft2 ${run}`, template_id: tpl?.id, audience, variables } });
  ok((await cr('DELETE', `/broadcasts/${draft2.json.broadcast?.id}`, { token: owner })).status === 200, 'a draft can be deleted');
  const sentBeforeDraft = sent.length;
  const sendDraft = await cr('POST', `/broadcasts/${did}/send`, { token: owner });
  ok(sendDraft.status === 200 && sendDraft.json.broadcast?.status === 'sending', `the draft is sent (${sendDraft.status})`);
  ok((await cr('POST', `/broadcasts/${did}/send`, { token: owner })).json.error?.code === 'BROADCAST_ALREADY_SENT', 'only once');
  const draftDone = await waitFor(async () => {
    const b = (await cr('GET', `/broadcasts/${did}`, { token: owner })).json.broadcast;
    return b && b.status !== 'sending' ? b : null;
  });
  ok(draftDone?.sent_count === 2, `and goes out (${draftDone?.sent_count})`);
  // Google Review Link: A's own Google link; B has none, so the review short link (/<phone>/r).
  const sentBeforeReview = sent.length;
  const reviewBc = await cr('POST', '/broadcasts', {
    token: owner,
    body: { mode: 'send', name: `Review ${run}`, template_id: tpl?.id, audience, variables: { 1: { type: 'field', value: 'review_url' } }, requestId: randomUUID() },
  });
  ok(reviewBc.status === 201, `a broadcast filled from Google Review Link is queued (${reviewBc.status})`);
  await waitFor(async () => {
    const b = (await cr('GET', `/broadcasts/${reviewBc.json.broadcast?.id}`, { token: owner })).json.broadcast;
    return b && b.status !== 'sending' ? b : null;
  });
  const reviewTo = (s) =>
    sent
      .slice(sentBeforeReview)
      .find((m) => m.body.to === s.phone)
      ?.body?.template?.components?.find((c) => c.type === 'body')?.parameters?.[0]?.text;
  ok(reviewTo(A) === REVIEW_A, `A gets its own Google review link (“${reviewTo(A)}”)`);
  ok(reviewTo(B)?.endsWith(`/${B.phone}/r`), `B, with none, gets the review short link (“${reviewTo(B)}”)`);
  const pageToA = sent
    .slice(sentBeforeDraft)
    .find((s) => s.body.to === A.phone)
    ?.body?.template?.components?.find((c) => c.type === 'body')?.parameters?.[0]?.text;
  ok(
    typeof pageToA === 'string' && pageToA.endsWith(`/${A.phone}?src=wa_${TEMPLATE}`),
    `Store Details: {{1}} = the store’s own page link (“${pageToA}”)`,
  );

  // The tick list under "All Contacts" (2026-12-03): every store of the audience is listed with why
  // it can't be messaged, and contactIds sends to the ticked stores only.
  const withStores = (await cr('POST', '/broadcasts/audience', { token: owner, body: { audience, withStores: true } })).json;
  const listedStores = withStores.stores ?? [];
  const reasonOf = (s) => listedStores.find((x) => x.id === s.id)?.exclusion;
  ok(
    listedStores.length === 4 && listedStores.map((s) => s.name).join() === [A, B, C, D].map((s) => s.name).join(),
    `the store list has all 4 tagged stores, by name (${listedStores.map((s) => s.name).join(', ')})`,
  );
  ok(
    reasonOf(A) === null && reasonOf(B) === null && reasonOf(C) === 'other_country' && reasonOf(D) === 'opted_out',
    `each with why it can’t be messaged (C ${reasonOf(C)}, D ${reasonOf(D)})`,
  );
  ok(listedStores.find((s) => s.id === A.id)?.phone === `+${A.phone}`, 'and its WhatsApp number');
  const pickB = { ...audience, contactIds: [B.id] };
  const pickedB = (await cr('POST', '/broadcasts/audience', { token: owner, body: { audience: pickB, withStores: true } })).json;
  ok(pickedB.count === 1 && pickedB.matched === 1, `ticking only B counts 1 (${pickedB.count}/${pickedB.matched})`);
  ok(pickedB.stores?.length === 4, 'and the list still shows the unticked stores');
  const pickNone = (await cr('POST', '/broadcasts/audience', { token: owner, body: { audience: { ...audience, contactIds: [] } } })).json;
  ok(pickNone.count === 0 && pickNone.matched === 0, `nothing ticked is nobody, not everyone (${pickNone.count})`);
  const sendNone = await cr('POST', '/broadcasts', {
    token: owner,
    body: { mode: 'send', name: `None ${run}`, template_id: tpl?.id, audience: { ...audience, contactIds: [] }, variables, requestId: randomUUID() },
  });
  ok(sendNone.json.error?.code === 'EMPTY_AUDIENCE', `and cannot be sent (${sendNone.status} ${sendNone.json.error?.code})`);
  const pickOptedOut = (await cr('POST', '/broadcasts/audience', { token: owner, body: { audience: { type: 'all', contactIds: [B.id, D.id] } } })).json;
  ok(pickOptedOut.count === 1 && pickOptedOut.excluded?.opted_out === 1, 'a ticked store that opted out is still left out');
  const sentBeforePick = sent.length;
  const pickBc = await cr('POST', '/broadcasts', {
    token: owner,
    body: { mode: 'send', name: `Pick ${run}`, template_id: tpl?.id, audience: pickB, variables, requestId: randomUUID() },
  });
  ok(pickBc.status === 201 && pickBc.json.broadcast?.total_recipients === 1, `a send to the ticked store is queued for 1 (${pickBc.status})`);
  await waitFor(async () => {
    const b = (await cr('GET', `/broadcasts/${pickBc.json.broadcast?.id}`, { token: owner })).json.broadcast;
    return b && b.status !== 'sending' ? b : null;
  });
  const pickTo = sent.slice(sentBeforePick).map((s) => s.body.to);
  ok(pickTo.length === 1 && pickTo[0] === B.phone, `only B gets it (${pickTo.join(', ') || 'nobody'})`);

  // Typed numbers (2026-12-10, docs/wacrm.md §8): numbers that are not stores, for a first-time ad.
  // +91 5… like the stores, offset so a typed number is never one of them.
  const typedNational = (n) => `5${String((Number(run) * 10 + n + 500_000_000) % 1_000_000_000).padStart(9, '0')}`;
  const T1 = `91${typedNational(1)}`;
  const typedAudience = { type: 'all', contactIds: [], typedNumbers: [typedNational(1), `+${T1}`, '12345', B.phone.slice(2)] };
  const typedPreview = (await cr('POST', '/broadcasts/audience', { token: owner, body: { audience: typedAudience } })).json;
  const typedStatuses = (typedPreview.typed ?? []).map((v) => v.status).join();
  ok(
    typedStatuses === 'ok,duplicate,invalid,store' && typedPreview.count === 2 && typedPreview.typed?.[3]?.storeId === B.id,
    `typed numbers: new, typed twice, invalid, and B's own number (${typedStatuses}; ${typedPreview.count} will get it)`,
  );
  const typedBare = await cr('POST', '/broadcasts', {
    token: owner,
    body: { mode: 'send', name: `Typed bare ${run}`, template_id: tpl?.id, audience: typedAudience, variables, requestId: randomUUID() },
  });
  ok(typedBare.status === 400, `the store name with no value for typed numbers is refused (${typedBare.status})`);
  const sentBeforeTyped = sent.length;
  const typedBc = await cr('POST', '/broadcasts', {
    token: owner,
    body: {
      mode: 'send',
      name: `Typed ${run}`,
      template_id: tpl?.id,
      audience: typedAudience,
      variables: { 1: { type: 'field', value: 'company', fallback: 'there' } },
      requestId: randomUUID(),
    },
  });
  ok(typedBc.status === 201 && typedBc.json.broadcast?.total_recipients === 2, `with "there" for them it is queued for 2 (${typedBc.status})`);
  await waitFor(async () => {
    const b = (await cr('GET', `/broadcasts/${typedBc.json.broadcast?.id}`, { token: owner })).json.broadcast;
    return b && b.status !== 'sending' ? b : null;
  });
  const typedText = (to) =>
    sent
      .slice(sentBeforeTyped)
      .find((m) => m.body.to === to)
      ?.body?.template?.components?.find((c) => c.type === 'body')?.parameters?.[0]?.text;
  ok(typedText(T1) === 'there', `the typed number gets "there" (“${typedText(T1)}”)`);
  ok(typedText(B.phone) === B.name, `B's number gets B's own name (“${typedText(B.phone)}”)`);
  const prospect = (await q('select id, opted_out from wacrm_prospect where phone = $1', [T1]))[0];
  ok(!!prospect && prospect.opted_out === false, 'the typed number is kept as a prospect');
  const typedRecipients = async () =>
    (await cr('GET', `/broadcasts/${typedBc.json.broadcast?.id}/recipients`, { token: owner })).json.recipients ?? [];
  const typedRows = await typedRecipients();
  ok(
    typedRows.some((r) => r.typed_number && r.phone === `+${T1}` && r.contact === null) &&
      typedRows.some((r) => !r.typed_number && r.contact_id === B.id),
    'the recipient list marks the typed number, and B is B',
  );
  const typedWamid = (await q('select wamid from whatsapp_message where prospect_id = $1', [prospect?.id]))[0]?.wamid;
  const convsBefore = (await q('select count(*)::int as n from wacrm_conversation'))[0].n;
  await inbound(T1, { id: `wamid.in-${run}-typed-stop`, type: 'text', text: { body: 'STOP' }, context: { id: typedWamid } });
  const stopped = await waitFor(async () => (await q('select opted_out from wacrm_prospect where id = $1', [prospect?.id]))[0]?.opted_out);
  ok(stopped === true, 'its Stop opts the prospect out');
  const typedReply = (await typedRecipients()).find((r) => r.typed_number);
  ok(typedReply?.status === 'replied' && typedReply?.reply_text === 'STOP', `and shows on the recipient list (${typedReply?.status} “${typedReply?.reply_text}”)`);
  ok((await q('select count(*)::int as n from wacrm_conversation'))[0].n === convsBefore, 'but opens no inbox conversation');
  const typedAgain = (
    await cr('POST', '/broadcasts/audience', { token: owner, body: { audience: { type: 'all', contactIds: [], typedNumbers: [typedNational(1)] } } })
  ).json;
  ok(typedAgain.typed?.[0]?.status === 'opted_out' && typedAgain.count === 0, 'the next broadcast leaves it out');

  const listed = (await cr('GET', '/broadcasts', { token: owner })).json.broadcasts ?? [];
  ok(listed.some((b) => b.id === bid) && listed.some((b) => b.id === did), 'both are listed');
  const history = (await call('GET', '/admin/whatsapp/batches', { token: owner })).json.data ?? [];
  const inHistory = history.find((b) => b.id === bid);
  ok(inHistory?.source === 'wacrm' && inHistory?.name === `Smoke ${run}`, 'WhatsApp Messaging’s History shows it under its name');

  console.log('PIPELINES AND THE DASHBOARD');
  const dash0 = (await cr('GET', '/dashboard?days=7&tz=Asia/Kolkata', { token: owner })).json;
  const pipe = await cr('POST', '/pipelines', { token: owner, body: { name: `Sales ${run}`, stages: [{ name: 'Lead' }, { name: 'Trial' }] } });
  const stage = pipe.json.stages?.[0];
  ok(pipe.status === 201 && pipe.json.pipeline?.id && stage?.id, `a pipeline with two stages (${pipe.status})`);
  ok(pipe.json.pipeline?.currency === dash0.currency, `no currency chosen: the default one (${pipe.json.pipeline?.currency})`);
  // The deal form sends no currency any more (0050): the deal is in its pipeline's.
  const deal = await cr('POST', '/deals', {
    token: owner,
    body: { title: `Premium ${run}`, value: 1500, contact_id: A.id, pipeline_id: pipe.json.pipeline?.id, stage_id: stage?.id },
  });
  ok(deal.status === 201 && deal.json.deal?.value === 1500 && deal.json.deal?.conversation_id === conv?.id, 'a deal for the store, linked to its conversation');
  ok(deal.json.deal?.currency === dash0.currency, `in the pipeline's currency (${deal.json.deal?.currency})`);
  ok((await cr('PATCH', `/deals/${deal.json.deal?.id}`, { token: owner, body: { status: 'won' } })).status === 200, 'won');
  const dash1 = (await cr('GET', '/dashboard?days=7&tz=Asia/Kolkata', { token: owner })).json;
  ok(dash1.kpis?.dealsWon === dash0.kpis?.dealsWon + 1 && dash1.kpis?.dealsWonValue === dash0.kpis?.dealsWonValue + 1500, `the dashboard counts it (${dash1.kpis?.dealsWonValue})`);
  ok(dash1.pipeline?.pipelines?.some((p) => p.id === pipe.json.pipeline?.id), 'and lists the pipeline');
  // The newest broadcast made: the send to the typed numbers, the last one above (the dashboard orders
  // by when a broadcast was made, so a draft sent later is not the latest).
  ok(dash1.campaigns?.latestBroadcast?.id === typedBc.json.broadcast?.id, 'the latest broadcast is the newest one made');
  ok(dash1.setup?.whatsappConnected === true && dash1.setup?.hasApprovedTemplate === true, 'setup: sending ready, a template approved');
  ok((await cr('GET', '/dashboard?days=5', { token: owner })).status === 400, 'only 1, 7, 30 or 90 days');
  const activity = (await cr('GET', '/dashboard/activity', { token: owner })).json;
  const fed = activity.messages?.find((m) => m.conversation_id === conv?.id);
  ok(!!fed, 'the activity feed lists the store’s message');
  ok(fed?.contact?.name === A.name, `under the store's name ("${fed?.contact?.name}")`);

  console.log('PIPELINE CURRENCY');
  // Each pipeline has its own currency (0050, client 2026-12-03), and every deal in it is in that
  // currency, so the board and the dashboard never add rupees to dollars. The yen has no decimals,
  // which is what shows the written amount kept through a change (₹50.00 is 5000 minor, ¥50 is 50).
  const yen = await cr('POST', '/pipelines', { token: owner, body: { name: `Yen ${run}`, currency: 'jpy', stages: [{ name: 'Open' }] } });
  const yenId = yen.json.pipeline?.id;
  const yenStage = yen.json.stages?.[0]?.id;
  ok(yen.status === 201 && yen.json.pipeline?.currency === 'JPY', `a pipeline made in yen (${yen.status} ${yen.json.pipeline?.currency})`);
  const notMoney = await cr('POST', '/pipelines', { token: owner, body: { name: `Bad ${run}`, currency: 'XYZ' } });
  ok(notMoney.status === 400, `a code that is no currency is refused (${notMoney.status})`);
  const oldForm = await cr('POST', '/deals', {
    token: owner,
    body: { title: `Yen won ${run}`, value: 1200, currency: 'USD', contact_id: A.id, pipeline_id: yenId, stage_id: yenStage },
  });
  ok(
    oldForm.status === 201 && oldForm.json.deal?.currency === 'JPY' && oldForm.json.deal?.value === 1200 && oldForm.json.deal?.value_minor === 1200,
    `an older form's currency is ignored: the deal is in yen (${oldForm.json.deal?.currency} ${oldForm.json.deal?.value_minor})`,
  );
  const yenOpen = await cr('POST', '/deals', {
    token: owner,
    body: { title: `Yen open ${run}`, value: 50, contact_id: B.id, pipeline_id: yenId, stage_id: yenStage },
  });
  ok(yenOpen.status === 201 && yenOpen.json.deal?.currency === 'JPY', `a deal with no currency sent (${yenOpen.status})`);
  const wonBefore = (await cr('GET', '/dashboard?days=7&tz=Asia/Kolkata', { token: owner })).json;
  await cr('PATCH', `/deals/${oldForm.json.deal?.id}`, { token: owner, body: { status: 'won' } });
  const wonAfter = (await cr('GET', '/dashboard?days=7&tz=Asia/Kolkata', { token: owner })).json;
  const yenWon = (d) => d.kpis?.dealsWonValues?.find((w) => w.currency === 'JPY')?.value ?? 0;
  ok(yenWon(wonAfter) === yenWon(wonBefore) + 1200, `the dashboard's won value has a yen figure (+${yenWon(wonAfter) - yenWon(wonBefore)})`);
  ok(wonAfter.kpis?.dealsWonValue === wonBefore.kpis?.dealsWonValue, 'and the yen is not added to the default currency');
  ok(wonAfter.kpis?.dealsWonValues?.[0]?.currency === wonAfter.currency, 'the default currency comes first');
  const yenCard = wonAfter.pipeline?.pipelines?.find((p) => p.id === yenId);
  const yenStageCard = wonAfter.pipeline?.stages?.find((s) => s.id === yenStage);
  ok(yenCard?.currency === 'JPY' && yenStageCard?.totalValue === 50, `the pipeline card: in yen, the open deal's 50 (${yenCard?.currency} ${yenStageCard?.totalValue})`);

  const toRupees = await cr('PATCH', `/pipelines/${yenId}`, { token: owner, body: { currency: 'INR' } });
  ok(toRupees.status === 200 && toRupees.json.pipeline?.currency === 'INR' && toRupees.json.deals_relabelled === 2, `the pipeline changed to rupees, its 2 deals with it (${toRupees.json.deals_relabelled})`);
  const relabelled = (await cr('GET', `/deals?pipelineId=${yenId}`, { token: owner })).json.deals ?? [];
  const open2 = relabelled.find((d) => d.id === yenOpen.json.deal?.id);
  ok(open2?.currency === 'INR' && open2?.value === 50 && open2?.value_minor === 5000, `the amount written is kept: ₹50, 5000 paise (${open2?.value} / ${open2?.value_minor})`);
  const renamed = await cr('PATCH', `/pipelines/${yenId}`, { token: owner, body: { name: `Rupee ${run}` } });
  ok(renamed.status === 200 && renamed.json.pipeline?.currency === 'INR' && renamed.json.deals_relabelled === 0, 'a rename alone keeps the currency');
  ok((await cr('PATCH', `/pipelines/${yenId}`, { token: owner, body: {} })).status === 400, 'a change with nothing in it is refused');

  const usd = await cr('POST', '/pipelines', { token: owner, body: { name: `Dollar ${run}`, currency: 'USD', stages: [{ name: 'Lead' }] } });
  const moved = await cr('PATCH', `/deals/${yenOpen.json.deal?.id}`, {
    token: owner,
    body: { pipeline_id: usd.json.pipeline?.id, stage_id: usd.json.stages?.[0]?.id },
  });
  ok(moved.status === 200 && moved.json.deal?.currency === 'USD' && moved.json.deal?.value === 50, `a deal moved to a dollar pipeline is in dollars, $50 (${moved.json.deal?.currency} ${moved.json.deal?.value})`);
  const eur = await cr('PATCH', `/deals/${yenOpen.json.deal?.id}`, { token: owner, body: { currency: 'EUR', value: 75 } });
  ok(eur.status === 200 && eur.json.deal?.currency === 'USD' && eur.json.deal?.value === 75, `a currency sent with an edit is ignored (${eur.json.deal?.currency} ${eur.json.deal?.value})`);
  const mismatch = await db
    .query(`update wacrm_deal set currency = 'EUR' where id = $1`, [yenOpen.json.deal?.id])
    .then(() => 'saved', (e) => e.code);
  ok(mismatch === '23503', `the database itself refuses a deal in another currency than its pipeline (${mismatch})`);

  console.log('AUTO-REPLY');
  // Last on purpose: while it is on, every store message is judged, and a question answered, which would
  // add to the "sent" counts above. SETUP switches it off and the end of the run switches it off again.
  // The AI auto-reply (docs/wacrm.md §6a, client 2026-12-15), against the stand-in model above. Its
  // settings: the WAIT (auto_reply_delay_minutes, default 0: the webhook asks for a pass once the message
  // has settled, 10 s; with a wait, the 15-second sweep ends it) and the GAP (reply_target_minutes: the
  // AI does not judge a store message within that many minutes of its own last reply). First with no
  // wait, then with a 1-minute wait, both with a 1-minute gap on the real clock: about four minutes.
  const OLD_TEXT = 'Hello, welcome to Tejotime! We got your message and will reply shortly.';
  const PERSON_TEXT = 'Hi, how can we help?';
  const aiTo = (s) => sent.filter((x) => x.body?.to === s.phone && x.body?.type === 'text' && x.body?.text?.body === AI_ANSWER);
  const sentTo = (s) => sent.filter((x) => x.body?.to === s.phone);
  const asked = (s) => aiCalls.filter((c) => c.store === s.name);
  const secondsAgo = (n) => String(Math.floor(Date.now() / 1000) - n);
  const SETTLE = 10_000;
  const PASS = 16_000; // one 15-second sweep and a margin
  const convOf = async (s) => (await cr('GET', `/conversations?contactId=${s.id}`, { token: owner })).json.conversations?.[0];
  const convRow = async (s) =>
    (await q('select auto_reply_checked_at, last_auto_reply_at from wacrm_conversation where business_id = $1', [s.id]))[0];

  const E = await store('E', { national: inNational(5) });
  const F = await store('F', { national: inNational(6) });
  const G = await store('G', { national: inNational(7) });
  const H = await store('H', { national: inNational(3) });
  const I = await store('I', { national: inNational(8) });
  const J = await store('J', { national: inNational(9) });
  const K = await store('K', { national: inNational(0) });
  const L = await store('L', { national: inNational(10) }); // every digit is taken: run * 10 + 10
  ok([E, F, G, H, I, J, K, L].every((s) => s.status === 201 && s.id), 'eight more stores');

  // Before it is switched on: store I writes and a person answers it.
  await inbound(I.phone, { id: `wamid.auto-${run}-i1`, type: 'text', text: { body: 'Hello?' } });
  const iConv = await convOf(I);
  ok((await cr('POST', '/send', { token: owner, body: { conversation_id: iConv?.id, message_type: 'text', content_text: PERSON_TEXT } })).status === 200, 'a person answers store I');

  ok((await cr('PUT', '/settings', { token: owner, body: { auto_reply_delay_minutes: -1 } })).status === 400, 'a negative wait is a 400');
  // The old fixed text, as a panel tab opened before the deploy still sends it: kept, never sent.
  const on = await cr('PUT', '/settings', {
    token: owner,
    body: { auto_reply_enabled: true, auto_reply_text: OLD_TEXT, auto_reply_delay_minutes: 0, reply_target_minutes: 1 },
  });
  ok(
    on.status === 200 &&
      on.json.auto_reply_enabled === true &&
      on.json.auto_reply_ai_ready === true &&
      on.json.auto_reply_delay_minutes === 0 &&
      on.json.reply_target_minutes === 1,
    `switched on with no wait and a 1-minute gap; the AI is ready (${on.status})`,
  );
  const kept = (await cr('GET', '/settings', { token: owner })).json;
  ok(kept.auto_reply_enabled === true && kept.auto_reply_delay_minutes === 0 && kept.reply_target_minutes === 1, 'and kept');

  // Try a message: the same prompt and checks, nothing sent.
  const sentBeforeTry = sent.length;
  const tryQuiet = await cr('POST', '/auto-reply/try', { token: owner, body: { text: 'Welcome to Kriva Skin & Hair Clinic' } });
  ok(tryQuiet.status === 200 && tryQuiet.json.action === 'skip' && tryQuiet.json.kind === 'automated', `Try a message: a greeting would get nothing (${tryQuiet.status} ${tryQuiet.json.action})`);
  const tryAnswer = await cr('POST', '/auto-reply/try', { token: owner, body: { text: 'how does this work?' } });
  ok(tryAnswer.status === 200 && tryAnswer.json.action === 'reply' && tryAnswer.json.reply === AI_ANSWER, 'a question would get the model’s answer');
  const tryPrice = await cr('POST', '/auto-reply/try', { token: owner, body: { text: 'price?' } });
  ok(tryPrice.status === 200 && tryPrice.json.action === 'rejected' && tryPrice.json.reason === 'price', 'a reply with a price would be refused');
  ok(sent.length === sentBeforeTry, 'and trying sends nothing');
  ok(aiCalls.at(-1)?.auth === `Bearer ${AI_KEY}` && aiCalls.at(-1)?.format === 'json_object', 'the model is asked with the AUTOFILL key, for a JSON answer');

  // NO WAIT. J's WhatsApp Business greets us: judged once, and nothing goes back.
  await inbound(J.phone, { id: `wamid.auto-${run}-j1`, type: 'text', text: { body: '🌸 Welcome to J Skin & Hair Clinic 🌸 How can we help you today?' } });
  const jJudged = await waitFor(() => asked(J)[0], 30_000);
  ok(!!jJudged && jJudged.newLines.join(' ').includes('Welcome to J Skin'), 'store J’s greeting is judged by the model, which is told the store’s name');
  await sleep(2_000);
  ok(sentTo(J).length === 0, 'and gets NO reply: a store’s bot is never answered by ours');
  const jRow = await convRow(J);
  ok(!!jRow?.auto_reply_checked_at && jRow.last_auto_reply_at === null, 'judged, and no gap started');

  // J's person asks: answered once the message has settled, not on the next sweep.
  const jAt = Date.now();
  await inbound(J.phone, { id: `wamid.auto-${run}-j2`, type: 'text', text: { body: 'how does this work?' } });
  const jAnswer = await waitFor(() => aiTo(J)[0], 30_000);
  const jSecs = jAnswer ? (jAnswer.at - jAt) / 1000 : null;
  ok(!!jAnswer && jSecs >= SETTLE / 1000 - 1 && jSecs <= SETTLE / 1000 + 8, `store J’s question gets the model’s answer once it has settled (${jSecs?.toFixed(1) ?? '-'} s)`);
  ok(!!jAnswer && jAnswer.url.includes(`/${WACRM_SENDER}/messages`), 'from the WACRM sender');
  ok(
    asked(J).length === 2 &&
      asked(J)[1].newLines.join('|') === 'how does this work?' &&
      asked(J)[1].user.includes('[Business] 🌸 Welcome to J Skin'),
    'the model saw the greeting as context and only the question as new',
  );

  // I writes again: a person answered it, so the chat is the person's.
  await inbound(I.phone, { id: `wamid.auto-${run}-i2`, type: 'text', text: { body: 'how does this work?' } });
  // F says Stop, then Hello.
  await inbound(F.phone, { id: `wamid.auto-${run}-f1`, type: 'text', text: { body: 'STOP' } });
  await inbound(F.phone, { id: `wamid.auto-${run}-f2`, type: 'text', text: { body: 'Hello' } });
  // G: a message Meta delivered two hours late.
  const lateId = `wamid.auto-${run}-g1`;
  await inbound(G.phone, { id: lateId, type: 'text', text: { body: 'how does this work?' }, timestamp: secondsAgo(2 * 3600) });
  // K: the model is down for a moment. H: the model writes a price.
  await inbound(K.phone, { id: `wamid.auto-${run}-k1`, type: 'text', text: { body: 'model down? how does this work' } });
  await inbound(H.phone, { id: `wamid.auto-${run}-h1`, type: 'text', text: { body: 'price?' } });
  // E: its greeting and its person's question at once, and Meta re-delivers the greeting.
  const e1 = `wamid.auto-${run}-e1`;
  await Promise.all([
    inbound(E.phone, { id: e1, type: 'text', text: { body: 'Thank you for contacting E Salon! We will get back to you.' } }),
    inbound(E.phone, { id: `wamid.auto-${run}-e2`, type: 'text', text: { body: 'what is this?' } }),
  ]);
  await inbound(E.phone, { id: e1, type: 'text', text: { body: 'Thank you for contacting E Salon! We will get back to you.' } });
  const eAnswer = await waitFor(() => aiTo(E)[0], 30_000);
  ok(!!eAnswer, 'store E: a greeting and a question at once get the answer');
  // K was judged first (the oldest), before E: its minute of rest is far from over.
  ok(
    asked(K).length === 1 && sentTo(K).length === 0 && (await convRow(K))?.auto_reply_checked_at === null,
    'the model is down for store K: nothing sent, and its message is given back to be judged again',
  );
  // J writes again at once: within the minute of the AI's reply.
  await inbound(J.phone, { id: `wamid.auto-${run}-j3`, type: 'text', text: { body: 'what is this?' } });
  // One settle and one sweep more, which would ask or send again if a claim or the gap let it.
  await sleep(SETTLE + PASS);
  ok(aiTo(E).length === 1 && asked(E).length === 1 && asked(E)[0].newLines.length === 2, `one model call for the burst, one reply (${asked(E).length} calls, ${aiTo(E).length} replies)`);
  ok(aiTo(J).length === 1 && asked(J).length === 2, `store J writes again within the minute of the AI’s reply: not even judged (${asked(J).length} calls)`);
  ok(asked(I).length === 0 && sentTo(I).length === 1, 'store I, which a person answered, is left to the person: the model is not asked');
  const [fRow] = await q('select whatsapp_opted_out from business where id = $1', [F.id]);
  ok(fRow?.whatsapp_opted_out === true && sentTo(F).length === 0 && asked(F).length === 0, 'a Stop opts the store out, and nothing it writes is judged or answered');
  const [late] = await q('select count(*)::int as n from wacrm_message where wamid = $1', [lateId]);
  ok(late.n === 1 && sentTo(G).length === 0 && asked(G).length === 0, 'a message delivered two hours late is stored, not judged');
  ok(asked(H).length === 1 && sentTo(H).length === 0, 'the model writes a price: refused, nothing sent');

  // What the AI made of each judged message is shown under it in the inbox (0062).
  const jMsgs = (await cr('GET', `/conversations/${(await convOf(J))?.id}/messages`, { token: owner })).json.messages ?? [];
  const jGreeting = jMsgs.find((m) => m.message_id === `wamid.auto-${run}-j1`);
  ok(jGreeting?.ai_kind === 'automated' && jGreeting?.ai_outcome === 'quiet', `the inbox shows J’s greeting as "AI stayed quiet · Automatic message" (${jGreeting?.ai_kind}/${jGreeting?.ai_outcome})`);
  const jQuestion = jMsgs.find((m) => m.message_id === `wamid.auto-${run}-j2`);
  ok(jQuestion?.ai_kind === 'question' && jQuestion?.ai_outcome === 'replied', `and J’s question as "AI replied · Question" (${jQuestion?.ai_kind}/${jQuestion?.ai_outcome})`);
  const [hPrice] = await q('select ai_kind, ai_outcome from wacrm_message where wamid = $1', [`wamid.auto-${run}-h1`]);
  ok(hPrice?.ai_kind === 'question' && hPrice?.ai_outcome === 'held', `H’s price question as "AI's reply not sent" (${hPrice?.ai_kind}/${hPrice?.ai_outcome})`);
  const [agentRows] = await q(
    `select count(*)::int as n from wacrm_message m join wacrm_conversation c on c.id = m.conversation_id
      where c.business_id = any($1::uuid[]) and m.sender_type <> 'customer' and (m.ai_kind is not null or m.ai_outcome is not null)`,
    [[E.id, J.id, H.id, K.id, I.id]],
  );
  ok(agentRows.n === 0, 'only store messages carry a judgement, never ours');
  const [noIFlag] = await q('select whatsapp_interested from business where id = $1', [J.id]);
  ok(noIFlag?.whatsapp_interested === false, 'a question alone does not mark a store interested');

  const botRow = await waitFor(
    async () => (await q('select sender_type, content_text, status, ai_generated from wacrm_message where wamid = $1', [eAnswer?.id]))[0],
    5_000,
  );
  ok(
    botRow?.sender_type === 'bot' && botRow?.content_text === AI_ANSWER && botRow?.status === 'sent' && botRow?.ai_generated === true,
    'it is stored in the chat as an AI reply (sender bot, ai_generated)',
  );
  const eConv = await convOf(E);
  const eMsgs = (await cr('GET', `/conversations/${eConv?.id}/messages`, { token: owner })).json.messages ?? [];
  ok(eMsgs.some((m) => m.message_id === eAnswer?.id && m.sender_type === 'bot' && m.ai_generated === true), 'the inbox lists it with the AI badge');
  ok(eConv?.unread_count === 2 && eConv?.last_reply_at === null, `the chat stays unread (${eConv?.unread_count}) and has no reply from a person`);
  // The reply queue lists only the 6 longest-waiting chats, and this run alone leaves 8 waiting by now,
  // so E (7th) fell off it on a fresh database (first run, 2026-12-15). A, F and G are done with: close them.
  for (const s of [A, F, G]) {
    const c = await convOf(s);
    if (c) await cr('PATCH', `/conversations/${c.id}`, { token: owner, body: { status: 'closed' } });
  }
  const dashE = (await cr('GET', '/dashboard?days=7&tz=Asia/Kolkata', { token: owner })).json;
  ok(dashE.attention?.queue?.some((x) => x.conversationId === eConv?.id), 'so the store stays in the reply queue, waiting for a person');
  ok((dashE.replies?.ai?.replies ?? 0) >= 2, `the dashboard counts the AI replies (${dashE.replies?.ai?.replies})`);

  // A minute on, on the real clock: the gap runs from when J's AI reply was due (its stamp).
  const { last_auto_reply_at: anchor } = await convRow(J);
  const resumeAt = new Date(anchor).getTime() + 61_000;
  if (resumeAt > Date.now()) await sleep(resumeAt - Date.now());
  await inbound(J.phone, { id: `wamid.auto-${run}-j4`, type: 'text', text: { body: 'how does it work exactly?' } });
  await inbound(I.phone, { id: `wamid.auto-${run}-i3`, type: 'text', text: { body: 'what is this?' } });
  ok(!!(await waitFor(() => aiTo(J)[1], 30_000)), 'store J asks again a minute after the AI’s reply: answered again');
  ok(asked(J).at(-1)?.newLines.length === 2, 'with the message from within the minute judged alongside');
  await sleep(PASS);
  ok(asked(I).length === 0 && sentTo(I).length === 1, 'store I still gets nothing a minute later: the AI stays out of a person’s chat for 24 hours');
  // K's minute of rest (AUTO_REPLY_BUSY_COOLDOWN_SECONDS) is over: its message is judged again.
  const kAnswer = await waitFor(() => aiTo(K)[0], 60_000);
  const kRest = asked(K).length === 2 ? (asked(K)[1].at - asked(K)[0].at) / 1000 : null;
  ok(!!kAnswer && kRest !== null && kRest >= 59, `store K is asked again a minute after the model was down, and answered (${kRest?.toFixed(0) ?? '-'} s later)`);

  // INTERESTED (0062): E, a gap after its AI reply, asks for details. The AI answers and marks E Interested
  // (the flag the Interested button sets); each owner admin hears about it once.
  const ownerNotes = async (token) => ((await cr('GET', '/notifications', { token })).json.notifications ?? []).filter((n) => n.type === 'store_interested');
  const [eFlagBefore] = await q('select whatsapp_interested from business where id = $1', [E.id]);
  const notesBefore = (await ownerNotes(owner)).length;
  const notes2Before = (await ownerNotes(owner2)).length;
  const { last_auto_reply_at: eAnchor } = await convRow(E);
  const eResume = new Date(eAnchor).getTime() + 61_000;
  if (eResume > Date.now()) await sleep(eResume - Date.now());
  await inbound(E.phone, { id: `wamid.auto-${run}-e3`, type: 'text', text: { body: 'ok please send details' } });
  ok(!!(await waitFor(() => aiTo(E)[1], 30_000)), 'store E asks for details: the AI answers');
  const [eFlag] = await q('select whatsapp_interested from business where id = $1', [E.id]);
  ok(eFlagBefore?.whatsapp_interested === false && eFlag?.whatsapp_interested === true, 'and ticks E’s Interested flag (it was off)');
  const eNotes = (await ownerNotes(owner)).filter((n) => n.conversation_id === eConv?.id);
  ok(
    (await ownerNotes(owner)).length === notesBefore + 1 && eNotes.length === 1 && String(eNotes[0]?.body).includes(E.name),
    `the owner gets one "Store interested" notification naming the store, opening its chat ("${eNotes[0]?.body}")`,
  );
  ok((await ownerNotes(owner2)).length === notes2Before + 1, 'and so does the other owner admin');
  const [empNotes] = await q("select count(*)::int as n from wacrm_notification where admin_id = $1 and type = 'store_interested'", [emp.id]);
  ok(empNotes.n === 0, 'an employee admin gets none (WACRM is owner-only)');
  const eMsgs2 = (await cr('GET', `/conversations/${eConv?.id}/messages`, { token: owner })).json.messages ?? [];
  const eAsk = eMsgs2.find((m) => m.message_id === `wamid.auto-${run}-e3`);
  ok(eAsk?.ai_kind === 'interested' && eAsk?.ai_outcome === 'replied', `the inbox shows "AI replied · Interested" under it (${eAsk?.ai_kind}/${eAsk?.ai_outcome})`);
  const eContact = (await cr('GET', `/contacts?search=${encodeURIComponent(E.name)}`, { token: owner })).json;
  const eContactRow = (eContact.contacts ?? []).find((c) => c.id === E.id);
  ok(eContactRow?.store?.interested === true, `Contacts show it as interested (${eContactRow?.store?.interested})`);

  // YES / NO TEMPLATE (client 2026-12-16, docs/wacrm.md §6a): a Hindi template with two quick replies.
  // The send marks them INTERESTED / NOT_INTERESTED; a Yes tap ticks Interested, rings every owner
  // admin once and gets the fixed thank-you with no model call; a No tap opts the store out.
  const THANKS = 'धन्यवाद! 🙏 हमारी टीम जल्द ही आपको कॉल करेगी और TejoTime शुरू करने में आपकी मदद करेगी।';
  const YN_TEMPLATE = `wacrm_yn_${run}`;
  const M = await store('M', { national: inNational(11) });
  const N = await store('N', { national: inNational(12) });
  ok(M.status === 201 && N.status === 201, 'two more stores, for the Yes / No template');
  await q(
    `insert into wacrm_template (name, language, category, body_text, buttons, status, meta_template_id)
     values ($1, 'hi', 'Marketing', $2, $3::jsonb, 'APPROVED', $4)`,
    [
      YN_TEMPLATE,
      'नमस्ते {{1}} 🙏 क्या आप अपनी दुकान के लिए TejoTime शुरू करना चाहेंगे?',
      JSON.stringify([{ type: 'QUICK_REPLY', text: 'हाँ, रुचि है' }, { type: 'QUICK_REPLY', text: 'नहीं, धन्यवाद' }]),
      `meta-${YN_TEMPLATE}`,
    ],
  );
  const ynTpl = ((await cr('GET', '/templates', { token: owner })).json.templates ?? []).find((t) => t.name === YN_TEMPLATE);
  ok(ynTpl?.status === 'APPROVED', 'the Yes / No template is listed');
  const ynBefore = sent.length;
  const ynBc = await cr('POST', '/broadcasts', {
    token: owner,
    body: {
      mode: 'send',
      name: `YesNo ${run}`,
      template_id: ynTpl?.id,
      audience: { type: 'all', contactIds: [M.id, N.id] },
      variables: { 1: { type: 'field', value: 'company' } },
      requestId: randomUUID(),
    },
  });
  ok(ynBc.status === 201 && ynBc.json.broadcast?.total_recipients === 2, `sent to the two stores (${ynBc.status})`);
  await waitFor(async () => {
    const b = (await cr('GET', `/broadcasts/${ynBc.json.broadcast?.id}`, { token: owner })).json.broadcast;
    return b && b.status !== 'sending' ? b : null;
  });
  const ynSent = (s) => sent.slice(ynBefore).find((x) => x.body?.to === s.phone && x.body?.type === 'template');
  const buttonsOf = (s) => (ynSent(s)?.body?.template?.components ?? []).filter((c) => c.type === 'button');
  const payloads = (s) => buttonsOf(s).map((b) => `${b.sub_type}:${b.index}:${b.parameters?.[0]?.payload}`).join(' ');
  ok(
    payloads(M) === 'quick_reply:0:INTERESTED quick_reply:1:NOT_INTERESTED' && payloads(N) === payloads(M),
    `the send marks the two buttons INTERESTED and NOT_INTERESTED (${payloads(M)})`,
  );

  const yesNotesBefore = (await ownerNotes(owner)).length;
  const yes2NotesBefore = (await ownerNotes(owner2)).length;
  await inbound(M.phone, {
    id: `wamid.yn-${run}-m1`,
    type: 'button',
    context: { id: ynSent(M)?.id },
    button: { text: 'हाँ, रुचि है', payload: 'INTERESTED' },
  });
  // N taps No; Meta's own payload for a button sent with none: the label decides.
  await inbound(N.phone, {
    id: `wamid.yn-${run}-n1`,
    type: 'button',
    context: { id: ynSent(N)?.id },
    button: { text: 'नहीं, धन्यवाद', payload: 'No-Button-Payload' },
  });
  const [mFlag] = await q('select whatsapp_interested, whatsapp_opted_out from business where id = $1', [M.id]);
  ok(mFlag?.whatsapp_interested === true && mFlag?.whatsapp_opted_out === false, 'a Yes tap ticks the store Interested, and does not opt it out');
  ok(
    (await ownerNotes(owner)).length === yesNotesBefore + 1 && (await ownerNotes(owner2)).length === yes2NotesBefore + 1,
    'and each owner admin gets one "Store interested" notification',
  );
  const mNote = (await ownerNotes(owner)).find((n) => n.business_id === M.id || String(n.body).includes(M.name));
  ok(!!mNote && mNote.conversation_id === (await convOf(M))?.id, 'naming the store and opening its chat');
  const [nFlag] = await q('select whatsapp_interested, whatsapp_opted_out from business where id = $1', [N.id]);
  ok(nFlag?.whatsapp_opted_out === true && nFlag?.whatsapp_interested === false, 'a No tap opts the store out and does not mark it interested');
  const replyOf = async (s) => (await q(`select status, reply_text from whatsapp_message where business_id = $1 and wamid = $2`, [s.id, ynSent(s)?.id]))[0];
  const mReply = await replyOf(M);
  const nReply = await replyOf(N);
  ok(mReply?.status === 'replied' && mReply?.reply_text === 'हाँ, रुचि है', `the campaign row of the Yes store is "replied" with its label (${mReply?.status}/${mReply?.reply_text})`);
  ok(nReply?.status === 'replied' && nReply?.reply_text === 'नहीं, धन्यवाद', `and the No store’s too (${nReply?.status}/${nReply?.reply_text})`);

  // A repeat Yes (a second device, a re-tap) does not ring the bell again.
  await inbound(M.phone, {
    id: `wamid.yn-${run}-m2`,
    type: 'button',
    context: { id: ynSent(M)?.id },
    button: { text: 'हाँ, रुचि है', payload: 'INTERESTED' },
  });
  ok((await ownerNotes(owner)).length === yesNotesBefore + 1, 'a second Yes tap rings nothing more');

  // The settle and one sweep later: the Yes store has its thank-you, from the WACRM sender, with no model call.
  const thanks = await waitFor(() => sent.find((x) => x.body?.to === M.phone && x.body?.type === 'text' && x.body?.text?.body === THANKS), 30_000);
  ok(!!thanks && thanks.url.includes(`/${WACRM_SENDER}/messages`), 'the Yes store gets the fixed thank-you from the WACRM sender');
  await sleep(SETTLE + PASS);
  ok(sent.filter((x) => x.body?.to === M.phone && x.body?.text?.body === THANKS).length === 1, 'once: the second tap, within the gap, gets none');
  ok(asked(M).length === 0 && asked(N).length === 0, 'the model was never asked about either tap');
  ok(sentTo(N).filter((x) => x.body?.type !== 'template').length === 0, 'the No store gets nothing back');
  const [thanksRow] = await q('select sender_type, content_text, ai_generated, status from wacrm_message where wamid = $1', [thanks?.id]);
  ok(
    thanksRow?.sender_type === 'bot' && thanksRow?.content_text === THANKS && thanksRow?.ai_generated === false,
    'the thank-you is stored as a bot message without the AI badge',
  );
  const mConv = await convOf(M);
  ok(mConv?.last_reply_at === null, 'it never counts as a person’s reply: the chat stays waiting');

  // A later campaign leaves the No store out.
  const nAgain = (await cr('POST', '/broadcasts/audience', { token: owner, body: { audience: { type: 'all', contactIds: [N.id] } } })).json;
  ok(nAgain.count === 0 && nAgain.excluded?.opted_out >= 1, `a later campaign leaves the No store out (${nAgain.count}, opted out ${nAgain.excluded?.opted_out})`);
  await q('delete from wacrm_template where name = $1', [YN_TEMPLATE]);

  // ── Every variable, wherever it sits (client, 2026-12-24) ───────────────────────────────────────
  // The client's page template: {{1}} in the text header, in the body and in the "Visit website" URL
  // button (https://www.tejotime.com/{{1}}). The wizards listed the body's placeholders alone, so this
  // template could never be sent from them (the send threw "requires a buttonParams[0] value"). Now
  // every slot is mapped and filled per store, and the button gets the store's number alone, because
  // Meta appends the value to the link's fixed part.
  console.log('EVERY VARIABLE: HEADER, BODY AND URL BUTTON');
  const PAGE_TEMPLATE = `wacrm_page_${run}`;
  const P = await store('P', { national: inNational(13) });
  ok(P.status === 201 && P.id, 'a store for the page template');
  await q(
    `insert into wacrm_template (name, language, category, header_type, header_content, body_text, footer_text, buttons, status, meta_template_id)
     values ($1, 'hi', 'Marketing', 'text', 'TejoTime for {{1}}', $2, 'Reply STOP to opt out', $3::jsonb, 'APPROVED', $4)`,
    [
      PAGE_TEMPLATE,
      'नमस्ते {{1}} 🙏 आपका TejoTime पेज तैयार है! {{2}}',
      JSON.stringify([{ type: 'URL', text: 'Visit website', url: 'https://www.tejotime.com/{{1}}', example: 'https://www.tejotime.com/919998962525' }]),
      `meta-${PAGE_TEMPLATE}`,
    ],
  );
  const pageTpl = ((await cr('GET', '/templates', { token: owner })).json.templates ?? []).find((t) => t.name === PAGE_TEMPLATE);
  ok(pageTpl?.status === 'APPROVED' && pageTpl?.buttons?.[0]?.url === 'https://www.tejotime.com/{{1}}', 'the page template is listed with its URL button');
  const typedP = `91${inNational(15)}`;
  const pageBody = (variables) => ({
    mode: 'send',
    name: `Page ${run}`,
    template_id: pageTpl?.id,
    audience: { type: 'all', contactIds: [P.id], typedNumbers: [`+${typedP}`] },
    variables,
    requestId: randomUUID(),
  });
  const bodyOnly = await cr('POST', '/broadcasts', {
    token: owner,
    body: pageBody({ 1: { type: 'field', value: 'company', fallback: 'there' }, 2: { type: 'static', value: 'Open it today.' } }),
  });
  ok(
    bodyOnly.status === 400 &&
      bodyOnly.json.error?.message?.includes('{{1}} in the header') &&
      bodyOnly.json.error?.message?.includes('{{1}} in the "Visit website" button'),
    `the header's and the button's {{1}} must be mapped too, and the 400 says where (${bodyOnly.status} ${bodyOnly.json.error?.message})`,
  );
  const pageBefore = sent.length;
  const pageBc = await cr('POST', '/broadcasts', {
    token: owner,
    body: pageBody({
      header: { type: 'field', value: 'company', fallback: 'there' },
      1: { type: 'field', value: 'company', fallback: 'there' },
      2: { type: 'static', value: 'Open it today.' },
      button_0: { type: 'field', value: 'store_number', fallback: 'about' },
    }),
  });
  ok(
    pageBc.status === 201 && pageBc.json.broadcast?.total_recipients === 2,
    `sent to the store and the typed number (${pageBc.status} ${pageBc.json.error?.message ?? ''})`,
  );
  await waitFor(async () => {
    const b = (await cr('GET', `/broadcasts/${pageBc.json.broadcast?.id}`, { token: owner })).json.broadcast;
    return b && b.status !== 'sending' ? b : null;
  });
  const pageSent = (phone) => sent.slice(pageBefore).find((x) => x.body?.to === phone && x.body?.type === 'template');
  const part = (phone, type) => (pageSent(phone)?.body?.template?.components ?? []).find((c) => c.type === type);
  const texts = (c) => (c?.parameters ?? []).map((p) => p.text).join(' | ');
  ok(texts(part(P.phone, 'header')) === `WACRM P ${run}`, `the store's header: its name (${texts(part(P.phone, 'header'))})`);
  ok(texts(part(P.phone, 'body')) === `WACRM P ${run} | Open it today.`, `the store's body (${texts(part(P.phone, 'body'))})`);
  const pBtn = part(P.phone, 'button');
  ok(
    pBtn?.sub_type === 'url' && pBtn?.index === '0' && texts(pBtn) === P.phone,
    `the store's URL button: its number alone, so the link is https://www.tejotime.com/<number> (${pBtn?.sub_type} ${pBtn?.index} ${texts(pBtn)})`,
  );
  ok(
    texts(part(typedP, 'header')) === 'there' && texts(part(typedP, 'button')) === 'about',
    `the typed number gets its fallbacks in the header and the button (${texts(part(typedP, 'header'))}, ${texts(part(typedP, 'button'))})`,
  );
  await q('delete from wacrm_template where name = $1', [PAGE_TEMPLATE]);

  // A 1-MINUTE WAIT: the answer goes only once nobody has answered within the minute.
  const wait1 = await cr('PUT', '/settings', { token: owner, body: { auto_reply_delay_minutes: 1 } });
  ok(wait1.status === 200 && wait1.json.auto_reply_delay_minutes === 1 && wait1.json.reply_target_minutes === 1, `now a 1-minute wait, the gap kept (${wait1.status})`);
  const hAt = Date.now();
  await inbound(H.phone, { id: `wamid.auto-${run}-h2`, type: 'text', text: { body: 'how does this work?' } });
  // L asks now, and a person closes the chat without a reply before its minute is over.
  await inbound(L.phone, { id: `wamid.auto-${run}-l1`, type: 'text', text: { body: 'how does this work?' } });
  ok((await cr('PATCH', `/conversations/${(await convOf(L))?.id}`, { token: owner, body: { status: 'closed' } })).status === 200, 'a person closes store L’s chat');
  await sleep(SETTLE + PASS);
  ok(aiTo(H).length === 0, 'store H asked less than a minute ago: nothing yet');
  const hAnswer = await waitFor(() => aiTo(H)[0], 75_000);
  ok(!!hAnswer && hAnswer.at - hAt >= 60_000, `store H gets the answer once its minute is over, not before (${hAnswer ? Math.round((hAnswer.at - hAt) / 1000) : '-'} s)`);
  await sleep(PASS);
  ok(sentTo(L).length === 0 && asked(L).length === 0, 'store L, whose chat a person closed, gets nothing, and the model is not asked');
  ok(
    aiTo(E).length === 2 && aiTo(J).length === 2 && aiTo(H).length === 1 && aiTo(K).length === 1 && aiTo(I).length === 0,
    `one each, not more (E ${aiTo(E).length}, J ${aiTo(J).length}, H ${aiTo(H).length}, K ${aiTo(K).length}, I ${aiTo(I).length})`,
  );

  // Off, with no wait again, so a question would be answered once settled if it were on.
  const off = await cr('PUT', '/settings', { token: owner, body: { auto_reply_enabled: false, auto_reply_delay_minutes: 0 } });
  ok(off.status === 200 && off.json.auto_reply_enabled === false, 'switched off');
  const calls = asked(J).length;
  await inbound(J.phone, { id: `wamid.auto-${run}-j5`, type: 'text', text: { body: 'what is this?' } });
  await sleep(SETTLE + PASS);
  ok(aiTo(J).length === 2 && asked(J).length === calls, 'switched off: the model is not asked, nothing sent');
  ok(sent.every((x) => x.body?.text?.body !== OLD_TEXT), 'and the old fixed text never went to anyone');
}

main()
  .catch((err) => {
    fail++;
    console.error('  ✗ FAIL: threw', err);
  })
  .finally(async () => {
    console.log(`\n${pass} passed, ${fail} failed`);
    // A run that threw inside AUTO-REPLY must not leave it answering the next run's messages.
    await db.query('update wacrm_settings set auto_reply_enabled = false, auto_reply_delay_minutes = 0, reply_target_minutes = 5').catch(() => undefined);
    await db.end().catch(() => undefined);
    stub.close();
    aiStub.close();
    process.exit(fail ? 1 : 0);
  });
