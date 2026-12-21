// End-to-end smoke test for MailCRM campaign batches (0060, owner 2026-12-14; docs/mailcrm.md §5A.7):
// leads cut into batches of the campaign's size, each with its own date and time or Manual, released
// by the minute sweep or by "Send now", over real HTTP against a running API and a migrated
// throwaway database, which this script also reads.
//
// No email can leave the machine: the stand-in SMTP server on 127.0.0.1 (smoke-mailcrm-lib.mjs)
// receives everything, and every lead address is under fake.test.
//
// RUNNING IT: start the API exactly as for smoke-mailcrm-send.mjs (MAILCRM_SMTP_HOST=127.0.0.1
// MAILCRM_SMTP_PORT=2526, the two smoke mailboxes in MAILCRM_MAILBOXES, MAILCRM_SMTP_ALLOW_PLAIN=true),
// then
//   SMOKE_BASE_URL=http://localhost:8081/api/v1 SMOKE_DATABASE_URL=<the same throwaway> node scripts/smoke-mailcrm-batches.mjs
// About five minutes: batches go at whole minutes and the sweep looks once a minute, as in
// production. Its campaign is deleted at the end and the smoke mailbox goes back to 50 a day,
// 5 minutes apart, 180 s jitter.
//
// What it proves:
//   - the batch size is 1–10,000 (500 by default); 5 leads at a size of 2 are Batches 1–3 (2, 2, 1),
//     cut in the order they were added, each at the window start on the next sending day after the
//     one before, skipping a day that is not a sending day;
//   - the leads table says each lead's batch, and filters by batch;
//   - nothing is planned before Start, nor after it until a batch's time;
//   - Batches 1 and 3 timed a minute ahead and Batch 2 Manual: the sweep sends 1 and 3 by themselves
//     and their leads are planned, while Batch 2's are not; Send now sends Batch 2 (its 2 leads
//     planned); again, or a new time for a batch already sent, is 409 BATCH_RELEASED; another
//     campaign's batch is 404;
//   - leads added later go into new batches, the open batch filled first;
//   - "Save and reschedule the rest" puts the later batches on the next sending days at that time;
//   - a new batch size cuts only the batches not yet sent again, which keep their times;
//   - a new time zone keeps the batches at the same local times;
//   - a paused campaign's batch whose time has come waits a sweep, and goes the moment it is resumed;
//   - a released lead's first email really reaches the SMTP server;
//   - automatic batches (0064, owner 2026-12-21; docs/mailcrm.md §5A.8), on by default: on a mailbox
//     allowed 50 a day, 3 steps a day apart make batches of 15 (45 usable ÷ 3), one a sending day, and
//     no day is planned over 45 (what is planned + what the batches still to go will send); a 4th step
//     cuts them again to 11; a time edit is 409 BATCH_AUTO while Send now works; leads of a batch that
//     went "yesterday" and never had their first email are taken back into the plan; turned off, the
//     campaign keeps the size Auto worked out and its times can be edited again.
//   The manual-batch checks above run with batchAuto: false.
import { MAILBOX, checks, mc, openSmokeDb, ownerLogin, sleep, standInSmtp, waitFor } from './smoke-mailcrm-lib.mjs';

const { db, q } = openSmokeDb();
const t = checks();
const ok = t.ok;
const smtp = standInSmtp();

const run = String(Date.now()).slice(-7);
const addr = (k) => `bt${run}-${k}@fake.test`;
const created = [];
let owner;
let box;

// Days count from Monday = 0. Every day but the day after tomorrow (UTC), so a default time skips it.
const TODAY = (new Date().getUTCDay() + 6) % 7;
const SKIP = (TODAY + 2) % 7;
const DAYS = [0, 1, 2, 3, 4, 5, 6].filter((d) => d !== SKIP);

