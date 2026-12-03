// End-to-end smoke test for WhatsApp Messaging (docs/whatsapp-marketing.md): the platform owner's
// template messages to STORES from the admin panel. Real HTTP against a running API + a migrated,
// seeded throwaway database, which this script also reads (wamids, flags).
//
// No message can leave the machine: the script runs its own stand-in for Meta's Graph API and the
// API under test is pointed at it with WHATSAPP_API_BASE_URL. Store numbers are +91 5… (no Indian
// mobile starts with 5) and +1 555… (not an assigned NANP area code).
//
// RUNNING IT
//   cd backend
//   DATABASE_URL=<throwaway> npm run migrate && DATABASE_URL=<throwaway> npm run seed
//   DATABASE_URL=<throwaway> SMS_ENABLED=false WHATSAPP_ENABLED=false \
//     WHATSAPP_API_BASE_URL=http://localhost:8790 WHATSAPP_ACCESS_TOKEN=smoke \
//     WHATSAPP_PHONE_NUMBER_ID=smoke WHATSAPP_MARKETING_PHONE_NUMBER_ID=smoke-marketing \
//     WHATSAPP_APP_SECRET=smoke-app-secret WHATSAPP_WEBHOOK_VERIFY_TOKEN=smoke-verify WHATSAPP_TEST_TO= \
//     WHATSAPP_MARKETING_SEND_INTERVAL_MS=50 npm run dev
//   SMOKE_DATABASE_URL=<the same throwaway> node scripts/smoke-whatsapp-marketing.mjs
//
// SMOKE_WA_STUB_PORT (8790) and SMOKE_WA_APP_SECRET must match the API's WHATSAPP_API_BASE_URL /
// WHATSAPP_APP_SECRET. SMOKE_DATABASE_URL is refused when it is the database backend/.env points at
// (the live preprod DB). SMOKE_BASE_URL overrides the API's address. The admin login defaults to the
// demo admin `npm run migrate` gives a throwaway database (919399385943 / admin456): SMOKE_ADMIN_MOBILE,
// SMOKE_ADMIN_PASSWORD.
//
// It spends 2 admin logins, creates an employee admin and 8 stores of its own (in a city unique to
// the run, so it is re-runnable without a re-seed) and leaves them behind. It makes no public writes.
//
// What it proves:
//   - every /admin/whatsapp endpoint is 401 without a token and 403 for an EMPLOYEE admin;
//   - templates come from config/whatsapp-templates.ts, previews filled;
//   - the store filters run on the server, and "select all" means every store matching them;
//   - opted-out, invalid, other-country and duplicate numbers are left out and counted;
//   - "Send test" reaches the admin's own number from the MARKETING sender;
//   - a batch is sent in the background, ~1 at a time, with the store's own page link + ?src=wa_…,
//     and a re-sent request id makes no second batch;
//   - a send-time refusal and a later webhook "failed" both land on the Failed list, in plain words;
//   - the webhook moves statuses forward only (a forged one is a 401), Interested flags the store,
//     Stop (a Gujarati button) opts it out, and opted-out / invalid stores are never messaged again;
//   - retry sends to the store's NEW WhatsApp number in a new batch; mark-invalid closes failures;
//   - the store card and the history list.
// Customer messages (booking/reminder/review) are proven unchanged by scripts/smoke-whatsapp.mjs,
// against the same API: run it too.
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
// The template to send: SMOKE_WA_TEMPLATE, else the first one configured. The checks below follow
// its own variables and buttons, so they hold whatever config/whatsapp-templates.ts holds.
let TEMPLATE = process.env.SMOKE_WA_TEMPLATE ?? '';
/** The chosen template, as GET /templates describes it. */
let TPL = null;
/** The API's PUBLIC_WEB_URL: store links are built on it. */
const WEB = (process.env.SMOKE_PUBLIC_WEB_URL ?? 'http://localhost:3000').replace(/\/+$/, '');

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
    .trim();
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
const wa = (method, path, opts) => call(method, `/admin/whatsapp${path}`, opts);

// ── Unique per run ────────────────────────────────────────────────────────────────────────────
const run = String(Date.now()).slice(-7);
const CITY = `WA Smoke ${run}`;
/** A +91 5… national number (10 digits) unique to this run. */
const inNational = (n) => `5${String((Number(run) * 10 + n) % 1_000_000_000).padStart(9, '0')}`;
const usNational = () => `555${String(Number(run) % 10_000_000).padStart(7, '0')}`;

