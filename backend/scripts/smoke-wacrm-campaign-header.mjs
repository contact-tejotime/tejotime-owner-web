// End-to-end smoke test for a WACRM campaign's header file (docs/wacrm.md "Campaigns", "The header
// file"), over real HTTP against a running API and a migrated throwaway database it also reads and
// writes.
//
// Why it exists: on 2026-12-14 Meta answered every media upload from our number with HTTP 500
// #131000 "Something went wrong", even for a 1×1 picture. Each Send now uploaded the campaign's header
// image again, so every batch failed with "WhatsApp refused the header file: Something went wrong",
// while the file Batch 1 had uploaded on 12-11 was still on Meta for weeks. A campaign now re-uses its
// last upload (under 25 days old, the same file, still on Meta), and an upload Meta refuses says whose
// side it is on.
//
// Nothing leaves the machine. The script runs two stand-ins, and the API under test is pointed at
// them:
//   - Meta's Graph API (WHATSAPP_API_BASE_URL): its media upload can be told to fail as Meta did;
//   - the bucket (S3_ENDPOINT, path style): it serves the header pictures, so the real upload path
//     runs. Every other smoke script points S3 nowhere.
//
// RUNNING IT (spends 9 of the admin's 30 batch sends an hour: run it on a fresh API, or before
// smoke-wacrm-campaigns.mjs, which needs all 30)
//   cd backend
//   DATABASE_URL=<throwaway> npm run migrate          (no seed; the demo admin comes from migrate)
//   DATABASE_URL=<throwaway> PORT=8081 SMS_ENABLED=false WHATSAPP_ENABLED=false \
//     WHATSAPP_API_BASE_URL=http://localhost:8791 WHATSAPP_ACCESS_TOKEN=smoke \
//     WHATSAPP_PHONE_NUMBER_ID=smoke WHATSAPP_MARKETING_PHONE_NUMBER_ID=smoke-marketing \
//     WHATSAPP_APP_SECRET=smoke-app-secret WHATSAPP_WEBHOOK_VERIFY_TOKEN=smoke-verify \
//     WHATSAPP_TEST_TO= WHATSAPP_MARKETING_SEND_INTERVAL_MS=50 WHATSAPP_DAILY_CAP=250 \
//     S3_ENDPOINT=http://127.0.0.1:8792 S3_FORCE_PATH_STYLE=true S3_BUCKET=smoke \
//     S3_ACCESS_KEY_ID=smoke S3_SECRET_ACCESS_KEY=smoke \
//     MAILCRM_MAILBOXES= MAILCRM_TEST_TO=nobody@example.invalid \
//     npm run dev
//   SMOKE_BASE_URL=http://localhost:8081/api/v1 SMOKE_DATABASE_URL=<the same throwaway> \
//     node scripts/smoke-wacrm-campaign-header.mjs
//
// The stand-ins' ports (SMOKE_WA_STUB_PORT 8791, SMOKE_S3_STUB_PORT 8792) and bucket (SMOKE_S3_BUCKET)
// must match the API's. The API's S3 settings are the same as smoke-wacrm-campaigns.mjs's apart from
// these, so that script runs on this API too (it never reads the bucket). SMOKE_DATABASE_URL is
// refused when it is the database backend/.env points at. Re-runnable: each run makes its own stores,
// template and pictures' keys, and pushes earlier runs' sends out of the daily cap.
//
// What it proves:
//   - the first send of a campaign uploads its picture: the bytes reach Meta's media endpoint and the
//     media id it answers is in the header of the message to the store;
//   - with Meta refusing every upload (500 #131000), Send now on the next batch still works: no upload
//     is tried, the message carries Batch 1's media id, and that id was checked with Meta first;
//   - once the last upload is 25 days old, the picture is uploaded again; Meta refusing it is a 502
//     META_REFUSED that says it is on WhatsApp's side and nothing was sent, with Meta's trace id, and
//     the store stays waiting with no try used;
//   - when Meta no longer has the file, the picture is uploaded again and the new id is sent;
//   - a campaign sending its template's own picture uploads again once the template's picture is
//     replaced, and records the new file.
import { createHmac, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const BASE = process.env.SMOKE_BASE_URL ?? 'http://localhost:8081/api/v1';
const STUB_PORT = Number(process.env.SMOKE_WA_STUB_PORT ?? 8791);
const S3_PORT = Number(process.env.SMOKE_S3_STUB_PORT ?? 8792);
const S3_BUCKET = process.env.SMOKE_S3_BUCKET ?? 'smoke';
const ADMIN_MOBILE = process.env.SMOKE_ADMIN_MOBILE ?? '919399385943';
const ADMIN_PASSWORD = process.env.SMOKE_ADMIN_PASSWORD ?? 'admin456';

const here = dirname(fileURLToPath(import.meta.url));
const dbUrl = process.env.SMOKE_DATABASE_URL;
if (!dbUrl) {
  console.error('SMOKE_DATABASE_URL is required: the throwaway database the API under test is using.');
  process.exit(1);
}
try {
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
const RUN5 = String(Number(run) % 100_000).padStart(5, '0');
// +91 5… (no Indian mobile starts with 5), in a block of its own: smoke-wacrm-campaigns.mjs uses 0000–2999.
const num = (i) => `915${RUN5}${String(7000 + i)}`;
const PICTURE = readFileSync(join(here, 'assets', 'tejotime-intro-header.jpg'));
const CAMPAIGN_FILE = `wacrm/outbound/2026/12/smoke-header-${run}.jpg`;
const TEMPLATE_FILE = `wacrm/template/2026/12/smoke-sample-${run}.jpg`;
const TEMPLATE_FILE_2 = `wacrm/template/2026/12/smoke-sample-${run}-v2.jpg`;

// ── The stand-in for the bucket: GetObject on our own pictures, path style ───────────────────────
const objects = new Map([CAMPAIGN_FILE, TEMPLATE_FILE, TEMPLATE_FILE_2].map((k) => [`/${S3_BUCKET}/${k}`, PICTURE]));
const bucket = createServer((req, res) => {
  const path = decodeURIComponent((req.url ?? '').split('?')[0]);
  const bytes = req.method === 'GET' ? objects.get(path) : undefined;
  if (bytes) {
    res.writeHead(200, { 'content-type': 'image/jpeg', 'content-length': String(bytes.length) });
    return res.end(bytes);
  }
  res.writeHead(404, { 'content-type': 'application/xml' });
  res.end('<?xml version="1.0" encoding="UTF-8"?><Error><Code>NoSuchKey</Code><Message>The specified key does not exist.</Message></Error>');
});

// ── The stand-in for Meta's Graph API ────────────────────────────────────────────────────────────
const sent = []; // every POST …/messages: { to, body }
const uploads = []; // every POST …/media: { ok, bytes }
const checks = []; // every GET …/<media id>
const onMeta = new Set(); // media ids Meta still has
let uploadsFail = false;
let seq = 0;
const TRACE = `smoke-trace-${run}`;
const meta = createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const url = (req.url ?? '').split('?')[0];
    const raw = Buffer.concat(chunks);
    const json = (s, b) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(b)); };
    if (req.method === 'POST' && /\/messages$/.test(url)) {
      const body = JSON.parse(raw.toString('utf8') || '{}');
      const id = `wamid.smoke-header-${run}-${++seq}`;
      sent.push({ to: body.to, body });
      return json(200, { messaging_product: 'whatsapp', contacts: [], messages: [{ id }] });
    }
    if (req.method === 'POST' && /\/media$/.test(url)) {
      if (uploadsFail) {
        uploads.push({ ok: false, bytes: raw.length });
        // Word for word what Meta answered on 2026-12-14, bar the trace id.
        return json(500, {
          error: {
            message: '(#131000) Something went wrong',
            code: 131000,
            type: 'OAuthException',
            error_data: { messaging_product: 'whatsapp', details: 'Something went wrong' },
            fbtrace_id: TRACE,
          },
        });
      }
      const id = `media-${run}-${++seq}`;
      onMeta.add(id);
      uploads.push({ ok: true, bytes: raw.length, id });
      return json(200, { id });
    }
    const get = req.method === 'GET' && /^\/v[\d.]+\/([^/]+)$/.exec(url);
    if (get) {
      const id = decodeURIComponent(get[1]);
      checks.push(id);
      if (onMeta.has(id)) return json(200, { id, url: `http://127.0.0.1:${STUB_PORT}/file/${id}`, mime_type: 'image/jpeg', file_size: PICTURE.length, messaging_product: 'whatsapp' });
      return json(400, { error: { code: 100, message: `Unsupported get request. Object with ID '${id}' does not exist`, type: 'GraphMethodException' } });
    }
    res.writeHead(404).end();
  });
});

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

