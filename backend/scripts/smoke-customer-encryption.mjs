// End-to-end smoke test for encrypted customer names and phones (docs/customer-data-encryption.md).
// Real HTTP against a running API + a seeded throwaway database, which this script also reads and
// writes: whether something is encrypted can only be seen in the database.
//
// What it proves:
//  - everything that saves a customer (check in, booking, repeating booking, walk-in, the owner's own
//    booking, add customer) leaves neither the name nor the number readable ANYWHERE in the database;
//  - the owner still reads and searches real names, and a customer still finds themselves by number;
//  - one number is one customer, also against a row saved before encryption;
//  - a scrambled value typed in as a name is never decrypted;
//  - the platform admin's API has neither names nor numbers;
//  - db/encrypt-customers.ts converts every row there and back with the screens none the wiser, refuses
//    a wrong key, and leaves a duplicate customer alone.
//
// RUNNING IT
//   cd backend
//   export ENCRYPTION_DATA_KEY=$(node -p "require('crypto').randomBytes(32).toString('base64')")
//   DATABASE_URL=<throwaway> npm run migrate && DATABASE_URL=<throwaway> npm run seed
//   DATABASE_URL=<throwaway> SMS_ENABLED=false WHATSAPP_ENABLED=false npm run dev
//   SMOKE_DATABASE_URL=<the same throwaway> node scripts/smoke-customer-encryption.mjs
//
// The API and this script need the same ENCRYPTION_DATA_KEY. SMOKE_DATABASE_URL is refused when it is the
// database backend/.env points at — that is the live preprod DB.
//
// It spends 9 public writes (publicWrite allows 20/hour: run it against a freshly started API), one
// owner login and one admin login (SMOKE_ADMIN_MOBILE / SMOKE_ADMIN_PASSWORD, defaulting to migrate's
// demo admin). Re-runnable: its names and numbers are new each run, and it leaves the database
// decrypted. SMOKE_BASE_URL points the run at a non-default port.
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const BASE = process.env.SMOKE_BASE_URL ?? 'http://localhost:8080/api/v1';
const SLUG = 'sharp-cuts';
const backend = join(dirname(fileURLToPath(import.meta.url)), '..');