const ymd = (d) => d.toISOString().slice(0, 10);
const addDays = (date, n) => {
  const [y, m, d] = date.split('-').map(Number);
  return ymd(new Date(Date.UTC(y, m - 1, d + n)));
};
const weekday = (date) => (new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7;
const nextSendingDay = (date) => {
  let d = addDays(date, 1);
  while (!DAYS.includes(weekday(d))) d = addDays(d, 1);
  return d;
};
const todayUtc = () => ymd(new Date());

const api = (method, path, body) => mc(method, path, { token: owner, body });
function must(r, status, what) {
  if (r.status !== status) throw new Error(`${what}: expected ${status}, got ${r.status} ${JSON.stringify(r.json).slice(0, 400)}`);
  return r.json;
}
const batchesOf = async (cid) => must(await api('GET', `/campaigns/${cid}/batches`), 200, 'list batches');

async function slotsOf(cid, key) {
  const [r] = await q(
    `select count(*)::int as n from mailcrm_queue_slot s
       join mailcrm_campaign_lead cl on cl.id = s.campaign_lead_id join mailcrm_lead l on l.id = cl.lead_id
      where s.campaign_id = $1 and l.email = $2`,
    [cid, addr(key)],
  );
  return r.n;
}
const slotsFor = async (cid, keys) => Promise.all(keys.map((k) => slotsOf(cid, k)));

const BUSY = `select count(*)::int as n from mailcrm_job
  where (kind like 'recalculate%' or kind in ('release_due_batches', 'detect_providers', 'replan_auto_batches'))
    and (status = 'running' or (status = 'queued' and run_at <= now() + interval '2 seconds'))`;
const waitIdle = async () => !!(await waitFor(async () => (await q(BUSY))[0].n === 0, 90_000, 250));

/** The next whole minute at least 60 s away, as a UTC date and time. */
function aMinuteAhead() {
  const at = new Date(Math.ceil((Date.now() + 60_000) / 60_000) * 60_000);
  return { at, date: ymd(at), time: at.toISOString().slice(11, 16) };
}

async function main() {
  await smtp.listen();
  const now = new Date();
  if (now.getUTCHours() === 23 && now.getUTCMinutes() >= 45) {
    console.log('It is just before midnight UTC: the default days would move under the test. Run this after 00:00 UTC.');
    t.fail++;
    return;
  }

  console.log('\nSETUP');
  const login = await ownerLogin();
  ok(login.status === 200 && login.token, `the platform owner logs in (${login.status})`);
  owner = login.token;
  box = (await api('GET', '/mailboxes')).json.find((m) => m.email === MAILBOX);
  if (!box) throw new Error('the env mailbox is missing: start the API with the MAILCRM_MAILBOXES in smoke-mailcrm.mjs');
  if (box.paused) await api('POST', `/mailboxes/${box.id}/unpause`);
  must(await api('PATCH', `/mailboxes/${box.id}`, { maxPerDay: 50, waitMinutes: 1, jitterSeconds: 0, rampUpEnabled: false }), 200, 'mailbox pace');
  await q(`delete from mailcrm_setting where key = 'test_mode'`);

  const base = {
    mailboxIds: [box.id],
    sendingDays: DAYS,
    sendingHoursStart: '00:00',
    sendingHoursEnd: '24:00',
    timezone: 'UTC',
    paused: true,
    // The checks below are of batches by hand; automatic ones have their own section.
    batchAuto: false,
  };

  await autoBatches(base);

  console.log('\nBATCH SIZE');
  const tooSmall = await api('POST', '/campaigns', { ...base, name: `Batch 0 ${run}`, batchSize: 0 });
  const tooBig = await api('POST', '/campaigns', { ...base, name: `Batch big ${run}`, batchSize: 10_001 });
  ok(tooSmall.status === 400 && tooBig.status === 400, `a batch size of 0 or 10,001 is refused (${tooSmall.status}, ${tooBig.status})`);
  const dflt = must(await api('POST', '/campaigns', { ...base, name: `Batch default ${run}` }), 201, 'default campaign');
  created.push(dflt.id);
  ok(dflt.batchSize === 500, `the default batch size is 500 (${dflt.batchSize})`);
  const K = must(await api('POST', '/campaigns', { ...base, name: `Batches ${run}`, batchSize: 2 }), 201, 'the batches campaign');
  created.push(K.id);
  ok(K.batchSize === 2 && K.paused === true, 'a campaign of batches of 2, not started');
  must(await api('POST', `/campaigns/${K.id}/steps`, { subject: 'Batch hello {{name}}', body: 'Hi {{name}}, one email per batch.' }), 201, 'step');

  console.log('\nCUTTING AND DEFAULT TIMES');
  const add1 = must(await api('POST', `/campaigns/${K.id}/leads`, ['b1', 'b2', 'b3', 'b4', 'b5'].map((k) => ({ email: addr(k), name: k.toUpperCase() }))), 200, 'add 5');
  ok(add1.added === 5 && add1.queuedForScheduling === 0, `5 leads added, none planned (${add1.added}, ${add1.queuedForScheduling})`);
  let L = await batchesOf(K.id);
  const day1 = nextSendingDay(todayUtc()); // 00:00 today has passed: tomorrow
  const day2 = nextSendingDay(day1);
  const day3 = nextSendingDay(day2);
  ok(
    L.batches.map((b) => b.leads).join(',') === '2,2,1' && L.batches.map((b) => b.number).join(',') === '1,2,3',
    `5 leads at 2 a batch: Batches 1–3 of 2, 2, 1 (${L.batches.map((b) => b.leads).join(',')})`,
  );
  ok(
    L.batches.map((b) => `${b.date} ${b.time}`).join(' | ') === `${day1} 00:00 | ${day2} 00:00 | ${day3} 00:00`,
    `each at the window start on the next sending day, the day after tomorrow skipped (${L.batches.map((b) => `${b.date} ${b.time}`).join(' | ')})`,
  );
  ok(
    L.campaignState === 'not_started' && L.batches.every((b) => b.status === 'paused') && L.next?.number === 1 && L.waitingLeads === 5 && L.timezone === 'UTC',
    `not started: every batch waits, Batch 1 is next (${L.campaignState}, ${L.batches.map((b) => b.status).join(',')})`,
  );
  const page = must(await api('GET', `/campaigns/${K.id}/leads/page?pageSize=50`), 200, 'leads page');
  const batchOf = Object.fromEntries(page.items.map((r) => [r.email.split('@')[0].split('-')[1], r.batchNo]));
  ok(
    batchOf.b1 === 1 && batchOf.b2 === 1 && batchOf.b3 === 2 && batchOf.b4 === 2 && batchOf.b5 === 3,
    `in the order they were added, and the leads table says each one's batch (${JSON.stringify(batchOf)})`,
  );
  const only3 = must(await api('GET', `/campaigns/${K.id}/leads/page?batchId=${L.batches[2].id}`), 200, 'filter by batch');
  ok(only3.total === 1 && only3.items[0]?.email === addr('b5'), 'the leads table filters by batch');
  ok((await slotsFor(K.id, ['b1', 'b2', 'b3', 'b4', 'b5'])).every((n) => n === 0), 'nothing is planned before Start');

  console.log('\nSTART, THE SWEEP AND SEND NOW');
  must(await api('PATCH', `/campaigns/${K.id}`, { paused: false }), 200, 'Start');
  await sleep(1500);
  await waitIdle();
  L = await batchesOf(K.id);
  ok(
    L.campaignState === 'running' && L.batches.every((b) => b.status === 'scheduled' && !b.releasedAt) && (await slotsFor(K.id, ['b1', 'b5'])).every((n) => n === 0),
    'Start sends no batch before its time',
  );
  const [B1, B2, B3] = L.batches;
  const manual = must(await api('PATCH', `/campaigns/${K.id}/batches/${B2.id}`, { date: null, time: null }), 200, 'Batch 2 Manual');
  const m2 = manual.batches[1];
  ok(m2.status === 'manual' && m2.scheduledAt === null && m2.suggested?.date && m2.suggested.time, `Batch 2 is Manual, with a suggested time (${m2.status}, ${JSON.stringify(m2.suggested)})`);
  const soon = aMinuteAhead();
  must(await api('PATCH', `/campaigns/${K.id}/batches/${B1.id}`, { date: soon.date, time: soon.time }), 200, 'Batch 1 in a minute');
  must(await api('PATCH', `/campaigns/${K.id}/batches/${B3.id}`, { date: soon.date, time: soon.time }), 200, 'Batch 3 in a minute');
  console.log(`  … waiting for ${soon.time} UTC and the next sweep`);
  const swept = await waitFor(
    async () => {
      const x = await batchesOf(K.id);
      return x.batches[0].releasedBy === 'time' && x.batches[2].releasedBy === 'time' ? x : null;
    },
    Math.max(0, soon.at - Date.now()) + 100_000,
    3000,
  );
  ok(!!swept, 'the sweep sends Batches 1 and 3 by themselves once their time has come');
  ok(!!swept && new Date(swept.batches[0].releasedAt) >= soon.at, '…not before');
  await waitIdle();
  const [s1, s2, s3, s4, s5] = await slotsFor(K.id, ['b1', 'b2', 'b3', 'b4', 'b5']);
  ok(s1 === 1 && s2 === 1 && s5 === 1 && s3 === 0 && s4 === 0, `their leads are planned; Manual Batch 2's are not (${[s1, s2, s3, s4, s5].join(',')})`);
  ok(swept?.batches[1].status === 'manual', 'Batch 2 still waits for Send now');

  const sent2 = must(await api('POST', `/campaigns/${K.id}/batches/${B2.id}/send`), 200, 'Send now Batch 2');
  await waitIdle();
  ok(sent2.queued === 2 && sent2.batches[1].releasedBy === 'manual', `Send now sends Batch 2 and hands its 2 leads to the planner (${sent2.queued})`);
  ok((await slotsFor(K.id, ['b3', 'b4'])).every((n) => n === 1), '…which plans them');
  const again = await api('POST', `/campaigns/${K.id}/batches/${B2.id}/send`);
  const retime = await api('PATCH', `/campaigns/${K.id}/batches/${B1.id}`, { date: day2, time: '09:00' });
  ok(
    again.status === 409 && again.json.error?.code === 'BATCH_RELEASED' && retime.status === 409 && retime.json.error?.code === 'BATCH_RELEASED',
    `a batch already sent can't be sent again or get a new time (${again.status}, ${retime.status})`,
  );
  const foreign = await api('POST', `/campaigns/${dflt.id}/batches/${B2.id}/send`);
  const half = await api('PATCH', `/campaigns/${K.id}/batches/${B2.id}`, { date: day2, time: null });
  ok(foreign.status === 404 && half.status === 400, `another campaign's batch is 404; a date without a time is 400 (${foreign.status}, ${half.status})`);

  console.log('\nLEADS ADDED LATER');
  must(await api('POST', `/campaigns/${K.id}/leads`, ['b6', 'b7', 'b8'].map((k) => ({ email: addr(k) }))), 200, 'add 3 more');
  L = await batchesOf(K.id);
  const relDay = swept ? swept.batches[2].releasedAt.slice(0, 10) : todayUtc();
  const d4 = nextSendingDay(relDay);
  const d5 = nextSendingDay(d4);
  ok(
    L.batches.length === 5 && L.batches[3].leads === 2 && L.batches[4].leads === 1,
    `with every batch sent, new leads make Batches 4 and 5 (${L.batches.map((b) => b.leads).join(',')})`,
  );
  ok(
    L.batches[3].date === d4 && L.batches[3].time === soon.time && L.batches[4].date === d5 && L.batches[4].time === soon.time,
    `Batch 4 the next sending day after Batch 3 went, at its time; Batch 5 the sending day after (${L.batches[3].date} ${L.batches[3].time}, ${L.batches[4].date})`,
  );
  must(await api('POST', `/campaigns/${K.id}/leads`, [{ email: addr('b9') }]), 200, 'add b9');
  L = await batchesOf(K.id);
  ok(L.batches.length === 5 && L.batches[4].leads === 2, 'the next lead fills the open Batch 5');
  must(await api('POST', `/campaigns/${K.id}/leads`, [{ email: addr('b10') }]), 200, 'add b10');
  L = await batchesOf(K.id);
  ok(L.batches.length === 6 && L.batches[5].leads === 1 && L.batches[5].date === nextSendingDay(d5), `and the one after it opens Batch 6 (${L.batches[5]?.date})`);
  ok((await slotsFor(K.id, ['b6', 'b7', 'b8', 'b9', 'b10'])).every((n) => n === 0), 'none of them is planned before its time');

  console.log('\nRESCHEDULE THE REST');
  const D = addDays(todayUtc(), 7); // same weekday next week: a sending day
  const rest = must(await api('PATCH', `/campaigns/${K.id}/batches/${L.batches[3].id}`, { date: D, time: '10:15', rest: true }), 200, 'reschedule the rest');
  const r4 = rest.batches.slice(3).map((b) => `${b.date} ${b.time}`).join(' | ');
  ok(
    r4 === `${D} 10:15 | ${nextSendingDay(D)} 10:15 | ${nextSendingDay(nextSendingDay(D))} 10:15`,
    `Batch 4 moves and Batches 5 and 6 follow on the next sending days at 10:15 (${r4})`,
  );
  ok(rest.batches.slice(0, 3).every((b) => b.releasedAt), 'the batches already sent are untouched');

  console.log('\nBATCH SIZE CHANGE');
  const times = rest.batches.slice(3, 5).map((b) => b.scheduledAt);
  must(await api('PATCH', `/campaigns/${K.id}`, { batchSize: 3 }), 200, 'batch size 3');
  L = await batchesOf(K.id);
  ok(L.batchSize === 3 && L.batches.map((b) => b.leads).join(',') === '2,2,1,3,2', `only the 5 leads not yet sent are cut again, 3 + 2; the sent batches keep theirs (${L.batches.map((b) => b.leads).join(',')})`);
  ok(L.batches[3].scheduledAt === times[0] && L.batches[4].scheduledAt === times[1], 'Batches 4 and 5 keep their times; the emptied Batch 6 is gone');

  console.log('\nTIME ZONE');
  must(await api('PATCH', `/campaigns/${K.id}`, { timezone: 'Asia/Kolkata' }), 200, 'time zone');
  L = await batchesOf(K.id);
  ok(
    L.timezone === 'Asia/Kolkata' && L.batches[3].date === D && L.batches[3].time === '10:15' && L.batches[3].scheduledAt === new Date(`${D}T10:15:00+05:30`).toISOString(),
    `a new time zone keeps Batch 4 at ${D} 10:15, now Kolkata time (${L.batches[3].scheduledAt})`,
  );

  console.log('\nPAUSED, THEN RESUMED');
  must(await api('PATCH', `/campaigns/${K.id}`, { paused: true }), 200, 'pause');
  const pastIst = new Date(Date.now() - 5 * 60_000 + 5.5 * 3_600_000).toISOString();
  must(await api('PATCH', `/campaigns/${K.id}/batches/${L.batches[3].id}`, { date: pastIst.slice(0, 10), time: pastIst.slice(11, 16) }), 200, 'Batch 4 due');
  console.log('  … one sweep (65 s)');
  await sleep(65_000);
  L = await batchesOf(K.id);
  ok(!L.batches[3].releasedAt && L.batches[3].status === 'paused', 'a paused campaign keeps its due batch');
  must(await api('PATCH', `/campaigns/${K.id}`, { paused: false }), 200, 'resume');
  const resumed = await waitFor(async () => ((await batchesOf(K.id)).batches[3].releasedBy === 'time' ? true : null), 30_000, 500);
  await waitIdle();
  ok(!!resumed && (await slotsFor(K.id, ['b6', 'b7', 'b8'])).every((n) => n === 1), 'Resume sends it at once, and its 3 leads are planned');
  ok((await slotsFor(K.id, ['b9', 'b10'])).every((n) => n === 0), "Batch 5's leads still wait for their time");

  console.log('\nA REAL SEND');
  const firstMail = await waitFor(() => smtp.received.find((m) => m.to.some((x) => x.includes(`bt${run}-`))) ?? null, 4 * 60_000, 3000);
  ok(!!firstMail && /Batch hello/.test(firstMail.data), 'a released lead\'s first email reaches the SMTP server');
  const [logged] = await q(`select count(*)::int as n from mailcrm_email_log where campaign_id = $1`, [K.id]);
  ok(logged.n >= 1, `and is logged (${logged.n})`);
}

/**
 * Automatic batches (0064). The mailbox allows 50 a day (SETUP), so 45 a day are usable. Each batch's
 * emails fall on its day and the next sending days, one per step (waits of 1 sending day).
 */
async function autoBatches(base) {
  console.log('\nAUTOMATIC BATCHES');
  const { batchAuto: _manual, ...plain } = base;
  const A = must(await api('POST', '/campaigns', { ...plain, name: `Auto batches ${run}` }), 201, 'the automatic campaign');
  created.push(A.id);
  ok(A.batchAuto === true, `a new campaign plans its batches automatically (${A.batchAuto})`);
  must(await api('POST', `/campaigns/${A.id}/steps`, { subject: 'Auto hello {{name}}', body: 'First.' }), 201, 'step 1');
  must(await api('POST', `/campaigns/${A.id}/steps`, { subject: '', body: 'Second.', waitDays: 1 }), 201, 'step 2');
  must(await api('POST', `/campaigns/${A.id}/steps`, { subject: '', body: 'Third.', waitDays: 1 }), 201, 'step 3');
  const keys = Array.from({ length: 40 }, (_, i) => `au${i + 1}`);
  must(await api('POST', `/campaigns/${A.id}/leads`, keys.map((k) => ({ email: addr(k), name: k }))), 200, 'add 40');
  await sleep(1000);
  await waitIdle();

  /** No day planned over 45: slots already on the mailbox + today's sends + the batches still to go. */
  async function noDayOver(steps, label) {
    const L = await batchesOf(A.id);
    const today = todayUtc();
    const total = new Map();
    const add = (d, n) => total.set(d, (total.get(d) ?? 0) + n);
    for (const b of L.batches.filter((x) => !x.releasedAt && x.date)) {
      let d = b.date;
      add(d, b.leads);
      for (let i = 1; i < steps; i++) add((d = nextSendingDay(d)), b.leads);
    }
    const projected = new Set(total.keys());
    for (const r of await q(
      `select to_char(greatest(scheduled_date, $2::date), 'YYYY-MM-DD') as d, count(*)::int as n
         from mailcrm_queue_slot where mailbox_id = $1 group by 1`,
      [box.id, today],
    )) {
      if (projected.has(r.d)) add(r.d, r.n);
    }
    const [sent] = await q('select count(*)::int as n from mailcrm_email_log where mailbox_id = $1 and sent_at >= $2', [box.id, `${today}T00:00:00Z`]);
    if (projected.has(today)) add(today, sent.n);
    const over = [...total].filter(([, n]) => n > 45).map(([d, n]) => `${d}: ${n}`);
    ok(over.length === 0, `${label}: no day is planned over 45 of the mailbox's 50 (${[...total].map(([d, n]) => `${d.slice(5)} ${n}`).join(', ')})`);
    return L;
  }
  const consecutive = (L) =>
    L.batches.filter((b) => !b.releasedAt).every((b, i, xs) => i === 0 || b.date === nextSendingDay(xs[i - 1].date));

  let L = await noDayOver(3, '3 steps');
  ok(
    JSON.stringify(L.auto) === JSON.stringify({ on: true, batchSize: 15, dailyLimit: 50, usablePerDay: 45, emailsPerLead: 3 }),
    `50 a day, 10% kept free, ÷ 3 emails per lead: batches of 15 (${JSON.stringify(L.auto)})`,
  );
  ok(L.batches.map((b) => b.leads).join(',') === '15,15,10', `40 leads are Batches 1–3 of 15, 15, 10 (${L.batches.map((b) => b.leads).join(',')})`);
  ok(consecutive(L) && L.batches.every((b) => b.time === '00:00'), `one a sending day, at the window start (${L.batches.map((b) => b.date).join(', ')})`);
  ok(L.batches[0].date === todayUtc() || L.batches[0].date === nextSendingDay(todayUtc()), `Batch 1 today, or the next sending day when today is full (${L.batches[0].date})`);
  ok((await api('GET', `/campaigns/${A.id}`)).json.batchSize === 15, 'the campaign keeps the automatic size as its batch size');

  must(await api('POST', `/campaigns/${A.id}/steps`, { subject: '', body: 'Fourth.', waitDays: 1 }), 201, 'step 4');
  await sleep(1000);
  await waitIdle();
  L = await noDayOver(4, 'a 4th step');
  ok(L.auto.batchSize === 11 && L.batches.map((b) => b.leads).join(',') === '11,11,11,7', `a 4th step cuts them again: 45 ÷ 4 = 11 (${L.batches.map((b) => b.leads).join(',')})`);
  ok(consecutive(L), 'still one a sending day');

  const edit = await api('PATCH', `/campaigns/${A.id}/batches/${L.batches[1].id}`, { date: addDays(todayUtc(), 7), time: '09:00' });
  ok(edit.status === 409 && edit.json.error?.code === 'BATCH_AUTO', `a time edit is refused while Auto plans (${edit.status} ${edit.json.error?.code})`);

  console.log('\nAUTOMATIC BATCHES: STARTED, AND A BATCH LEFT BEHIND');
  must(await api('PATCH', `/campaigns/${A.id}`, { paused: false }), 200, 'Start');
  await sleep(1500);
  await waitIdle();
  L = await batchesOf(A.id);
  const B1 = L.batches[0];
  if (!B1.releasedAt) must(await api('POST', `/campaigns/${A.id}/batches/${B1.id}/send`), 200, 'Send now Batch 1');
  await waitIdle();
  const leadsOf = async (batchId) =>
    (await q('select cl.id, l.email from mailcrm_campaign_lead cl join mailcrm_lead l on l.id = cl.lead_id where cl.batch_id = $1', [batchId])).map((r) => r.email);
  const b1Leads = await leadsOf(B1.id);
  ok(b1Leads.length === 11 && (await slotsFor(A.id, b1Leads.map((e) => e.split('-')[1].split('@')[0]))).every((n) => n >= 1), `Batch 1's 11 leads are planned (${b1Leads.length})`);
  // As if Batch 1 went yesterday by its time and its leads never got their first email: their slots
  // are gone, and nothing was sent.
  await q(`update mailcrm_campaign_batch set released_at = now() - interval '1 day', released_by = 'time' where id = $1`, [B1.id]);
  await q(
    `delete from mailcrm_queue_slot where campaign_lead_id in (select id from mailcrm_campaign_lead where batch_id = $1)`,
    [B1.id],
  );
  const unsent = (
    await q(
      `select l.email from mailcrm_campaign_lead cl join mailcrm_lead l on l.id = cl.lead_id
        where cl.batch_id = $1 and not exists (select 1 from mailcrm_email_log e where e.campaign_id = cl.campaign_id and e.lead_id = cl.lead_id)`,
      [B1.id],
    )
  ).map((r) => r.email);
  // A lead added asks for a re-plan.
  must(await api('POST', `/campaigns/${A.id}/leads`, [{ email: addr('au41') }]), 200, 'add 1');
  await sleep(1000);
  await waitIdle();
  const stillInB1 = (await leadsOf(B1.id)).filter((e) => unsent.includes(e));
  ok(unsent.length > 0 && stillInB1.length === 0, `the ${unsent.length} leads left behind are taken back out of Batch 1 (${stillInB1.length} still there)`);
  const [where] = await q(
    `select count(distinct cl.batch_id)::int as batches, bool_and(b.released_at is null or b.released_at > now() - interval '10 minutes') as fresh
       from mailcrm_campaign_lead cl join mailcrm_lead l on l.id = cl.lead_id join mailcrm_campaign_batch b on b.id = cl.batch_id
      where cl.campaign_id = $1 and l.email = any($2::text[])`,
    [A.id, unsent],
  );
  ok(where.fresh === true, 'and planned again: in a batch still to go, or one that went just now');
  const dupes = await q(`select campaign_lead_id from mailcrm_queue_slot where campaign_id = $1 group by campaign_lead_id, step_position having count(*) > 1`, [A.id]);
  ok(dupes.length === 0, 'no lead has two slots for one step');
  L = await noDayOver(4, 'after the take-back');

  console.log('\nAUTOMATIC BATCHES: TURNED OFF');
  const off = must(await api('PATCH', `/campaigns/${A.id}`, { batchAuto: false }), 200, 'Auto off');
  ok(off.batchAuto === false && off.batchSize === 11, `turned off, the campaign keeps the automatic size, 11 (${off.batchSize})`);
  const open = (await batchesOf(A.id)).batches.find((b) => !b.releasedAt);
  const D = addDays(todayUtc(), 7);
  const edited = open ? await api('PATCH', `/campaigns/${A.id}/batches/${open.id}`, { date: D, time: '09:00' }) : { status: 0 };
  ok(edited.status === 200, `and a batch's time can be edited again (${edited.status})`);
  must(await api('DELETE', `/campaigns/${A.id}`), 200, 'delete the automatic campaign');
}

async function cleanup() {
  try {
    if (!owner) return;
    for (const id of created) await api('DELETE', `/campaigns/${id}`);
    if (box) await api('PATCH', `/mailboxes/${box.id}`, { maxPerDay: 50, waitMinutes: 5, jitterSeconds: 180, rampUpEnabled: false });
    const left = await q('select count(*)::int as n from mailcrm_campaign where id = any($1::uuid[])', [created]);
    console.log(`\nCleaned up: ${created.length - left[0].n}/${created.length} campaigns deleted; the mailbox pace restored.`);
  } catch (err) {
    console.error('  cleanup failed:', err);
  }
}

main()
  .catch((err) => {
    t.fail++;
    console.error('  ✗ FAIL: threw', err);
  })
  .finally(async () => {
    await cleanup();
    console.log(`\n${t.pass} passed, ${t.fail} failed`);
    await db.end().catch(() => undefined);
    smtp.close();
    process.exit(t.fail ? 1 : 0);
  });