/** Stores by SQL, in order: [{ id, phone }]. */
async function makeStores(prefix, phones) {
  return q(
    `insert into business (slug, name, city, country_code, phone_number, timezone, created_at)
     select $1 || '-' || p.n, $2 || ' ' || p.n, 'Header Smoke', '91', substr(p.phone, 3), 'Asia/Kolkata', now() + make_interval(secs => p.n / 1000.0)
       from unnest($3::text[]) with ordinality as p(phone, n)
     returning id, phone_full as phone`,
    [`hdr-${prefix}-${run}`, `Header ${prefix} ${run}`, phones],
  );
}

/** The header's media id in what reached Meta for one store's number. */
const headerIdTo = (phone) => {
  const m = [...sent].reverse().find((x) => x.to === phone);
  const header = m?.body?.template?.components?.find((c) => c.type === 'header');
  return header?.parameters?.[0]?.image?.id ?? null;
};
const messageTo = (phone) => waitFor(() => headerIdTo(phone), 20_000);

async function recipientOf(campaignId, businessId) {
  const [r] = await q(`select state, attempts, message_id from wacrm_campaign_recipient where campaign_id = $1 and business_id = $2`, [campaignId, businessId]);
  return r;
}
const send = (campaignId, batchId, token) => cr('POST', `/campaigns/${campaignId}/batches/${batchId}/send`, { token, body: {} });