const dbUrl = process.env.SMOKE_DATABASE_URL;
const key = process.env.ENCRYPTION_DATA_KEY;
if (!dbUrl || !key) {
  console.error("SMOKE_DATABASE_URL (the API's throwaway database) and ENCRYPTION_DATA_KEY (the API's own) are required.");
  process.exit(1);
}
try {
  const dotenvUrl = readFileSync(join(backend, '.env'), 'utf8')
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

/** Every response the run saw that shows scrambled text. Nothing may, bar the one test that types it. */
const scrambled = [];

async function call(method, path, { token, body, mayShowSealed } = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (text.includes('enc1:') && !mayShowSealed) scrambled.push(`${method} ${path}`);
  let json = {};
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return { status: res.status, json, text };
}

const db = new pg.Client({ connectionString: dbUrl });
const q = async (sql, params) => (await db.query(sql, params)).rows;

// Unique per run. Letters only in the names, so a search for one can't also match a number.
const stamp = String(Date.now()).slice(-7);
const word = [...stamp].map((d) => 'abcdefghij'[d]).join('');
const person = (first, n) => ({ name: `${first} ${word}`, phone: `+9153${stamp}${n}` }); // never an Indian mobile
const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

const COLUMNS = [
  ['customer', 'name'], ['customer', 'phone'],
  ['appointment', 'customer_name'], ['appointment', 'customer_phone'],
  ['queue_entry', 'customer_name'], ['queue_entry', 'customer_phone'],
  ['appointment_series', 'customer_name'], ['appointment_series', 'customer_phone'],
  ['notification', 'body'], ['notification', 'to_address'],
];

/** How many values of a column are plain / encrypted. */
async function tally(sealed) {
  let n = 0;
  for (const [table, column] of COLUMNS) {
    const [row] = await q(
      `select count(*)::int as n from ${table} where ${column} <> '' and (left(${column}, 5) = 'enc1:') = $1`, [sealed]);
    n += row.n;
  }
  return n;
}

/** The tables in the whole database that contain `text`, in any column at all. */
async function tablesWith(text) {
  const tables = await q(`select table_name from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE'`);
  const found = [];
  for (const { table_name: t } of tables) {
    const [{ n }] = await q(`select count(*)::int as n from "${t}" x where position($1 in x::text) > 0`, [text]);
    if (n) found.push(t);
  }
  return found;
}

function encryptScript(args, withKey = key) {
  const r = spawnSync(process.execPath, ['--import', 'tsx', 'db/encrypt-customers.ts', ...args], {
    cwd: backend, encoding: 'utf8', env: { ...process.env, DATABASE_URL: dbUrl, ENCRYPTION_DATA_KEY: withKey },
  });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

async function main() {
  await db.connect();
  const login = await call('POST', '/auth/login', { body: { phone: '919399385943', password: 'password123' } });
  ok(login.status === 200, 'owner login');
  const token = login.json.accessToken;
  const [store] = await q('select id from business where slug = $1', [SLUG]);
  const site = await call('GET', `/public/businesses/${SLUG}`);
  const haircut = site.json.services.find((s) => s.name === 'Haircut');
  const lisa = site.json.staff.find((s) => s.name === 'Lisa');
  ok(!!store && !!haircut && !!lisa, 'seed has Sharp Cuts, a Haircut and Lisa');

  const join_ = (p, extra = {}) =>
    call('POST', `/public/businesses/${SLUG}/queue`, { body: { ...p, serviceIds: [haircut.id], preferredStaffId: lisa.id, smsOptIn: true, reviewSmsOptIn: true, ...extra } });

  // Free times on one day, taken from the far end so seeded and earlier bookings are out of the way.
  let day, slots = [];
  for (let i = 2; i <= 7 && slots.length < 6; i += 1) {
    const d = new Date(); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() + i);
    day = ymd(d);
    slots = (await call('GET', `/public/businesses/${SLUG}/slots?date=${day}&serviceIds=${haircut.id}&staffId=${lisa.id}`)).json.slots ?? [];
  }
  ok(slots.length >= 6, `free times on ${day}`);

  // ── 1. Everything that saves a customer ─────────────────────────────────────────────────────
  console.log('SAVING');
  const asha = person('Asha', 1), bina = person('Bina', 2), chitra = person('Chitra', 3);
  const deepa = person('Deepa', 4), esha = person('Esha', 5), farah = person('Farah', 6);
  const everyone = [asha, bina, chitra, deepa, esha, farah];

  const checkIn = await join_(asha);
  ok(checkIn.status === 201, `Asha checks in on the website (${checkIn.status})`);
  const ticketId = checkIn.json.ticketId;
  if (!(await q('select 1 from queue_entry where id = $1', [ticketId])).length) {
    console.error("Aborting: the ticket is not in SMOKE_DATABASE_URL — it is not the API's database.");
    process.exit(1);
  }
  const book = (p, slot, extra = {}) =>
    call('POST', `/public/businesses/${SLUG}/appointments`, {
      body: { ...p, serviceIds: [haircut.id], preferredStaffId: lisa.id, slotStart: slot.startAt, smsOptIn: true, reviewSmsOptIn: true, ...extra },
    });
  const booked = await book(bina, slots.at(-1));
  ok(booked.status === 201, `Bina books (${booked.status})`);
  const series = await book(chitra, slots.at(-3), { repeat: { everyDays: 7, end: { type: 'count', count: 3 } } });
  ok(series.status === 201 && !!series.json.series, `Chitra books a repeating visit (${series.status})`);
  const walkIn = await call('POST', '/queue', { token, body: { name: deepa.name, phone: deepa.phone, serviceId: haircut.id, staffId: lisa.id, position: 'end' } });
  ok(walkIn.status === 201 && walkIn.json.entry?.name === deepa.name, `the owner adds Deepa as a walk-in, and is answered with her name (${walkIn.status})`);
  const ownerBooked = await call('POST', '/appointments', { token, body: { customerName: esha.name, customerPhone: esha.phone, serviceIds: [haircut.id], staffId: lisa.id, slotStart: slots.at(-5).startAt } });
  ok(ownerBooked.status === 201, `the owner books Esha (${ownerBooked.status})`);
  const added = await call('POST', '/customers', { token, body: farah });
  ok(added.status === 201 && added.json.name === farah.name && added.json.phone === farah.phone, `the owner adds Farah (${added.status})`);

  console.log('THE DATABASE');
  for (const p of everyone) {
    const where = [...(await tablesWith(p.name)), ...(await tablesWith(p.phone.slice(-10)))];
    ok(where.length === 0, `${p.name.split(' ')[0]}'s name and number can't be read in any table${where.length ? ` — FOUND in ${where}` : ''}`);
  }
  // Not merely absent: each of the five tables holds them, encrypted.
  for (const [table, id] of [['queue_entry', ticketId], ['appointment', booked.json.appointmentId], ['appointment_series', series.json.series?.seriesId]]) {
    const [r] = await q(`select customer_name as n, customer_phone as p from ${table} where id = $1`, [id]);
    ok(r?.n.startsWith('enc1:') && r?.p.startsWith('enc1:'), `${table} holds them encrypted`);
  }
  const [cust] = await q('select name as n, phone as p from customer where id = $1', [added.json.id]);
  ok(cust?.n.startsWith('enc1:') && cust?.p.startsWith('enc1:'), 'customer holds them encrypted');
  const note = await q('select body, to_address from notification where queue_entry_id = $1', [ticketId]);
  ok(note.length > 0 && note.every((n) => n.body?.startsWith('enc1:') && n.to_address?.startsWith('enc1:')), `notification holds the message and the number encrypted (${note.length})`);

  // ── 2. Who should read them still does ──────────────────────────────────────────────────────
  console.log('THE OWNER');
  const customers = (await call('GET', '/customers?limit=200', { token })).json.data;
  ok(everyone.every((p) => customers.filter((c) => c.name === p.name && c.phone === p.phone).length === 1), 'the customer list has all six, once each');
  const search = async (s) => (await call('GET', `/customers?search=${encodeURIComponent(s)}`, { token })).json.data.map((c) => c.name);
  ok((await search(word)).length === 6, 'search by part of a name');
  ok((await search(asha.name.toUpperCase())).join() === asha.name, 'search in capitals');
  ok((await search(asha.phone.slice(-8))).join() === asha.name, 'search by part of a number');
  const board = await call('GET', '/queue', { token });
  ok(board.text.includes(asha.name) && board.text.includes(deepa.name), 'the queue shows Asha and Deepa');
  const entry = await call('GET', `/queue/${ticketId}`, { token });
  ok(entry.status === 200 && entry.text.includes(asha.name), "Asha's visit opens with her name");
  const dayList = (await call('GET', `/appointments?date=${day}`, { token })).json.data;
  ok([bina, chitra, esha].every((p) => dayList.some((a) => a.customerName === p.name && a.customerPhone === p.phone)), "the day's appointments show Bina, Chitra and Esha with their numbers");
  const regulars = (await call('GET', '/appointments/series', { token })).json.data;
  ok(regulars.some((s) => s.customerName === chitra.name && s.customerPhone === chitra.phone), 'the repeating bookings show Chitra');
  ok((await call('GET', '/notifications', { token })).text.includes('Asha'), 'the notifications are readable');
  const renamed = await call('PATCH', `/customers/${added.json.id}`, { token, body: { name: `Farida ${word}` } });
  ok(renamed.json.name === `Farida ${word}` && !(await tablesWith(`Farida ${word}`)).length, 'a renamed customer is encrypted too');

  console.log('THE CUSTOMER');
  const track = await call('POST', `/public/businesses/${SLUG}/track`, { body: { phone: asha.phone } });
  ok(track.status === 200 && JSON.stringify(track.json).includes(ticketId), 'Check Waitlist Status finds Asha by number');
  const mine = await call('POST', `/public/businesses/${SLUG}/appointments/lookup`, { body: { phone: bina.phone } });
  ok(mine.json.appointments?.length === 1 && mine.json.appointments[0].appointmentKey, 'My appointments finds Bina by number');
  const hers = await call('POST', `/public/businesses/${SLUG}/appointments/lookup`, { body: { phone: chitra.phone } });
  ok(hers.json.series?.length === 1, 'and Chitra her repeating booking');
  const nobody = await call('POST', `/public/businesses/${SLUG}/appointments/lookup`, { body: { phone: `+9153${stamp}9` } });
  ok(nobody.status === 200 && !nobody.json.appointments.length && !nobody.json.series.length, 'another number finds nothing');

  console.log('ONE NUMBER, ONE CUSTOMER');
  const again = await call('POST', '/queue', { token, body: { name: 'Bina again', phone: bina.phone, serviceId: haircut.id, staffId: lisa.id, position: 'end' } });
  ok(again.status === 201 && (await search(bina.phone.slice(-8))).join() === bina.name, 'Bina walks in too: still one customer');
  const dup = await call('POST', '/customers', { token, body: { name: 'X', phone: farah.phone } });
  ok(dup.status === 409 && dup.json.error?.code === 'CUSTOMER_EXISTS', `adding Farah's number again → 409 (${dup.status})`);

  console.log('A CUSTOMER SAVED BEFORE ENCRYPTION');
  const old = person('Olga', 7);
  const [oldRow] = await q(`insert into customer (business_id, name, phone) values ($1, $2, $3) returning id`, [store.id, old.name, old.phone]);
  ok((await search(old.name)).join() === old.name, 'is found by name');
  const oldDup = await call('POST', '/customers', { token, body: { name: 'X', phone: old.phone } });
  ok(oldDup.status === 409, `adding the number again → 409 (${oldDup.status})`);
  const oldIn = await join_(old);
  const [oldEntry] = await q('select customer_id from queue_entry where id = $1', [oldIn.json.ticketId]);
  ok(oldIn.status === 201 && oldEntry?.customer_id === oldRow.id, 'and checks in as the same customer');

  console.log('A SCRAMBLED VALUE TYPED IN AS A NAME');
  const [stolen] = await q('select customer_name as n from queue_entry where id = $1', [ticketId]);
  const typed = await call('POST', '/queue', { token, mayShowSealed: true, body: { name: stolen.n.slice(0, 80), serviceId: haircut.id, staffId: lisa.id, position: 'end' } });
  const shown = await call('GET', '/queue', { token, mayShowSealed: true });
  const shownNames = JSON.stringify(shown.json).split(asha.name).length - 1;
  ok(typed.status === 201 && typed.json.entry?.name === stolen.n.slice(0, 80), 'is kept as the text it is');
  ok(shownNames === 1, `and the queue shows Asha once, not twice (${shownNames})`);
  await q('delete from queue_entry where id = $1', [typed.json.entry?.id]);

  // ── 3. The platform admin ───────────────────────────────────────────────────────────────────
  console.log('THE PLATFORM ADMIN');
  // Whoever is in Lisa's chair is checked out, and the next person promoted, until it is Asha's turn.
  for (let i = 0; i < 20; i += 1) {
    const [head] = await q(
      `select id, status from queue_entry where business_id = $1 and staff_id = $2 and status in ('waiting', 'in_service')
        order by (status = 'in_service') desc, position`, [store.id, lisa.id]);
    if (!head || (head.id === ticketId && head.status === 'in_service')) break;
    await call('POST', `/queue/${head.id}/${head.status === 'waiting' ? 'start' : 'checkout'}`, { token, body: head.status === 'waiting' ? undefined : { amountPaise: 35000 } });
  }
  const out = await call('POST', `/queue/${ticketId}/checkout`, { token, body: { amountPaise: 35000 } });
  ok(out.status === 200, `Asha is checked out (${out.status})`);
  const visits = await call('GET', `/commission/visits?range=today&staffId=${lisa.id}`, { token });
  ok(visits.text.includes(asha.name), "the owner's visits show her name");

  const admin = (await call('POST', '/admin/auth/login', {
    body: { mobile: process.env.SMOKE_ADMIN_MOBILE ?? '919399385943', password: process.env.SMOKE_ADMIN_PASSWORD ?? 'admin456' },
  })).json.token;
  ok(!!admin, 'admin login');
  const a = (path) => call('GET', `/admin${path}`, { token: admin });
  for (const path of ['customers', `customers/${added.json.id}/visits`, 'appointments']) {
    const r = await a(`/businesses/${store.id}/${path}`);
    ok(r.status === 404, `no ${path.replace(added.json.id, ':id')} (${r.status})`);
  }
  const pages = await Promise.all([a('/analytics/overview'), a('/businesses'), a(`/businesses/${store.id}`), a(`/businesses/${store.id}/analytics`), a(`/businesses/${store.id}/visits`), a(`/businesses/${store.id}/commission`)]);
  ok(pages.every((r) => r.status === 200), `its other pages answer (${pages.map((r) => r.status)})`);
  ok(pages.every((r) => !r.text.includes(word) && !r.text.includes(`53${stamp}`)), 'with no customer name or number in any of them');
  ok(pages[4].json.data?.length > 0, 'the visits are still listed');
  const months = pages[0].json.newCustomersByMonth;
  ok(Array.isArray(months) && months.at(-1)?.count >= 7, `new customers are counted by month (${JSON.stringify(months?.at(-1))})`);

  ok(scrambled.length === 0, `no response anywhere showed scrambled text${scrambled.length ? ` — ${scrambled}` : ''}`);

  // ── 4. Converting what is already there ─────────────────────────────────────────────────────
  console.log('THE CONVERSION SCRIPT');
  /** What the owner's screens show. Must not change whichever way the rows are stored. */
  const screens = async () => {
    const [list, queue, appts, srs, notes] = await Promise.all([
      call('GET', '/customers?limit=200', { token }), call('GET', '/queue', { token }), call('GET', `/appointments?date=${day}`, { token }),
      call('GET', '/appointments/series', { token }), call('GET', '/notifications', { token }),
    ]);
    return JSON.stringify([
      // By id: the seed's customers share one created_at, so the list's order among them is the database's whim.
      list.json.data.sort((x, y) => x.id.localeCompare(y.id)), (queue.text.match(/"name":"[^"]*"/g) ?? []).sort(),
      appts.json.data.map((x) => [x.id, x.customerName, x.customerPhone]), srs.json.data.map((x) => [x.id, x.customerName, x.customerPhone]),
      notes.json.data.map((x) => [x.id, x.body]),
    ]);
  };
  const touched = async () => (await q('select updated_at::text as at from customer where id = $1', [oldRow.id]))[0].at;
  const touchedBefore = await touched();
  const before = await screens();
  const plainBefore = await tally(false), sealedBefore = await tally(true);
  ok(plainBefore > 0 && sealedBefore > 0, `the database holds both kinds (${plainBefore} plain, ${sealedBefore} encrypted)`);

  const count = encryptScript([]);
  ok(count.code === 0 && (await tally(false)) === plainBefore, 'with no flag it only counts');
  ok(!count.out.includes(word) && !count.out.includes(stamp), 'and prints no name or number');
  const wrongKey = encryptScript(['--apply'], randomBytes(32).toString('base64'));
  ok(wrongKey.code !== 0 && (await tally(false)) === plainBefore, `a wrong key is refused and changes nothing (exit ${wrongKey.code})`);
  const badFlag = encryptScript(['--aply']);
  ok(badFlag.code !== 0 && (await tally(false)) === plainBefore, 'so is a mistyped flag');

  const apply = encryptScript(['--apply']);
  ok(apply.code === 0 && (await tally(false)) === 0, `--apply encrypts everything (exit ${apply.code}, ${await tally(false)} left)`);
  ok((await screens()) === before, "the owner's screens are exactly the same");
  ok((await tablesWith(old.name)).length === 0 && (await tablesWith(old.phone)).length === 0, "the old customer's name and number can't be read any more");
  ok((await touched()) === touchedBefore, 'and their record is not marked as changed');
  ok((await search(old.name)).join() === old.name, 'they are still found by name');
  const twice = encryptScript(['--apply']);
  ok(twice.code === 0 && !/: [1-9]\d* rows changed/.test(twice.out), 'running it again changes nothing');

  // The same person twice: once encrypted, once plain. Only ever from writing to the database by hand.
  const [clash] = await q('insert into customer (business_id, name, phone) values ($1, $2, $3) returning id', [store.id, 'Twin', asha.phone]);
  const clashed = encryptScript(['--apply']);
  const [twin] = await q('select name, phone from customer where id = $1', [clash.id]);
  ok(clashed.code === 1 && clashed.out.includes(clash.id) && twin.name === 'Twin' && twin.phone === asha.phone, 'a duplicate customer is reported and left alone');
  await q('delete from customer where id = $1', [clash.id]);

  const undo = encryptScript(['--decrypt']);
  ok(undo.code === 0 && (await tally(true)) === 0, `--decrypt turns everything back (exit ${undo.code}, ${await tally(true)} left)`);
  ok((await screens()) === before, "and the owner's screens are still the same");
  ok((await q('select 1 from customer where business_id = $1 and name = $2 and phone = $3', [store.id, asha.name, asha.phone])).length === 1, 'the plain values are exactly what was typed');

  await db.end();
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