// ── The stand-in for Meta's Graph API ────────────────────────────────────────────────────────────
// Records every message; refuses any message to FAIL_TO with Meta's "not on WhatsApp" error.
const sent = [];
let seq = 0;
let FAIL_TO = null;
const stub = createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    if (req.method === 'POST' && /\/messages$/.test(req.url ?? '')) {
      const body = JSON.parse(raw || '{}');
      if (FAIL_TO && body.to === FAIL_TO) {
        sent.push({ id: null, at: Date.now(), url: req.url, body });
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 131026, message: 'Message undeliverable', error_data: { details: 'Recipient is not a valid WhatsApp user' } } }));
        return;
      }
      const id = `wamid.smoke-mkt-${Date.now()}-${++seq}`;
      sent.push({ id, at: Date.now(), url: req.url, body });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ messaging_product: 'whatsapp', contacts: [], messages: [{ id }] }));
      return;
    }
    res.writeHead(404).end();
  });
});

/** POSTs a webhook delivery the way Meta does: signed over the exact bytes. */
async function webhook(value, { secret = APP_SECRET } = {}) {
  const raw = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ id: 'WABA', changes: [{ field: 'messages', value }] }] });
  const res = await fetch(`${BASE}/webhooks/whatsapp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}` },
    body: raw,
  });
  return res.status;
}

const db = new pg.Client({ connectionString: dbUrl });
const bizRow = async (id) =>
  (await db.query('select whatsapp_opted_out, whatsapp_invalid, whatsapp_interested, whatsapp_phone, last_whatsapp_at from business where id = $1', [id])).rows[0];
const msgRows = async (batchId) =>
  (await db.query('select id, business_id, phone, status, wamid, error_code, reply_text, delivered_at, read_at, resolved_at from whatsapp_message where batch_id = $1', [batchId])).rows;

/** Polls a batch until it stops sending. */
async function waitForBatch(token, id, ms = 30_000) {
  const until = Date.now() + ms;
  let b = (await wa('GET', `/batches/${id}`, { token })).json;
  while (b.status === 'sending' && Date.now() < until) {
    await sleep(200);
    b = (await wa('GET', `/batches/${id}`, { token })).json;
  }
  return b;
}