async function main() {
  await new Promise((r) => meta.listen(STUB_PORT, r));
  await new Promise((r) => bucket.listen(S3_PORT, '127.0.0.1', r));
  await db.connect();

  console.log('SETUP');
  // Earlier runs' sends must not use up this run's daily cap (the database is a throwaway).
  await q(`update whatsapp_message set sent_at = sent_at - interval '2 days' where sent_at > now() - interval '24 hours'`);
  await q(`update whatsapp_message set status = 'cancelled' where status in ('queued', 'sending')`);
  await q(`update wacrm_message set created_at = created_at - interval '2 days' where created_at > now() - interval '24 hours'`);
  const login = await call('POST', '/admin/auth/login', { body: { mobile: ADMIN_MOBILE, password: ADMIN_PASSWORD } });
  ok(login.status === 200 && login.json.token, `the platform owner logs in (${login.status})`);
  const owner = login.json.token;
  const [tpl] = await q(
    `insert into wacrm_template (name, language, category, header_type, header_media_key, body_text, status, sample_values)
     values ($1, 'en', 'Marketing', 'image', $2, 'Hello {{1}}, a new look for your store', 'APPROVED', '{}'::jsonb) returning id`,
    [`header_smoke_${run}`, TEMPLATE_FILE],
  );
  const variables = { 1: { type: 'field', value: 'company' } };

  // ── Campaign A: its own picture ────────────────────────────────────────────────────────────────
  console.log('THE FIRST SEND UPLOADS THE PICTURE');
  const storesA = await makeStores('a', [0, 1, 2, 3].map(num));
  const createA = await cr('POST', '/campaigns', {
    token: owner,
    body: {
      name: `Header A ${run}`,
      template_id: tpl.id,
      contactIds: storesA.map((s) => s.id),
      variables,
      headerMediaUrl: `/api/wacrm/media/${CAMPAIGN_FILE}`,
      batchSize: 1,
      requestId: randomUUID(),
    },
  });
  const A = createA.json.campaign;
  const batchesA = createA.json.batches ?? [];
  ok(createA.status === 201 && batchesA.length === 4, `created: 4 batches of 1, all by hand (${createA.status}, ${batchesA.length})`);

  const a1 = await send(A.id, batchesA[0].id, owner);
  ok(a1.status === 200 && a1.json.result?.sent === 1, `Batch 1 sent (${a1.status} ${a1.json.error?.message ?? ''})`);
  const firstId = await messageTo(storesA[0].phone);
  ok(uploads.length === 1 && uploads[0].ok && uploads[0].bytes > PICTURE.length, `the picture was uploaded once, the whole file in the form (${uploads.length}, ${uploads[0]?.bytes} bytes)`);
  ok(!!firstId && firstId === uploads[0]?.id, `the message's header carries the id Meta gave (${firstId})`);
  const [wb1] = await q(`select header_media_key from whatsapp_batch where campaign_id = $1 order by created_at desc limit 1`, [A.id]);
  ok(wb1?.header_media_key === CAMPAIGN_FILE, `the send records the campaign's file (${wb1?.header_media_key})`);

  console.log('META REFUSES EVERY UPLOAD (2026-12-14): SEND NOW STILL WORKS');
  uploadsFail = true;
  const checksBefore = checks.length;
  const a2 = await send(A.id, batchesA[1].id, owner);
  ok(a2.status === 200 && a2.json.result?.sent === 1, `Batch 2 sent (${a2.status} ${a2.json.error?.message ?? ''})`);
  const secondId = await messageTo(storesA[1].phone);
  ok(uploads.length === 1, `no upload was tried (${uploads.length} in all)`);
  ok(secondId === firstId, `the message carries Batch 1's media id (${secondId})`);
  ok(checks.slice(checksBefore).includes(firstId), 'that id was checked with Meta first');

  console.log('25 DAYS ON, THE PICTURE GOES AGAIN: META REFUSING IT IS A CLEAR 502');
  await q(`update whatsapp_batch set created_at = created_at - interval '25 days' where campaign_id = $1`, [A.id]);
  const a3 = await send(A.id, batchesA[2].id, owner);
  ok(uploads.length === 2 && !uploads[1].ok, `an upload was tried (${uploads.length} in all)`);
  ok(a3.status === 502 && a3.json.error?.code === 'META_REFUSED', `502 META_REFUSED (${a3.status}, ${a3.json.error?.code})`);
  ok(
    a3.json.error?.message ===
      "WhatsApp could not take the header file just now (Meta error 131000: Something went wrong). The problem is on WhatsApp's side and nothing was sent. Try again later.",
    `in words that say whose side it is on (${a3.json.error?.message})`,
  );
  ok(a3.json.error?.details?.some((d) => d.field === 'fbtrace_id' && d.rule === TRACE), "with Meta's trace id, for its support");
  const r3 = await recipientOf(A.id, storesA[2].id);
  ok(r3?.state === 'pending' && r3?.attempts === 0 && !r3?.message_id, `the store still waits, no try used (${r3?.state}, ${r3?.attempts})`);
  ok(!sent.some((x) => x.to === storesA[2].phone), 'and nothing went to it');

  console.log('META NO LONGER HAS THE FILE: UPLOADED AGAIN');
  await q(`update whatsapp_batch set created_at = created_at + interval '25 days' where campaign_id = $1`, [A.id]);
  onMeta.delete(firstId);
  uploadsFail = false;
  const a3b = await send(A.id, batchesA[2].id, owner);
  ok(a3b.status === 200 && a3b.json.result?.sent === 1, `Batch 3 sent (${a3b.status} ${a3b.json.error?.message ?? ''})`);
  const thirdId = await messageTo(storesA[2].phone);
  ok(uploads.length === 3 && uploads[2].ok, `uploaded again (${uploads.length} in all)`);
  ok(!!thirdId && thirdId !== firstId && thirdId === uploads[2]?.id, `with the new id (${thirdId})`);

  console.log("META REFUSING AGAIN: THE NEW UPLOAD IS RE-USED");
  uploadsFail = true;
  const a4 = await send(A.id, batchesA[3].id, owner);
  ok(a4.status === 200 && a4.json.result?.sent === 1 && uploads.length === 3, `Batch 4 sent with no upload (${a4.status}, ${uploads.length})`);
  const fourthId = await messageTo(storesA[3].phone);
  ok(!!thirdId && fourthId === thirdId, `carrying the newest id (${fourthId})`);

  // ── Campaign B: the template's own picture, replaced between batches ───────────────────────────
  console.log("THE TEMPLATE'S PICTURE IS REPLACED: UPLOADED AGAIN");
  uploadsFail = false;
  const storesB = await makeStores('b', [10, 11].map(num));
  const createB = await cr('POST', '/campaigns', {
    token: owner,
    body: { name: `Header B ${run}`, template_id: tpl.id, contactIds: storesB.map((s) => s.id), variables, batchSize: 1, requestId: randomUUID() },
  });
  const B = createB.json.campaign;
  const batchesB = createB.json.batches ?? [];
  ok(createB.status === 201 && B?.header_media_url === null, `created with no file of its own: it sends the template's (${createB.status})`);
  const b1 = await send(B.id, batchesB[0].id, owner);
  const bFirst = await messageTo(storesB[0].phone);
  ok(b1.status === 200 && uploads.length === 4 && !!bFirst && bFirst === uploads[3]?.id, `Batch 1 uploads the template's picture (${b1.status}, ${uploads.length})`);
  await q(`update wacrm_template set header_media_key = $2 where id = $1`, [tpl.id, TEMPLATE_FILE_2]);
  const b2 = await send(B.id, batchesB[1].id, owner);
  const bSecond = await messageTo(storesB[1].phone);
  ok(b2.status === 200 && uploads.length === 5, `Batch 2 uploads the new picture (${b2.status}, ${uploads.length})`);
  ok(!!bSecond && bSecond !== bFirst && bSecond === uploads[4]?.id, `and sends its id (${bSecond})`);
  const [wbB] = await q(`select header_media_key from whatsapp_batch where campaign_id = $1 order by created_at desc limit 1`, [B.id]);
  ok(wbB?.header_media_key === TEMPLATE_FILE_2, `the send records the new file (${wbB?.header_media_key})`);
}

main()
  .catch((err) => {
    fail++;
    console.error('  ✗ FAIL: threw', err);
  })
  .finally(async () => {
    meta.close();
    bucket.close();
    await db.end().catch(() => undefined);
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
  });