async function main() {
  await new Promise((r) => stub.listen(STUB_PORT, r));
  await db.connect();

  console.log('SETUP');
  const login = await call('POST', '/admin/auth/login', { body: { mobile: ADMIN_MOBILE, password: ADMIN_PASSWORD } });
  ok(login.status === 200 && login.json.token, `the platform owner logs in (${login.status})`);
  const owner = login.json.token;
  const me = await call('GET', '/admin/me', { token: owner });
  ok(me.json.role === 'owner', 'and is the platform owner');

  const configured = (await wa('GET', '/templates', { token: owner })).json.data ?? [];
  TPL = TEMPLATE ? configured.find((t) => t.name === TEMPLATE) : configured[0];
  ok(!!TPL, `a configured template to send: ${TPL ? `${TPL.name} (${TPL.language}, ${TPL.variables.join(', ')})` : `none matches “${TEMPLATE}”`}`);
  if (!TPL) throw new Error('No template to send: check config/whatsapp-templates.ts or SMOKE_WA_TEMPLATE');
  TEMPLATE = TPL.name;
  /** The template carries the store's page link: in its body, or as a dynamic URL button. */
  const usesPageLink =
    TPL.variables.includes('store.pageUrl') || TPL.buttons.some((b) => b.type === 'url' && b.url.endsWith('{{1}}'));

  const empMobile = `9198${run}0`;
  const emp = await call('POST', '/admin/admins', { token: owner, body: { name: `WA Smoke ${run}`, mobile: empMobile, password: 'smoke-pass-1' } });
  ok(emp.status === 201, `an employee admin is created (${emp.status})`);
  const empLogin = await call('POST', '/admin/auth/login', { body: { mobile: empMobile, password: 'smoke-pass-1' } });
  const employee = empLogin.json.token;
  ok(!!employee, 'and logs in');

  /** Creates a store in this run's city; returns { id, phone (digits) }. */
  async function store(key, { cc = '91', national, area, tz = 'Asia/Kolkata', currency = 'INR' }) {
    const r = await call('POST', '/admin/businesses', {
      token: owner,
      body: {
        name: `WA ${key} ${run}`,
        category: 'Salon & Barber',
        area,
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
      },
    });
    if (r.status !== 201) console.log('    store create failed:', r.status, JSON.stringify(r.json));
    return { key, area, id: r.json.id ?? r.json.business?.id, phone: `${cc}${national}`, status: r.status };
  }

  /** What each variable source must be for one of this run's stores; send.* are checked by shape. */
  function expectedValue(source, s) {
    switch (source) {
      case 'store.name':
        return `WA ${s.key} ${run}`;
      case 'store.area':
        return s.area;
      case 'store.city':
        return CITY;
      case 'store.category':
        return 'Salon & Barber';
      case 'store.pageUrl':
        return `${WEB}/${s.phone}?src=wa_${TEMPLATE}`;
      case 'store.phone':
        return s.phone.length === 12 && s.phone.startsWith('91') ? `+91 ${s.phone.slice(2, 7)} ${s.phone.slice(7)}` : `+${s.phone}`;
      case 'send.date':
        return /^[A-Z][a-z]{2} \d{1,2}$/; // "Dec 1"
      case 'send.time':
        return /^\d{1,2}:\d{2} (AM|PM)$/; // "1:15 PM"
      default:
        return null;
    }
  }
  // Compared as text: the components are kept in jsonb, which reorders object keys.
  const bodyTexts = (components) => (components.find((c) => c.type === 'body')?.parameters ?? []).map((p) => p.text);
  /** The body values follow the template's own variable list, for store s. */
  function bodyMatches(components, s) {
    const texts = bodyTexts(components);
    return (
      texts.length === TPL.variables.length &&
      TPL.variables.every((v, i) => {
        const want = expectedValue(v, s);
        return want instanceof RegExp ? want.test(texts[i]) : texts[i] === want;
      })
    );
  }
  // Created in this order on purpose: A is older than E, so A keeps the number they share.
  const A = await store('A', { national: inNational(1), area: 'North' });
  const B = await store('B', { national: inNational(2), area: 'South' });
  const C = await store('C', { national: inNational(3), area: 'South' });
  const D = await store('D', { cc: '1', national: usNational(), area: 'Downtown', tz: 'America/New_York', currency: 'USD' });
  const E = await store('E', { national: inNational(5), area: 'East' });
  const F = await store('F', { national: inNational(6), area: 'East' });
  const G = await store('G', { national: inNational(7), area: 'West' });
  ok([A, B, C, D, E, F, G].every((s) => s.status === 201 && s.id), 'seven stores created in this run’s city');
  const ALL = { A, B, C, D, E, F, G };
  const nameOf = (id) => Object.entries(ALL).find(([, s]) => s.id === id)?.[0] ?? '?';

  console.log('OWNER ONLY');
  ok((await wa('GET', '/templates')).status === 401, 'no token → 401');
  const ROUTES = [
    ['GET', '/templates'],
    ['GET', `/templates/${TEMPLATE}/preview`],
    ['GET', `/stores?city=${encodeURIComponent(CITY)}`],
    ['POST', '/audience', { templateName: TEMPLATE, filters: { city: CITY }, selection: { mode: 'all', excludeIds: [] } }],
    ['POST', '/test', { templateName: TEMPLATE }],
    ['POST', '/batches', { templateName: TEMPLATE, filters: { city: CITY }, selection: { mode: 'all', excludeIds: [] } }],
    ['GET', '/batches'],
    ['GET', '/failed'],
    ['GET', '/failed/count'],
    ['POST', '/failed/retry', { messageIds: [randomUUID()] }],
    ['GET', `/businesses/${A.id}/messages`],
    ['PUT', `/stores/${A.id}/invalid`, { invalid: true }],
    ['PUT', `/stores/${A.id}/whatsapp-phone`, { phone: '919876543210' }],
  ];
  const denied = [];
  for (const [method, path, body] of ROUTES) {
    const r = await wa(method, path, { token: employee, body });
    if (r.status !== 403) denied.push(`${method} ${path} → ${r.status}`);
  }
  ok(denied.length === 0, `an employee admin gets 403 on all ${ROUTES.length} endpoints${denied.length ? ` (${denied.join('; ')})` : ''}`);
  ok(!(await bizRow(A.id)).whatsapp_invalid, 'and changed nothing (store A is not marked invalid)');
  ok(sent.length === 0, 'and sent nothing');

  console.log('TEMPLATES');
  const tpl = await wa('GET', '/templates', { token: owner });
  const intro = tpl.json.data?.find((t) => t.name === TEMPLATE);
  ok(tpl.status === 200 && !!intro, `the template from config/whatsapp-templates.ts is listed (${tpl.status})`);
  ok(intro && !/\{\{\d+\}\}/.test(intro.preview.body), 'its preview is filled (no {{n}} left)');
  ok(tpl.json.settings?.enabled === true && tpl.json.settings?.separateSender === true, 'sending is on, from a separate marketing number');

  console.log('EXCLUSIONS');
  ok((await wa('PUT', `/stores/${E.id}/whatsapp-phone`, { token: owner, body: { phone: `+${A.phone}` } })).status === 200, 'E is given A’s number as its WhatsApp number');
  ok((await wa('PUT', `/stores/${F.id}/invalid`, { token: owner, body: { invalid: true } })).status === 200, 'F’s number is marked invalid');
  ok((await wa('PUT', `/stores/${A.id}/whatsapp-phone`, { token: owner, body: { phone: '12345' } })).status === 400, 'a WhatsApp number that is not a number → 400');
  const gStop = await webhook({ messages: [{ from: G.phone, id: `wamid.in-${run}-g`, timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: 'બંધ કરો' } }] });
  ok(gStop === 200 && (await bizRow(G.id)).whatsapp_opted_out === true, 'G replies “બંધ કરો” → opted out');

  console.log('STORES AND FILTERS');
  const list = await wa('GET', `/stores?city=${encodeURIComponent(CITY)}`, { token: owner });
  ok(list.status === 200 && list.json.total === 7, `the city filter finds this run’s 7 stores (${list.json.total})`);
  const ex = Object.fromEntries((list.json.data ?? []).map((r) => [nameOf(r.id), r.exclusion]));
  ok(
    ex.A === null && ex.B === null && ex.C === null && ex.D === 'other_country' && ex.E === 'duplicate' && ex.F === 'invalid' && ex.G === 'opted_out',
    `each store’s exclusion is right (${JSON.stringify(ex)})`,
  );
  const north = await wa('GET', `/stores?city=${encodeURIComponent(CITY)}&area=North`, { token: owner });
  ok(north.json.total === 1 && north.json.data[0].id === A.id, 'filters combine: city + area → A only');
  const india = await wa('GET', `/stores?city=${encodeURIComponent(CITY)}&country=91`, { token: owner });
  const us = await wa('GET', `/stores?city=${encodeURIComponent(CITY)}&country=%2B1`, { token: owner });
  ok(
    india.json.total === 6 && !india.json.data.some((r) => r.id === D.id) && us.json.total === 1 && us.json.data[0].id === D.id,
    `the country filter: India → the 6 Indian stores, +1 → the US store (${india.json.total} / ${us.json.total})`,
  );
  ok(list.json.options?.countries?.includes('91') && list.json.options?.countries?.includes('1'), 'both countries appear in the filter options');
  const never = await wa('GET', `/stores?city=${encodeURIComponent(CITY)}&messaged=never`, { token: owner });
  ok(never.json.total === 7, 'nobody in the run has been messaged yet');
  ok(list.json.options?.cities?.includes(CITY), 'the city appears in the filter options');

  const all = await wa('POST', '/audience', {
    token: owner,
    body: { templateName: TEMPLATE, filters: { city: CITY }, selection: { mode: 'all', excludeIds: [] } },
  });
  ok(
    all.status === 200 && all.json.selected === 7 && all.json.recipients === 3,
    `select all matching: 7 selected, 3 recipients (${all.json.selected}/${all.json.recipients})`,
  );
  ok(
    JSON.stringify(all.json.excluded) === JSON.stringify({ opted_out: 1, invalid: 1, other_country: 1, duplicate: 1, demo: 0 }),
    `“4 excluded (1 opted out, 1 invalid, 1 other country, 1 duplicate)” (${JSON.stringify(all.json.excluded)})`,
  );
  ok(
    [A.id, B.id, C.id].includes(all.json.firstStore?.id) &&
      !/\{\{\d+\}\}/.test(all.json.preview?.body ?? '{{1}}') &&
      (!usesPageLink || JSON.stringify(all.json.preview).includes(`?src=wa_${TEMPLATE}`)),
    usesPageLink
      ? 'the preview is the first selected store’s, with its own page link + ?src=wa_…'
      : 'the preview is filled with the first selected store’s details',
  );
  ok(all.json.cost?.recipients === 3 && all.json.cost?.gstPercent === 18, `the cost estimate covers 3 recipients + 18% GST (₹${all.json.cost?.totalInr})`);
  const ids = await wa('POST', '/audience', { token: owner, body: { templateName: TEMPLATE, selection: { mode: 'ids', ids: [A.id, D.id] } } });
  ok(ids.json.recipients === 1 && ids.json.excluded.other_country === 1, 'ticked stores only: A + the US store → 1 recipient');

  console.log('SEND TEST');
  const before = sent.length;
  const test = await wa('POST', '/test', { token: owner, body: { templateName: TEMPLATE, businessId: A.id } });
  const testMsg = sent[before];
  ok(test.status === 200 && test.json.wamid, `“Send test to my number” → 200 (${test.status} ${test.json.error?.message ?? ''})`);
  ok(testMsg?.body.to === ADMIN_MOBILE, `it went to the admin’s own number (${testMsg?.body.to})`);
  ok(/\/smoke-marketing\/messages$/.test(testMsg?.url ?? ''), 'from the marketing sender number');
  ok(
    testMsg?.body.template?.name === TEMPLATE && bodyMatches(testMsg.body.template.components ?? [], A),
    `filled with store A’s details (${JSON.stringify(bodyTexts(testMsg?.body.template?.components ?? []))})`,
  );

  console.log('BATCH');
  FAIL_TO = C.phone; // Meta will refuse C: "not on WhatsApp"
  const requestId = randomUUID();
  const batchBody = { templateName: TEMPLATE, filters: { city: CITY }, selection: { mode: 'all', excludeIds: [] }, requestId };
  const created = await wa('POST', '/batches', { token: owner, body: batchBody });
  ok(created.status === 201 && created.json.total === 3, `the batch is queued for 3 stores (${created.status} ${created.json.total})`);
  const batchId = created.json.id;
  const again = await wa('POST', '/batches', { token: owner, body: batchBody });
  ok(again.json.id === batchId, 'the same request id again returns the same batch');
  ok((await msgRows(batchId)).length === 3, 'and queued no second set of messages');

  const done = await waitForBatch(owner, batchId);
  ok(done.status === 'completed', `it is sent in the background and completes (${done.status})`);
  ok(done.counts?.sent === 2 && done.counts?.failed === 1, `2 sent, 1 failed (${JSON.stringify(done.counts)})`);
  const batchSends = sent.slice(before + 1);
  ok(batchSends.length === 3 && batchSends.every((m) => /\/smoke-marketing\/messages$/.test(m.url)), 'exactly 3 sends reached Meta, from the marketing number');
  ok(
    new Set(batchSends.map((m) => m.body.to)).size === 3 &&
      batchSends.every((m) => [A.phone, B.phone, C.phone].includes(m.body.to)),
    'one each to A, B and C — never to E (A’s duplicate), F (invalid), G (opted out) or the US store',
  );
  const gaps = batchSends.slice(1).map((m, i) => m.at - batchSends[i].at);
  ok(gaps.every((g) => g >= 40), `one at a time, throttled (gaps ${gaps.join(', ')} ms ≥ the 50 ms interval)`);
  const toA = batchSends.find((m) => m.body.to === A.phone)?.body;
  const comps = toA?.template?.components ?? [];
  ok(
    toA?.template?.name === TEMPLATE && toA?.template?.language?.code === TPL.language,
    `the template’s own name and language (${toA?.template?.name} / ${toA?.template?.language?.code})`,
  );
  ok(
    bodyMatches(comps, A),
    `body values follow the template’s variables [${TPL.variables.join(', ')}]: ${JSON.stringify(bodyTexts(comps))}`,
  );
  const urlButton = TPL.buttons.find((b) => b.type === 'url' && b.url.endsWith('{{1}}'));
  const replies = TPL.buttons.filter((b) => b.type === 'quick_reply');
  if (urlButton || replies.length > 0) {
    ok(
      (!urlButton || comps.some((c) => c.sub_type === 'url' && c.parameters?.[0]?.text === `${A.phone}?src=wa_${TEMPLATE}`)) &&
        replies.every((b) => comps.some((c) => c.sub_type === 'quick_reply' && c.parameters?.[0]?.payload === b.payload)),
      'buttons: the URL button carries the page path, each quick reply its payload',
    );
  } else {
    ok(!comps.some((c) => c.type === 'button'), 'a template with no buttons is sent no button components');
  }
  ok((await bizRow(A.id)).last_whatsapp_at !== null, 'A’s last WhatsApp date is set');

  const perStore = await wa('GET', `/batches/${batchId}/messages`, { token: owner });
  const rowC = perStore.json.data?.find((m) => m.businessId === C.id);
  ok(rowC?.status === 'failed' && rowC?.errorCode === '131026' && /Not on WhatsApp/.test(rowC?.errorReason ?? ''), `C failed at send time: 131026, “${rowC?.errorReason}”`);
  const failed1 = await wa('GET', '/failed', { token: owner });
  ok(failed1.json.data?.some((m) => m.id === rowC?.id), 'and is on the Failed list');
  const count1 = (await wa('GET', '/failed/count', { token: owner })).json.count;
  ok(count1 >= 1, `the sidebar count says ${count1}`);

  console.log('WEBHOOK');
  const rows = await msgRows(batchId);
  const wamidA = rows.find((r) => r.business_id === A.id)?.wamid;
  const wamidB = rows.find((r) => r.business_id === B.id)?.wamid;
  const ts = () => String(Math.floor(Date.now() / 1000));
  ok((await webhook({ statuses: [{ id: wamidA, status: 'delivered', timestamp: ts() }] }, { secret: 'forged' })) === 401, 'a forged status → 401');
  ok((await bizRow(A.id)) && (await msgRows(batchId)).find((r) => r.wamid === wamidA)?.status === 'sent', 'and changed nothing');
  await webhook({ statuses: [{ id: wamidA, status: 'read', timestamp: ts() }, { id: wamidA, status: 'delivered', timestamp: ts() }] });
  const a1 = (await msgRows(batchId)).find((r) => r.wamid === wamidA);
  ok(a1?.status === 'read' && a1.delivered_at && a1.read_at, `read then a late “delivered”: stays read, both times set (${a1?.status})`);
  await webhook({ statuses: [{ id: wamidB, status: 'failed', timestamp: ts(), errors: [{ code: 131049, title: 'Message failed to send because more than 1 marketing message…' }] }] });
  await webhook({ statuses: [{ id: wamidB, status: 'delivered', timestamp: ts() }] });
  const b1 = (await msgRows(batchId)).find((r) => r.wamid === wamidB);
  ok(b1?.status === 'failed' && b1.error_code === '131049', `B failed later on the webhook (131049) and a late “delivered” doesn’t hide it (${b1?.status})`);
  const failed2 = await wa('GET', '/failed', { token: owner });
  ok(
    failed2.json.data?.some((m) => m.businessId === B.id && /held this marketing message back/.test(m.errorReason)),
    'B is on the Failed list in plain words',
  );
  await webhook({
    messages: [{ from: A.phone, id: `wamid.in-${run}-a1`, timestamp: ts(), type: 'button', context: { id: wamidA }, button: { text: 'Interested', payload: 'WA_INTERESTED' } }],
  });
  const a2 = (await msgRows(batchId)).find((r) => r.wamid === wamidA);
  ok(a2?.status === 'replied' && a2.reply_text === 'Interested', 'A taps “Interested” → replied, with the reply text');
  ok((await bizRow(A.id)).whatsapp_interested === true, 'and A is flagged interested');
  const after = (await wa('GET', `/batches/${batchId}`, { token: owner })).json.counts;
  ok(
    after.sent === 1 && after.delivered === 1 && after.read === 1 && after.replied === 1 && after.failed === 2,
    `history counts: 1 sent · 1 delivered · 1 read · 1 replied · 2 failed (${JSON.stringify(after)})`,
  );
  const recent = await wa('POST', '/audience', { token: owner, body: { templateName: TEMPLATE, selection: { mode: 'ids', ids: [A.id, B.id] } } });
  ok(
    recent.json.recentSameTemplate?.length === 1 && recent.json.recentSameTemplate[0].businessId === A.id,
    'the 7-day warning names A (got it), not B (its message failed)',
  );

  console.log('RETRY, EDIT NUMBER, MARK INVALID');
  const newC = `91${inNational(8)}`;
  ok((await wa('PUT', `/stores/${C.id}/whatsapp-phone`, { token: owner, body: { phone: newC } })).status === 200, 'C gets a new WhatsApp number');
  const retry = await wa('POST', '/failed/retry', { token: owner, body: { messageIds: [rowC.id] } });
  const retryBatch = retry.json.batches?.[0];
  ok(retry.status === 201 && retryBatch?.total === 1 && retryBatch?.retryOf === batchId, `retry → a new batch of 1, marked as a retry (${retry.status})`);
  const retryDone = await waitForBatch(owner, retryBatch.id);
  ok(retryDone.counts?.sent === 1, 'it is sent');
  ok(sent.at(-1)?.body.to === newC, `to C’s NEW number (${sent.at(-1)?.body.to})`);
  const failed3 = await wa('GET', '/failed', { token: owner });
  ok(!failed3.json.data?.some((m) => m.id === rowC.id), 'C’s old failure leaves the list');
  ok((await wa('PUT', `/stores/${B.id}/invalid`, { token: owner, body: { invalid: true } })).status === 200, 'B is marked invalid');
  const failed4 = await wa('GET', '/failed', { token: owner });
  ok(!failed4.json.data?.some((m) => m.businessId === B.id), 'and its failure leaves the list');

  console.log('STOP');
  const stopAt = sent.length;
  await webhook({
    messages: [{ from: A.phone, id: `wamid.in-${run}-a2`, timestamp: ts(), type: 'button', context: { id: wamidA }, button: { text: 'બંધ કરો', payload: 'WA_STOP' } }],
  });
  ok((await bizRow(A.id)).whatsapp_opted_out === true, 'A taps Stop (a Gujarati button) → opted out');
  // The opt-out goes by NUMBER: E's WhatsApp number is A's, so the person who said Stop is not
  // messaged through E either.
  ok((await bizRow(E.id)).whatsapp_opted_out === true, 'and so is E, which shares A’s number');
  const last = await wa('POST', '/audience', {
    token: owner,
    body: { templateName: TEMPLATE, filters: { city: CITY }, selection: { mode: 'all', excludeIds: [] } },
  });
  ok(
    last.json.recipients === 1 && last.json.excluded.opted_out === 3 && last.json.excluded.invalid === 2,
    `now 1 recipient (C); A, E and G opted out, B and F invalid (${last.json.recipients}, ${JSON.stringify(last.json.excluded)})`,
  );
  const second = await wa('POST', '/batches', {
    token: owner,
    body: { templateName: TEMPLATE, filters: { city: CITY }, selection: { mode: 'all', excludeIds: [] }, requestId: randomUUID() },
  });
  await waitForBatch(owner, second.json.id);
  const tos = sent.slice(stopAt).map((m) => m.body.to);
  ok(
    tos.length === 1 && tos[0] === newC,
    `a second send reaches only C — never the opted-out or invalid stores (${tos.join(', ')})`,
  );
  const onlyUs = await wa('POST', '/batches', { token: owner, body: { templateName: TEMPLATE, selection: { mode: 'ids', ids: [D.id] } } });
  ok(onlyUs.status === 409 && onlyUs.json.error?.code === 'EMPTY_AUDIENCE', 'a batch nobody can receive → 409 EMPTY_AUDIENCE');

  console.log('STORE CARD AND HISTORY');
  const card = await wa('GET', `/businesses/${A.id}/messages`, { token: owner });
  ok(
    card.status === 200 && card.json.store.optedOut && card.json.store.interested && card.json.data?.[0]?.status === 'replied',
    'A’s card: opted out, interested, last message replied',
  );
  const hist = await wa('GET', `/batches?template=${TEMPLATE}`, { token: owner });
  ok([batchId, retryBatch.id, second.json.id].every((id) => hist.json.data?.some((b) => b.id === id)), 'History lists all three batches');
  const withFailures = await wa('GET', '/batches?status=with_failures', { token: owner });
  ok(withFailures.json.data?.some((b) => b.id === batchId) && !withFailures.json.data?.some((b) => b.id === retryBatch.id), 'the “with failures” filter');
  ok(hist.json.data?.find((b) => b.id === batchId)?.createdBy, 'each batch names who sent it');
}

main()
  .catch((e) => {
    fail++;
    console.error(e);
  })
  .finally(async () => {
    stub.close();
    await db.end().catch(() => undefined);
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
  });
