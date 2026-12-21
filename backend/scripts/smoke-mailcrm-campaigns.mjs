// Smoke test for campaigns and the leads in them (docs/mailcrm.md §13, the Phase 2 rows): defaults,
// adding leads by hand and from a file (the dry run, a background import, its resume and the
// 48-hour sweep of staged files), email verification (its Mailtester key from env: its settings, which
// have no screen since 2026-12-11, only switch it on, after a test, and test it) and verify after
// adding, the Leads-tab rows, search and bulk remove,
// export, personalized copy, stats, duplicate, delete, preview and test send, and the edits that ask
// for a queue rebuild. Real HTTP against a running API and SQL against its throwaway database.
//
// Nothing leaves the machine: the test emails go to the stand-in SMTP server on 127.0.0.1:2526,
// Mailtester Ninja (email verification) is a stand-in on 127.0.0.1:9197 (SMOKE_MAILTESTER_PORT), and
// every lead address is under fake.test. The one exception is the mail-provider lookup: adding a lead
// looks up the MX records of fake.test, which no resolver answers with anything.
//
// Nothing is sent to the leads either: every campaign sends only on the day after tomorrow (UTC), so
// the planner books emails that are never due while the test runs.
//
// RUNNING IT: start the API as for smoke-mailcrm-send.mjs (MAILCRM_MODE=development,
// MAILCRM_SMTP_HOST=127.0.0.1 MAILCRM_SMTP_PORT=2526, the two smoke mailboxes in MAILCRM_MAILBOXES)
// plus the Mailtester stand-in's key and address (the key comes from env since 2026-12-11):
//   MAILCRM_MAILTESTER_API_KEY=smoke-mailtester-key MAILCRM_MAILTESTER_URL=http://127.0.0.1:9197/ninja
// with email verification off, then
//   SMOKE_BASE_URL=http://localhost:8081/api/v1 SMOKE_DATABASE_URL=<the same throwaway> node scripts/smoke-mailcrm-campaigns.mjs
// About two minutes. Its campaigns and leads are deleted at the end, the scheduling strategy is put
// back, and email verification is switched off again. (It clears the saved "tested" mark first, to
// see switching on run the test.)
import {
  BAD_MAILBOX,
  BASE,
  MAILBOX,
  MAILTESTER_KEY,
  checks,
  openSmokeDb,
  ownerLogin,
  parseMail,
  releaseBatches,
  sleep,
  standInMailtester,
  standInSmtp,
  waitFor,
} from './smoke-mailcrm-lib.mjs';

const { db, q } = openSmokeDb();
const t = checks();
const ok = t.ok;
const smtp = standInSmtp();
const run = String(Date.now()).slice(-7);
const tag = `cmp${run}`;
const addr = (s) => `${tag}-${s}@fake.test`;
/** The part of a smoke address after the tag: cmp1234567-ann@fake.test → ann. */
const short = (email) => email.split('@')[0].slice(tag.length + 1);
const created = [];
let owner;
let box;
let badBox;
let savedStrategy = null;
let savedVerification = null;
/** Mailtester's stand-in, while verification may be on. */
let mailtester = null;
let A1;
let B1;

// Sending days count from Monday = 0. Only the day after tomorrow, so nothing planned is due now.
const TODAY = (new Date().getUTCDay() + 6) % 7;
const FAR_DAY = (TODAY + 2) % 7;

// ---- Helpers ----

/** A MailCRM admin call as the owner. A 429 is waited out (the limits are per minute). */
async function api(method, path, { body, raw, csv } = {}) {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(`${BASE}/admin/mailcrm${path}`, {
      method,
      redirect: 'manual',
      headers: { 'content-type': csv !== undefined ? 'text/csv' : 'application/json', authorization: `Bearer ${owner}` },
      body: csv !== undefined ? csv : body === undefined ? undefined : JSON.stringify(body),
    });
    if (res.status === 429 && attempt < 10) {
      const wait = Number(res.headers.get('retry-after') ?? res.headers.get('ratelimit-reset') ?? 10);
      await res.arrayBuffer();
      console.log(`  … rate limited on ${method} ${path}; waiting ${wait}s`);
      await sleep(Math.min(Math.max(wait, 1), 65) * 1000);
      continue;
    }
    if (raw) return { status: res.status, text: await res.text(), headers: res.headers };
    return { status: res.status, json: await res.json().catch(() => ({})) };
  }
}

const errMsg = (r) => r.json?.error?.message ?? '';
const errCode = (r) => r.json?.error?.code ?? '';

function must(r, status, what) {
  if (r.status !== status) throw new Error(`${what}: expected ${status}, got ${r.status} ${JSON.stringify(r.json ?? r.text).slice(0, 400)}`);
  return r.json;
}

/** Same keys and values, whatever the order (jsonb sorts its keys). */
const same = (a, b) => {
  const norm = (o) => JSON.stringify(Object.entries(o ?? {}).sort(([x], [y]) => (x < y ? -1 : 1)));
  return norm(a) === norm(b);
};

async function newCampaign(label, extra = {}) {
  const c = must(
    // Batches by hand: automatic batches (0064) are smoke-mailcrm-batches.mjs's.
    await api('POST', '/campaigns', { body: { name: `${label} ${run}`, mailboxIds: [box.id], sendingDays: [FAR_DAY], timezone: 'UTC', batchAuto: false, ...extra } }),
    201,
    `create campaign ${label}`,
  );
  created.push(c.id);
  return c;
}

const newStep = async (cid, body) => must(await api('POST', `/campaigns/${cid}/steps`, { body }), 201, 'create step');
/**
 * Add leads, then "Send now" their batches. Since batches (0060) a lead added to a campaign waits for
 * its batch's time, so the add itself plans nobody (`queuedForScheduling` is 0); `queued` is how many
 * the release handed to the planner, which is what `queuedForScheduling` used to say. A paused
 * campaign's batches can't be sent, so its `queued` is 0. `addOnly` adds and sends nothing.
 */
const addOnly = (cid, leads, qs = '') => api('POST', `/campaigns/${cid}/leads${qs}`, { body: leads });
async function add(cid, leads, qs = '') {
  const r = await addOnly(cid, leads, qs);
  if (r.status === 200 && !qs.includes('confirmOnly')) r.json.queued = await releaseBatches(owner, cid);
  return r;
}
/** Every batch of a campaign, as GET /campaigns/:id/batches answers. */
const batchesOf = async (cid) => must(await api('GET', `/campaigns/${cid}/batches`), 200, 'list batches');
const rows = async (cid, qs = '') => must(await api('GET', `/campaigns/${cid}/leads${qs}`), 200, 'list campaign leads');
const byEmail = (list) => Object.fromEntries(list.map((r) => [r.email, r]));
/** The short names of a list of rows, sorted: "alpha,beta". */
const names = (list) => list.map((r) => short(r.email)).sort().join(',');

async function leadOf(email) {
  return (await q('select * from mailcrm_lead where lower(email) = lower($1)', [email]))[0];
}

async function enrollmentOf(cid, email) {
  return (
    await q(
      'select cl.* from mailcrm_campaign_lead cl join mailcrm_lead l on l.id = cl.lead_id where cl.campaign_id = $1 and lower(l.email) = lower($2)',
      [cid, email],
    )
  )[0];
}

async function slotsOf(cid, email) {
  const [r] = await q(
    `select count(*)::int as n from mailcrm_queue_slot s
       join mailcrm_campaign_lead cl on cl.id = s.campaign_lead_id join mailcrm_lead l on l.id = cl.lead_id
      where s.campaign_id = $1 and lower(l.email) = lower($2)`,
    [cid, email],
  );
  return r.n;
}

/** An email as the sender would have logged it, yesterday (later steps a minute later each). */
async function logSend(cid, email, position, { opened = false, clicked = false, mailboxId = box.id } = {}) {
  const lead = await leadOf(email);
  await q(
    `insert into mailcrm_email_log (campaign_id, lead_id, mailbox_id, step_position, subject, message_id, opened, clicked, sent_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, now() - interval '1 day' + $9::int * interval '1 minute')`,
    [cid, lead.id, mailboxId, position, `Smoke step ${position + 1}`, `<smoke-${run}-${position}-${lead.id}@fake.test>`, opened, clicked, position],
  );
}

const BUSY = `select count(*)::int as n from mailcrm_job
  where (kind like 'recalculate%' or kind in ('csv_import', 'detect_providers', 'verify_leads'))
    and (status = 'running' or (status = 'queued' and run_at <= now() + interval '2 seconds'))`;

/** Waits until no queue rebuild, import, provider lookup or verification is waiting or running. */
async function waitIdle(timeoutMs = 90_000) {
  const idle = await waitFor(async () => (await q(BUSY))[0].n === 0, timeoutMs, 250);
  if (!idle) console.log('  … the job queue did not empty in time');
  return !!idle;
}

const dbNow = async () => (await q('select clock_timestamp() as t'))[0].t;

/** The rebuilds asked for since `marker`, as "recalculate_global:<reason>" (a reserve has no reason). */
async function rebuildsSince(marker) {
  const rs = await q(
    `select kind, coalesce(payload->>'reason', '') as reason from mailcrm_job
      where kind like 'recalculate%' and (created_at >= $1 or updated_at >= $1) order by id`,
    [marker],
  );
  return rs.flatMap((r) => (r.reason ? r.reason.split(',').map((x) => `${r.kind}:${x}`) : [r.kind]));
}

async function expectRebuild(label, action, reason, kind = 'recalculate_global') {
  await waitIdle();
  const marker = await dbNow();
  const r = await action();
  const got = await rebuildsSince(marker);
  ok(got.includes(`${kind}:${reason}`), `${label} asks for a rebuild (${kind.replace('recalculate_', '')}: ${reason}) [${got.join(', ') || 'none'}]`);
  return r;
}

async function expectNoRebuild(label, action) {
  await waitIdle();
  const marker = await dbNow();
  const r = await action();
  await sleep(400);
  const got = await rebuildsSince(marker);
  ok(got.length === 0 && r.status < 300, `${label} asks for no rebuild (${r.status}) [${got.join(', ') || 'none'}]`);
  return r;
}

/** Verification back off, as the smoke found it (it refuses to start with it on). */
const verificationOff = () => api('POST', '/settings/email-verification', { body: { enabled: false } });

// ---- The checks ----

async function main() {
  const login = await ownerLogin();
  owner = login.token;
  ok(login.status === 200 && !!owner, `owner logs in (${login.status})`);
  if (!owner) return;
  await smtp.listen();
  const boxes = must(await api('GET', '/mailboxes'), 200, 'list mailboxes');
  box = boxes.find((m) => m.email === MAILBOX);
  badBox = boxes.find((m) => m.email === BAD_MAILBOX);
  if (!box || !badBox) throw new Error(`the smoke mailboxes ${MAILBOX} and ${BAD_MAILBOX} must be in MAILCRM_MAILBOXES`);
  for (const m of [box, badBox]) if (m.paused) must(await api('POST', `/mailboxes/${m.id}/unpause`), 200, 'unpause');
  savedStrategy = must(await api('GET', '/settings/scheduling-strategy'), 200, 'read the strategy').schedulingStrategy;
  savedVerification = must(await api('GET', '/settings/email-verification'), 200, 'read verification');
  if (savedVerification.enabled) throw new Error('Switch email verification off before this smoke: it checks what adding does with it off');
  if (!savedVerification.apiKeySet) {
    throw new Error(`Start the API with MAILCRM_MAILTESTER_API_KEY=${MAILTESTER_KEY} and MAILCRM_MAILTESTER_URL=http://127.0.0.1:9197/ninja (the Mailtester stand-in)`);
  }
  await waitIdle();

  await campaignDefaults();
  await addingLeads();
  await verifyAfterAdding();
  await csvImports();
  await leadRows();
  await personalizedCopy();
  await searchAndRemove();
  await exportCsv();
  await stats();
  await duplicate();
  await notStarted();
  await deletion();
  await previewAndTest();
  await rebuildTriggers();
}

async function campaignDefaults() {
  console.log('\nA new campaign');
  const r = await api('POST', '/campaigns', { body: { name: `Defaults ${run}` } });
  const c = r.json;
  if (c.id) created.push(c.id);
  ok(r.status === 201, `a campaign needs only a name (${r.status})`);
  ok(JSON.stringify(c.sendingDays) === '[0,1,2,3,4]' && c.sendingHoursStart === '09:00' && c.sendingHoursEnd === '17:00', 'it sends Monday to Friday, 09:00–17:00');
  ok(c.stopOnReply === true && c.trackOpens === false && c.trackClicks === false, 'stop on reply on, open and click tracking off');
  ok(c.addUnsubscribeHeader === true && c.addOneClickUnsubscribe === true && c.sendFirstAsText === false && c.sendAllAsText === false, 'both unsubscribe headers on, HTML allowed');
  ok(c.customSequenceMode === 'wait_for_all' && c.priority === 0 && c.paused === false && c.timezone === null, 'waits for all custom emails, priority 0, not paused, no time zone');
  ok(c.batchAuto === true, 'it plans its batches automatically (0064)');
  ok(c.publicId !== null && c.publicId !== undefined && c.stats?.enrolled === 0 && Array.isArray(c.mailboxIds), 'it has a public id, empty stats and a mailbox list');
  const refused = [
    ['no sending day', { sendingDays: [] }],
    ['an unknown time zone', { timezone: 'Mars/Olympus' }],
    ['a window that ends before it starts', { sendingHoursStart: '17:00', sendingHoursEnd: '09:00' }],
  ];
  for (const [what, extra] of refused) {
    const x = await api('POST', '/campaigns', { body: { name: `Refused ${run}`, ...extra } });
    if (x.status === 201) created.push(x.json.id);
    ok(x.status === 400, `${what} is refused (${x.status})`);
  }
  const half = await api('PATCH', `/campaigns/${c.id}`, { body: { sendingHoursEnd: '08:00' } });
  ok(half.status === 400, `…also when only the end is changed (${half.status})`);
}

async function addingLeads() {
  console.log('\nAdding leads by hand');
  A1 = await newCampaign('Add A');
  await newStep(A1.id, { subject: 'Hello {{name}}', body: 'Hi {{name}}' });
  B1 = await newCampaign('Add B');
  await newStep(B1.id, { subject: 'Hello', body: 'Hi' });

  const r = await add(A1.id, [
    { email: `  ${addr('Ann')}  `, name: ' Ann ', customData: { company: 'Acme' } },
    { email: addr('ANN') },
    { email: 'not-an-email' },
    { email: '' },
    { email: addr('bob'), name: 'Bob', status: 'Contacted', interest: 'interested', verificationStatus: 'valid' },
    { email: addr('cat'), status: 'bounced' },
  ]);
  const res = Object.fromEntries((r.json.results ?? []).map((x) => [x.email, x]));
  ok(
    r.status === 200 && r.json.added === 3 && r.json.duplicatesInBatch === 1 && r.json.errors === 2 && r.json.alreadyEnrolled === 0,
    `6 rows: 3 added, 1 repeated (the same address in other capitals), 2 bad (${r.status} ${JSON.stringify({ ...r.json, results: undefined })})`,
  );
  ok(res['not-an-email']?.status === 'error' && res['not-an-email'].detail === 'Invalid email' && res['']?.detail === 'Empty email', 'a malformed and an empty address are reported row by row');
  ok(['ann', 'bob', 'cat'].every((k) => res[addr(k)]?.status === 'added' && !!res[addr(k)].leadId), 'the others are added, each with its lead id');
  ok(
    r.json.queuedForScheduling === 0 && r.json.queued === 2 && r.json.verificationQueued === false,
    `adding plans nobody; sending their batch hands the two sendable leads to the planner, not the bounced one (${r.json.queuedForScheduling}, ${r.json.queued})`,
  );
  const ann = await leadOf(addr('ann'));
  ok(ann?.email === addr('ann') && ann.name === 'Ann' && same(ann.custom_data, { company: 'Acme' }), 'the address is stored trimmed and in lower case, the name trimmed');
  const bobE = await enrollmentOf(A1.id, addr('bob'));
  ok(bobE?.enrollment_status === 'contacted' && bobE.interest_status === 'interested' && (await leadOf(addr('bob'))).verification_status === 'valid', "a row's status, interest and verification are applied");
  ok((await enrollmentOf(A1.id, addr('cat')))?.enrollment_status === 'bounced', '…a bounced status too');

  must(await add(A1.id, [{ email: addr('dan') }]), 200, 'add dan');
  const skip = await add(B1.id, [{ email: addr('ann') }]);
  ok(
    skip.json.added === 0 && skip.json.alreadyEnrolled === 1 && skip.json.duplicateLeads?.[0] === addr('ann') && skip.json.results?.[0]?.status === 'already_enrolled',
    'with skip duplicates (the default) a lead in any campaign is skipped and listed',
  );
  const both = await add(
    B1.id,
    [
      { email: addr('ann'), name: 'Annie', customData: { company: 'Other', title: 'CEO' } },
      { email: addr('dan'), name: 'Dan', customData: { company: 'Dco' } },
    ],
    '?skipDuplicates=false',
  );
  ok(both.json.added === 2 && both.json.alreadyEnrolled === 0 && both.json.duplicateLeads?.length === 0, 'without it only this campaign counts: both are added');
  const ann2 = await leadOf(addr('ann'));
  const dan = await leadOf(addr('dan'));
  ok(ann2.name === 'Ann' && same(ann2.custom_data, { company: 'Acme' }), 'a lead that exists keeps its name and custom fields');
  ok(dan.name === 'Dan' && same(dan.custom_data, { company: 'Dco' }), '…which are filled in when it had none');
  const again = await add(B1.id, [{ email: addr('ann') }], '?skipDuplicates=false');
  ok(again.json.added === 0 && again.json.alreadyEnrolled === 1, 'a lead already in this campaign is not added twice');

  const mark = await expectRebuild(
    'Mark as replied',
    () => api('POST', '/leads/mark-replied', { body: { leadId: ann.id, campaignId: A1.id } }),
    'mark_replied',
    'recalculate_campaign',
  );
  ok(mark.status === 200 && mark.json.created === true, 'mark as replied records a reply');
  const mark2 = await api('POST', '/leads/mark-replied', { body: { leadId: ann.id, campaignId: A1.id } });
  ok(mark2.status === 200 && mark2.json.created === false, '…once');
  must(await api('DELETE', `/campaigns/${A1.id}/leads/${ann.id}`), 200, 'remove ann');
  const back = await add(A1.id, [{ email: addr('ann') }], '?skipDuplicates=false');
  ok(back.json.added === 1 && back.json.queued === 0, 'a lead who replied to this stop-on-reply campaign can be enrolled again, but is not planned');
  await waitIdle();
  ok((await slotsOf(A1.id, addr('ann'))) === 0 && (await slotsOf(A1.id, addr('bob'))) > 0, '…and gets no slots, while a lead who did not reply does');

  const pv = await add(A1.id, [{ email: addr('preview1') }, { email: addr('PREVIEW1') }, { email: 'bad' }], '?confirmOnly=true');
  const p = pv.json;
  const providerTotal = Object.values(p.providers ?? {}).reduce((a, b) => a + b, 0);
  ok(pv.status === 200 && p.preview === true && p.totalValid === 1 && providerTotal === 1, `confirm only reviews the list: 1 good address, its provider counted (${JSON.stringify(p.providers)})`);
  ok(p.totalFlagged === 2 && p.flagged?.invalidFormatCount === 1 && p.flagged.invalidFormat?.[0] === 'bad' && p.flagged.duplicatesInBatch === 1, '…the malformed one and the repeat flagged');
  ok(!(await leadOf(addr('preview1'))), '…and nothing is written');

  const v = await add(A1.id, [{ email: addr('ver1') }], '?verifyEmails=true');
  ok(
    v.json.added === 1 && v.json.verificationQueued === false && v.json.queued === 1 && (await leadOf(addr('ver1'))).verification_status === null,
    'verify after adding does nothing while verification is off: the lead is planned unverified',
  );
  const pend = await add(A1.id, [{ email: addr('pend1'), verificationStatus: 'pending' }]);
  ok(
    pend.json.added === 1 && pend.json.queued === 1 && (await leadOf(addr('pend1'))).verification_status === null,
    'a lead that arrives as pending goes back to unverified when nothing would check it',
  );
}

async function verifyAfterAdding() {
  console.log('\nEmail verification: the Mailtester key from env, and verify after adding (a stand-in for Mailtester)');
  mailtester = standInMailtester();
  await mailtester.listen();
  const view = must(await api('GET', '/settings/email-verification'), 200, 'read verification');
  ok(
    view.apiKeySet === true && view.keyVar === 'MAILCRM_MAILTESTER_API_KEY' && view.provider === 'mailtester' && !JSON.stringify(view).includes(MAILTESTER_KEY),
    `Settings shows that the env has a key and which variable holds it, never the key (${JSON.stringify(view)})`,
  );
  // The settings that came from Settings before 2026-12-11 are gone.
  const oldBody = await api('POST', '/settings/email-verification', { body: { enabled: true, provider: 'custom', customUrl: 'https://x.example/?e={email}' } });
  const typedKey = await api('POST', '/settings/email-verification/test', { body: { apiKey: 'typed-key' } });
  const custom = await api('POST', '/settings/email-verification/test-custom', { body: { url: 'https://x.example/?e={email}' } });
  ok(oldBody.status === 400 && typedKey.status === 400 && custom.status === 404, `a provider, a typed key or a custom API is refused (${oldBody.status}, ${typedKey.status}, ${custom.status})`);

  // Switching on tests the key first unless it already passed: start from "never tested".
  await q(`update mailcrm_setting set value = value - 'testedFp' where key = 'email_verification'`);
  await sleep(5500); // the API's settings cache
  mailtester.answers.set('test@gmail.com', {});
  const refusedOn = await api('POST', '/settings/email-verification', { body: { enabled: true } });
  ok(
    refusedOn.status === 400 && /connection test failed/i.test(errMsg(refusedOn)) && mailtester.asked.at(-1)?.email === 'test@gmail.com',
    `switching on runs the test, and an answer with no verdict keeps it off (${refusedOn.status} ${errMsg(refusedOn)})`,
  );
  ok((await api('GET', '/settings/email-verification')).json.enabled === false, '…so it stays off');
  // Verify all while it is off: the 409 names the route that switches it on, because the panel has no
  // screen for it since 2026-12-11 (it used to say "Settings → Features").
  const offVerify = await api('POST', `/campaigns/${A1.id}/leads/verify`);
  ok(
    offVerify.status === 409 &&
      offVerify.json?.error?.code === 'VERIFICATION_OFF' &&
      errMsg(offVerify).includes('POST /settings/email-verification with {"enabled": true}') &&
      !errMsg(offVerify).includes('Settings →'),
    `Verify all while it is off is a 409 naming the route that switches it on (${offVerify.status} ${errMsg(offVerify)})`,
  );
  mailtester.answers.delete('test@gmail.com');
  const asked = mailtester.asked.length;
  const on = await api('POST', '/settings/email-verification', { body: { enabled: true } });
  ok(
    on.status === 200 && on.json.enabled === true && on.json.connectionTested === true && mailtester.asked.length === asked + 1,
    `with a verdict it is switched on, tested (${on.status} ${errMsg(on)})`,
  );
  ok(mailtester.asked.at(-1)?.key === MAILTESTER_KEY, "Mailtester is asked with the env's key");
  const tested = await api('POST', '/settings/email-verification/test', { body: {} });
  ok(tested.status === 200 && tested.json.ok === true && tested.json.status === 'valid', `"Test connection" checks the env's key (${tested.status} ${JSON.stringify(tested.json)})`);

  const r = await addOnly(A1.id, [{ email: addr('good1') }, { email: addr('bad1') }], '?verifyEmails=true');
  ok(
    r.json.added === 2 && r.json.verificationQueued === true && r.json.queuedForScheduling === 0,
    'with it on, new leads are checked first instead of going straight to the planner',
  );
  // Their batch sent at once: a lead still being checked is not handed over (the check hands over the
  // valid one when it is done). The stand-in answers fast, so the valid one may already be checked.
  const sentNow = await releaseBatches(owner, A1.id);
  ok(sentNow <= 1, `sending their batch hands over at most the lead already checked valid, never the invalid one (${sentNow})`);
  const checked = await waitFor(
    async () =>
      (await leadOf(addr('good1'))).verification_status === 'valid' && (await leadOf(addr('bad1'))).verification_status === 'invalid' ? true : null,
    30_000,
    500,
  );
  ok(!!checked, 'the check runs in the background, through Mailtester: one valid, one invalid');
  ok(
    mailtester.asked.some((x) => x.email === addr('good1') && x.key === MAILTESTER_KEY) && mailtester.asked.some((x) => x.email === addr('bad1')),
    'each new lead was checked with Mailtester',
  );
  await waitIdle();
  ok((await slotsOf(A1.id, addr('good1'))) > 0 && (await slotsOf(A1.id, addr('bad1'))) === 0, 'the valid lead is then planned, the invalid one is not');
  const vs = must(await api('GET', `/campaigns/${A1.id}/leads/verification-status`), 200, 'verification status');
  ok(vs.statuses?.valid >= 2 && vs.statuses?.invalid === 1 && vs.running === false, `the campaign's verification counts (${JSON.stringify(vs.statuses)}, running ${vs.running})`);

  mailtester.answers.set(addr('good1'), { code: 'ko', message: 'Rejected' });
  const marker = await dbNow();
  const re = await api('POST', `/campaigns/${A1.id}/leads/verify?reverify=true`);
  ok(re.status === 200 && re.json.queued >= 2, `re-verify checks every lead of the campaign again (${re.json.queued})`);
  const flipped = await waitFor(async () => ((await leadOf(addr('good1'))).verification_status === 'invalid' ? true : null), 30_000, 500);
  ok(!!flipped, 'a changed answer is written');
  await waitIdle();
  ok((await slotsOf(A1.id, addr('good1'))) === 0, '…and the lead that turned invalid loses its planned emails');
  const note = await waitFor(
    async () => (await q(`select 1 from mailcrm_notification where event = 'lead.verification_changed' and created_at >= $1 limit 1`, [marker]))[0] ?? null,
    30_000,
    500,
  );
  ok(!!note, 'a changed result raises lead.verification_changed (seen as a notification)');
  const none = await api('POST', `/campaigns/${A1.id}/leads/verify`);
  ok(none.status === 200 && none.json.queued === 0 && none.json.needsReverify === true, 'verify all with nothing left unchecked offers a re-check instead');

  const off = await verificationOff();
  ok(off.status === 200 && off.json.enabled === false, `verification is switched off again (${off.status})`);
  await mailtester.close();
  mailtester = null;
  const refused = await api('POST', `/campaigns/${A1.id}/leads/verify`);
  ok(refused.status === 409, `verify all is refused while verification is off (${refused.status})`);
}

async function csvImports() {
  console.log('\nImporting a file');
  const C = await newCampaign('CSV');
  await newStep(C.id, { subject: 'Hi', body: 'Hello' });
  const file =
    '﻿' +
    [
      'EMAIL;name;STATUS;interest;email_verification_status;company;domain;Job Title',
      `  ${addr('C1').toUpperCase()}  ;Cee One;contacted;interested;valid;Acme %;acme.example;CTO`,
      `${addr('c2')};Cee Two;;;pending;Beta_Co;beta.example;`,
      `${addr('C1')};dup;;;;;;`,
      'no-at-sign;x;;;;;;',
      ';empty;;;;;;',
    ].join('\r\n');
  const r = await api('POST', `/campaigns/${C.id}/leads/import`, { csv: file });
  ok(
    r.status === 200 && r.json.added === 2 && r.json.duplicatesInBatch === 1 && r.json.errors === 2 && r.json.totalRows === 5 && r.json.alreadyEnrolled === 0,
    `a semicolon file with a byte-order mark: 2 added, 1 repeat, 2 bad rows of 5 (${r.status} ${JSON.stringify(r.json)})`,
  );
  const c1 = await leadOf(addr('c1'));
  const c1e = await enrollmentOf(C.id, addr('c1'));
  ok(
    c1?.name === 'Cee One' && c1e?.enrollment_status === 'contacted' && c1e.interest_status === 'interested' && c1.verification_status === 'valid',
    'the reserved columns are read whatever their capitals: name, status, interest, verification',
  );
  ok(same(c1?.custom_data, { company: 'Acme %', domain: 'acme.example', 'Job Title': 'CTO' }), `every other column is a custom field, named as in the header (${JSON.stringify(c1?.custom_data)})`);
  const c2 = await leadOf(addr('c2'));
  ok(c2?.verification_status === null && same(c2.custom_data, { company: 'Beta_Co', domain: 'beta.example' }), 'a pending lead goes back to unverified (verification is off); an empty cell is no field');
  const queuedC = await releaseBatches(owner, C.id);
  ok(r.json.queuedForScheduling === 0 && queuedC === 2 && r.json.verificationQueued === false, `both new leads go to the planner once their batch is sent (${queuedC})`);

  const tab = await api('POST', `/campaigns/${C.id}/leads/import`, { csv: `email\tname\tcompany\r\n${addr('t1')}\tTab One\tTabCo\r\n` });
  const t1 = await leadOf(addr('t1'));
  ok(tab.json.added === 1 && t1?.name === 'Tab One' && same(t1.custom_data, { company: 'TabCo' }), 'a tab-separated file is read too');

  const merge = await api('POST', `/campaigns/${B1.id}/leads/import`, { csv: `email,name,company,city\n${addr('c1')},New Name,NewCo,Pune\n` });
  const c1m = await leadOf(addr('c1'));
  ok(merge.json.alreadyEnrolled === 1 && merge.json.duplicateLeads?.[0] === addr('c1'), 'a lead in another campaign is skipped (skip duplicates is on by default)…');
  ok(
    c1m.name === 'Cee One' && same(c1m.custom_data, { company: 'NewCo', domain: 'acme.example', 'Job Title': 'CTO', city: 'Pune' }),
    `…but its custom fields are merged, the file's values winning; the name is kept (${JSON.stringify(c1m.custom_data)})`,
  );

  const lines = ['email,name'];
  for (let i = 0; i < 120; i++) lines.push(`broken-${i},x`);
  lines.push(`${addr('d1')},a`, `${addr('d2')},b`, `${addr('d3')},c`, `${addr('d1')},again`);
  const dry = await api('POST', `/campaigns/${C.id}/leads/import?confirmOnly=true`, { csv: lines.join('\n') });
  const f = dry.json.flagged ?? {};
  ok(
    dry.status === 200 && dry.json.preview === true && dry.json.totalValid === 3 && f.invalidFormatCount === 120 && f.invalidFormat?.length === 100 && f.duplicatesInBatch === 1,
    `a dry run lists the first 100 of 120 bad addresses, the repeat and the 3 good ones (${dry.status})`,
  );
  ok(!(await leadOf(addr('d1'))), '…and writes nothing');

  const noEmail = await api('POST', `/campaigns/${C.id}/leads/import`, { csv: 'name,company\nx,y\n' });
  ok(noEmail.status === 400 && /email/i.test(errMsg(noEmail)), `a file without an email column is refused (${noEmail.status}: ${errMsg(noEmail)})`);
  const empty = await api('POST', `/campaigns/${C.id}/leads/import`, { csv: '' });
  ok(empty.status === 400, `an empty upload is refused (${empty.status})`);
  let tooBig;
  try {
    tooBig = await api('POST', `/campaigns/${C.id}/leads/import`, { csv: Buffer.alloc(25 * 1024 * 1024 + 1024, 0x61) });
  } catch (err) {
    tooBig = { status: `no answer (${err.cause?.code ?? err.message})`, json: {} };
  }
  ok(tooBig.status === 413 && errCode(tooBig) === 'PAYLOAD_TOO_LARGE', `a file over 25 MB is refused with a 413 (${tooBig.status} ${errCode(tooBig)})`);

  // Two files left staged by earlier background imports: one from 49 hours ago, one from 47.
  const leftovers = await q(
    `insert into mailcrm_import_file (campaign_id, filename, size_bytes, data, created_at)
     values ($1, 'stale.csv', 1, 'x', now() - interval '49 hours'), ($1, 'recent.csv', 1, 'x', now() - interval '47 hours')
     returning id`,
    [A1.id],
  );
  const leftoverIds = leftovers.map((r) => r.id);
  const start = await api('POST', `/campaigns/${C.id}/leads/import/async?filename=async.csv`, { csv: `email,name\n${addr('a1')},A1\n${addr('a2')},A2\n${addr('a3')},A3\n` });
  const jobId = start.json.jobId;
  ok(start.status === 202 && /^\d+$/.test(String(jobId)) && start.json.status === 'queued' && start.json.rowOffset === 0, `a background import is queued (${start.status}, job ${jobId})`);
  const kept = (await q('select filename from mailcrm_import_file where id = any($1::uuid[])', [leftoverIds])).map((r) => r.filename);
  ok(kept.length === 1 && kept[0] === 'recent.csv', `starting one deletes files staged more than 48 hours ago (left: ${kept.join(', ') || 'none'})`);
  await q('delete from mailcrm_import_file where id = any($1::uuid[])', [leftoverIds]);
  const [job] = await q('select kind, max_attempts from mailcrm_job where id = $1', [jobId]);
  ok(job?.kind === 'csv_import' && job.max_attempts === 5, 'as a durable job with 5 attempts');
  const poll = async (id) =>
    waitFor(
      async () => {
        const s = await api('GET', `/campaigns/${C.id}/leads/import/${id}`);
        return s.json.status === 'completed' || s.json.status === 'failed' ? s.json : null;
      },
      60_000,
      1000,
    );
  const done = await poll(jobId);
  ok(done?.status === 'completed' && done.added === 3 && done.totalRows === 3 && done.rowOffset === 3, `…which finishes (${JSON.stringify(done)})`);
  const [{ n: staged }] = await q('select count(*)::int as n from mailcrm_import_file where campaign_id = $1', [C.id]);
  ok(staged === 0, 'the staged file is deleted once it is done');
  const uuidId = await api('GET', `/campaigns/${C.id}/leads/import/11111111-1111-4111-8111-111111111111`);
  ok(uuidId.status === 400, `a job id that is not a number is refused (${uuidId.status})`);
  const elsewhere = await api('GET', `/campaigns/${A1.id}/leads/import/${jobId}`);
  ok(elsewhere.status === 404, `another campaign's import is not found (${elsewhere.status})`);
  const asyncNoEmail = await api('POST', `/campaigns/${C.id}/leads/import/async`, { csv: 'name\nx\n' });
  ok(asyncNoEmail.status === 400, `a background import of a file without an email column is refused at once (${asyncNoEmail.status})`);

  // An import that stopped after its first two rows, as a job left behind by a restart.
  const resumeCsv = Buffer.from(['email,name', ...[1, 2, 3, 4, 5].map((i) => `${addr(`rs${i}`)},R${i}`)].join('\n') + '\n');
  const [file5] = await q(
    `insert into mailcrm_import_file (campaign_id, filename, size_bytes, data) values ($1, 'resume.csv', $2, $3) returning id`,
    [C.id, resumeCsv.length, resumeCsv],
  );
  const payload = { campaignId: C.id, fileId: file5.id, skipDuplicates: true, verifyEmails: false, rowOffset: 2, added: 2, alreadyEnrolled: 0, duplicatesInBatch: 0, errors: 0, duplicateLeads: [] };
  const [rj] = await q(`insert into mailcrm_job (kind, payload, max_attempts) values ('csv_import', $1::jsonb, 5) returning id`, [JSON.stringify(payload)]);
  const resumed = await poll(rj.id);
  ok(resumed?.status === 'completed' && resumed.added === 5 && resumed.rowOffset === 5, `an import that stopped after 2 rows carries on from row 3 (${JSON.stringify(resumed)})`);
  const enrolled = await q(
    `select lower(l.email) as email from mailcrm_campaign_lead cl join mailcrm_lead l on l.id = cl.lead_id where cl.campaign_id = $1 and l.email like $2`,
    [C.id, `${tag}-rs%`],
  );
  ok(names(enrolled) === 'rs3,rs4,rs5', `…so only rows 3 to 5 are enrolled (${names(enrolled)})`);
}

async function leadRows() {
  console.log('\nThe rows of the Leads tab');
  const R = await newCampaign('Rows');
  await newStep(R.id, { subject: 'One', body: 'First' });
  await newStep(R.id, { subject: '', body: 'Second', waitDays: 2 });
  must(await add(R.id, ['w1', 'w2', 'w3'].map((k) => ({ email: addr(k), name: k.toUpperCase() }))), 200, 'add row leads');
  await waitIdle();
  await q(`update mailcrm_lead set mx_provider = 'Google Workspace' where email = $1`, [addr('w1')]);
  await logSend(R.id, addr('w2'), 0, { opened: true, clicked: true, mailboxId: badBox.id });
  await logSend(R.id, addr('w3'), 0);
  await logSend(R.id, addr('w3'), 1, { opened: true });
  must(await api('POST', '/leads/mark-replied', { body: { leadId: (await leadOf(addr('w3'))).id, campaignId: R.id } }), 200, 'mark w3 replied');
  const list = byEmail(await rows(R.id));
  const [w1, w2, w3] = ['w1', 'w2', 'w3'].map((k) => list[addr(k)]);
  ok(w1?.stage === 'step' && w1.stageStep === 1 && !w1.opened && !w1.clicked && !w1.replied, 'a lead with nothing sent yet is at step 1');
  ok(w1?.provider === 'Google Workspace' && w1.fromMailboxEmail === MAILBOX, `…with its mail provider, and the mailbox of its next planned email (${w1?.fromMailboxEmail})`);
  ok(w2?.stage === 'step' && w2.stageStep === 2 && w2.opened && w2.clicked && !w2.replied, 'after the first email: step 2, opened and clicked');
  ok(w2?.fromMailboxEmail === BAD_MAILBOX, `…shown with the mailbox it went from (${w2?.fromMailboxEmail})`);
  ok(!!w2?.interactions?.some((i) => i.kind === 'sent' && i.stepPosition === 0 && i.campaignId === R.id), 'its timeline has that email');
  ok(w3?.stage === 'complete' && w3.stageStep === null && w3.replied === true && w3.opened === true, 'every step sent: complete; replied');
  ok(w3?.interactions?.filter((i) => i.kind === 'sent').length === 2 && w3.interactions.some((i) => i.kind === 'reply_marker'), '…both emails and the reply in its timeline');
  ok(
    [w1, w2, w3].every((x) => x && x.needsCustomEmail === false && Array.isArray(x.personalized) && x.personalized.length === 0 && x.leadId && x.campaignLeadId && x.enrolledAt),
    'no personalized steps, so nothing to write; the ids and the enrolment date are there',
  );
  const E = await newCampaign('No steps');
  must(await add(E.id, [{ email: addr('w4') }]), 200, 'add to a campaign without steps');
  const e = (await rows(E.id))[0];
  ok(e?.stage === 'none' && e.stageStep === null, 'in a campaign without steps there is no stage');

  const p1 = must(await api('GET', `/campaigns/${R.id}/leads/page?pageSize=2`), 200, 'page 1');
  const p2 = must(await api('GET', `/campaigns/${R.id}/leads/page?pageSize=2&page=2`), 200, 'page 2');
  ok(p1.items?.length === 2 && p1.total === 3 && p1.hasMore === true && p2.items?.length === 1 && p2.hasMore === false, 'the paged list: 2 and then 1 of 3');
  ok(
    names(await rows(R.id, '?opened=yes')) === 'w2,w3' && names(await rows(R.id, '?clicked=no')) === 'w1,w3' && names(await rows(R.id, '?replied=yes')) === 'w3',
    'the opened, clicked and replied filters',
  );
}

async function personalizedCopy() {
  console.log('\nPersonalized steps');
  const P = await newCampaign('Personal wait');
  const p0 = await newStep(P.id, { sequenceType: 'personalized', fallbackSubject: 'For you', fallbackBody: '<p>Written for everyone</p>', isHtml: true });
  await newStep(P.id, { subject: '', body: 'Following up', waitDays: 1 });
  const p2 = await newStep(P.id, { sequenceType: 'personalized', waitDays: 1 });
  const keys = ['pl1', 'pl2', 'pl3', 'pl4'];
  const r = await add(P.id, keys.map((k) => ({ email: addr(k) })));
  ok(r.json.added === 4 && r.json.queued === 0, 'leads added to a campaign with personalized steps are not planned yet, even with their batch sent');
  const st = async (k) => (await enrollmentOf(P.id, addr(k)))?.enrollment_status;
  ok((await st('pl1')) === 'needs_custom_email', 'they wait for their custom emails');
  const id = Object.fromEntries(await Promise.all(keys.map(async (k) => [k, (await leadOf(addr(k))).id])));
  const write = (k, step, body) => api('PATCH', `/campaigns/${P.id}/leads/${id[k]}/custom-email/${step.id}`, { body });
  let list = byEmail(await rows(P.id));
  ok(
    list[addr('pl1')]?.needsCustomEmail === true && list[addr('pl1')].personalized?.map((s) => `${s.stepPosition}:${s.written}`).join(' ') === '0:false 2:false',
    'the row lists both personalized steps, neither written',
  );
  const w1 = await write('pl1', p0, { subject: 'Just for pl1', body: '<p>Hello pl1</p>', isHtml: true });
  ok(
    w1.status === 200 && w1.json.leadTransitionedToActive === false && w1.json.subject === 'Just for pl1' && (await st('pl1')) === 'needs_custom_email',
    'wait for all: one of two written, the lead still waits',
  );
  list = byEmail(await rows(P.id));
  const one = list[addr('pl1')]?.personalized?.[0];
  ok(one?.written === true && one.subject === 'Just for pl1' && one.body === '<p>Hello pl1</p>' && list[addr('pl1')].needsCustomEmail === true, 'the row shows what was written');
  const w2 = await expectRebuild('Writing the last custom email', () => write('pl1', p2, { body: '<p>Again pl1</p>' }), 'custom_email_written', 'recalculate_campaign');
  ok(w2.json.leadTransitionedToActive === true && (await st('pl1')) === 'active', 'both written: the lead is released');

  await logSend(P.id, addr('pl2'), 2);
  list = byEmail(await rows(P.id));
  const sent2 = list[addr('pl2')]?.personalized?.find((s) => s.stepPosition === 2);
  ok(sent2?.alreadySent === true && sent2.written === true, 'a step already sent counts as written');
  must(await write('pl2', p0, { subject: 'pl2', body: 'pl2' }), 200, 'write pl2');
  ok((await st('pl2')) === 'contacted', 'a lead released after it was already emailed goes back to contacted, not active');
  must(await api('PATCH', `/campaigns/${P.id}/leads/${id.pl3}`, { body: { status: 'bounced' } }), 200, 'bounce pl3');
  const term = await write('pl3', p0, { subject: 'x', body: 'x' });
  ok(term.status === 400 && /'bounced'/.test(errMsg(term)), `a lead that bounced needs no custom email (${term.status}: ${errMsg(term)})`);
  list = byEmail(await rows(P.id));
  ok(list[addr('pl3')]?.needsCustomEmail === false, '…and its row does not ask for one');

  const noBody = await api('POST', `/campaigns/${P.id}/steps/${p2.id}/use-fallback`, { body: {} });
  ok(noBody.status === 400, `using the fallback for the rest needs a fallback body (${noBody.status})`);
  must(await api('PATCH', `/campaigns/${P.id}/steps/${p2.id}`, { body: { fallbackBody: '<p>Third, for everyone</p>' } }), 200, 'add a fallback body');
  const fb2 = await api('POST', `/campaigns/${P.id}/steps/${p2.id}/use-fallback`, { body: {} });
  ok(fb2.status === 200 && fb2.json.applied === 1 && (await st('pl4')) === 'needs_custom_email', `the fallback goes to the one lead still waiting for that step, who still needs the first (${fb2.json.applied})`);
  const fb0 = await expectRebuild('Using the fallback for the rest', () => api('POST', `/campaigns/${P.id}/steps/${p0.id}/use-fallback`, { body: {} }), 'custom_email_fallback', 'recalculate_campaign');
  ok(fb0.json.applied === 1 && (await st('pl4')) === 'active', '…and with the first one too, that lead is released');

  const Q = await newCampaign('Personal asap', { customSequenceMode: 'asap' });
  const q0 = await newStep(Q.id, { sequenceType: 'personalized', fallbackBody: '<p>Hi</p>' });
  await newStep(Q.id, { subject: '', body: 'Next', waitDays: 1 });
  const qa = await add(Q.id, [{ email: addr('ql1') }]);
  ok(qa.json.added === 1 && (await enrollmentOf(Q.id, addr('ql1')))?.enrollment_status === 'active', 'in ASAP mode a new lead is active at once');
  const ql1 = (await leadOf(addr('ql1'))).id;
  const qw = await expectRebuild(
    'ASAP: writing a custom email',
    () => api('PATCH', `/campaigns/${Q.id}/leads/${ql1}/custom-email/${q0.id}`, { body: { subject: 'Q', body: 'Q' } }),
    'custom_email_written',
    'recalculate_campaign',
  );
  ok(qw.status === 200 && qw.json.leadTransitionedToActive === false, '…for a lead that was already active');
  await expectRebuild(
    'ASAP: writing it again',
    () => api('PATCH', `/campaigns/${Q.id}/leads/${ql1}/custom-email/${q0.id}`, { body: { subject: 'Q2', body: 'Q2' } }),
    'custom_email_written',
    'recalculate_campaign',
  );
  const noSubject = await api('POST', `/campaigns/${Q.id}/steps/${q0.id}/use-fallback`, { body: {} });
  ok(noSubject.status === 400 && /subject/i.test(errMsg(noSubject)), `the first email's fallback needs a subject before it is used for everyone (${noSubject.status})`);
  must(await add(Q.id, [{ email: addr('ql2') }]), 200, 'add ql2');
  await expectRebuild('Switching to wait for all', () => api('PATCH', `/campaigns/${Q.id}`, { body: { customSequenceMode: 'wait_for_all' } }), 'campaign_sequence_mode');
  ok(
    (await enrollmentOf(Q.id, addr('ql2'))).enrollment_status === 'needs_custom_email' && (await enrollmentOf(Q.id, addr('ql1'))).enrollment_status === 'active',
    '…holds the lead without its custom email, not the one who has it',
  );
  must(await api('PATCH', `/campaigns/${Q.id}`, { body: { customSequenceMode: 'asap' } }), 200, 'back to asap');
  ok((await enrollmentOf(Q.id, addr('ql2'))).enrollment_status === 'active', 'and back in ASAP mode it is released');

  const V = await newCampaign('Variants');
  const v0 = await newStep(V.id, { subject: 'A', body: 'Body A' });
  const variant = must(await api('POST', `/campaigns/${V.id}/steps/${v0.id}/variants`, { body: { label: 'B', subject: 'B', body: 'Body B' } }), 201, 'create variant');
  must(await api('PATCH', `/campaigns/${V.id}/steps/${v0.id}`, { body: { sequenceType: 'personalized' } }), 200, 'make the step personalized');
  const vc = await api('POST', `/campaigns/${V.id}/steps/${v0.id}/variants`, { body: { body: 'C' } });
  const vu = await api('PATCH', `/campaigns/${V.id}/steps/${v0.id}/variants/${variant.id}`, { body: { body: 'B2' } });
  const vd = await api('DELETE', `/campaigns/${V.id}/steps/${v0.id}/variants/${variant.id}`);
  ok(
    [vc, vu, vd].every((x) => x.status === 400 && /not supported for personalized/.test(errMsg(x))),
    `adding, editing and deleting A/B variants of a personalized step are refused (${[vc, vu, vd].map((x) => x.status).join(', ')})`,
  );
  const vl = must(await api('GET', `/campaigns/${V.id}/steps/${v0.id}/variants`), 200, 'list variants');
  const vs = must(await api('GET', `/campaigns/${V.id}/steps`), 200, 'list steps');
  ok(Array.isArray(vl) && vl.length === 0 && vs[0]?.variants?.length === 0, '…and none are listed for it');
}

async function searchAndRemove() {
  console.log('\nSearch and bulk remove');
  const S = await newCampaign('Search');
  await newStep(S.id, { subject: 'S', body: 'S' });
  must(
    await add(S.id, [
      { email: addr('alpha'), name: 'Zed Alpha', customData: { company: 'Acme 100%', domain: 'acme.example' } },
      { email: addr('beta'), name: 'Yan Beta', customData: { company: 'Beta_Works', domain: 'beta.example' } },
      { email: addr('gamma'), name: 'Xi', customData: { company: 'Gamma', domain: 'gamma.example' } },
      { email: addr('delta'), interest: 'interested' },
    ]),
    200,
    'add search leads',
  );
  const find = async (term) => names(await rows(S.id, `?q=${encodeURIComponent(term)}`));
  ok((await find('zed')) === 'alpha', 'search finds a name, whatever the capitals');
  ok((await find(addr('gamma'))) === 'gamma', '…an address');
  ok((await find('beta_w')) === 'beta' && (await find('ACME 100')) === 'alpha', '…a company');
  ok((await find('gamma.example')) === 'gamma', '…a domain');
  const pct = await find('%');
  const und = await find('_');
  ok(pct === 'alpha' && und === 'beta', `"%" and "_" are matched as typed, not as wildcards (${pct} / ${und})`);

  const id = Object.fromEntries(await Promise.all(['alpha', 'beta', 'gamma', 'delta'].map(async (k) => [k, (await leadOf(addr(k))).id])));
  const r1 = await expectRebuild('Removing leads from a campaign', () => api('POST', `/campaigns/${S.id}/leads/bulk-remove`, { body: { leadIds: [id.gamma] } }), 'leads_removed');
  ok(r1.json.removed === 1 && (await find('')) === 'alpha,beta,delta', 'bulk remove by id takes out that lead');
  const r2 = await api('POST', `/campaigns/${S.id}/leads/bulk-remove`, { body: { allSelected: true, filters: { interest: 'unset' }, excludedIds: [id.alpha] } });
  ok(r2.json.removed === 1 && (await find('')) === 'alpha,delta', 'select all with a filter and an exclusion takes out only what matches');
  const [kept] = await q('select count(*)::int as n from mailcrm_lead where id = any($1::uuid[])', [[id.beta, id.gamma]]);
  const [slots] = await q(
    'select count(*)::int as n from mailcrm_queue_slot s join mailcrm_campaign_lead cl on cl.id = s.campaign_lead_id where s.campaign_id = $1 and cl.lead_id = any($2::uuid[])',
    [S.id, [id.beta, id.gamma]],
  );
  ok(kept.n === 2 && slots.n === 0, 'the leads themselves stay; their planned emails in this campaign go');
}

async function exportCsv() {
  console.log('\nExport');
  const name = `Exp/ört ${run} – a long campaign name`;
  const X = must(await api('POST', '/campaigns', { body: { name, mailboxIds: [box.id], sendingDays: [FAR_DAY], timezone: 'UTC', batchAuto: false } }), 201, 'create the export campaign');
  created.push(X.id);
  await newStep(X.id, { subject: 'X', body: 'X' });
  must(
    await add(X.id, [
      { email: addr('ex1'), name: 'Eve, Jr.', customData: { zeta: 'z', alpha: 'a "quoted"' } },
      { email: addr('ex2'), customData: { beta: 'b' } },
    ]),
    200,
    'add export leads',
  );
  await logSend(X.id, addr('ex1'), 0, { opened: true });
  must(await api('POST', '/leads/mark-replied', { body: { leadId: (await leadOf(addr('ex2'))).id, campaignId: X.id } }), 200, 'mark ex2 replied');
  const res = await api('GET', `/campaigns/${X.id}/leads/export`, { raw: true });
  const lines = res.text.trim().split('\r\n');
  ok(res.status === 200 && /text\/csv/.test(res.headers.get('content-type') ?? ''), `the export is a CSV (${res.status})`);
  const safe = name.replace(/ /g, '_').replace(/\//g, '_').slice(0, 30).replace(/[^\w.-]/g, '_');
  ok(res.headers.get('content-disposition') === `attachment; filename="leads_${safe}.csv"`, `named leads_ and the first 30 characters, made safe (${res.headers.get('content-disposition')})`);
  ok(lines[0] === 'email,name,status,interest,email_verification_status,opened,clicked,replied,alpha,beta,zeta', `the columns, then the custom fields in order (${lines[0]})`);
  const row = (k) => lines.find((l) => l.startsWith(addr(k)));
  ok(row('ex1') === `${addr('ex1')},"Eve, Jr.",active,,,1,0,0,"a ""quoted""",,z`, `a row, quoted where needed (${row('ex1')})`);
  ok(row('ex2') === `${addr('ex2')},,contacted,,,0,0,1,,b,`, `replied is 1 (${row('ex2')})`);
  const filtered = (await api('GET', `/campaigns/${X.id}/leads/export?replied=yes`, { raw: true })).text.trim().split('\r\n');
  ok(filtered.length === 2 && filtered[1].startsWith(addr('ex2')) && filtered[0].endsWith('replied,beta'), `the filters apply: only the replied lead and its custom fields (${filtered[0]})`);
}

async function stats() {
  console.log('\nCampaign stats');
  const T = await newCampaign('Stats', { stopOnReply: false, customSequenceMode: 'asap' });
  await newStep(T.id, { subject: 'T', body: 'T' });
  await newStep(T.id, { sequenceType: 'personalized', fallbackSubject: 'F', fallbackBody: 'F', waitDays: 1 });
  const keys = ['st1', 'st2', 'st3', 'st4', 'st5', 'st6', 'st7'];
  must(await add(T.id, keys.map((k) => ({ email: addr(k) }))), 200, 'add stats leads');
  const id = Object.fromEntries(await Promise.all(keys.map(async (k) => [k, (await leadOf(addr(k))).id])));
  const patch = async (k, body) => must(await api('PATCH', `/campaigns/${T.id}/leads/${id[k]}`, { body }), 200, `patch ${k}`);
  await patch('st3', { status: 'bounced' });
  await patch('st4', { status: 'unsubscribed' });
  await patch('st5', { status: 'needs_custom_email' });
  await patch('st6', { sendingPaused: true });
  await logSend(T.id, addr('st1'), 0, { opened: true, clicked: true });
  await logSend(T.id, addr('st2'), 0, { opened: true });
  await logSend(T.id, addr('st3'), 0);
  await logSend(T.id, addr('st4'), 0);
  for (const k of ['st1', 'st2', 'st6']) must(await api('POST', '/leads/mark-replied', { body: { leadId: id[k], campaignId: T.id } }), 200, `mark ${k} replied`);
  await patch('st2', { interest: 'out_of_office' });
  await patch('st6', { interest: 'auto_reply' });
  await waitIdle();
  const s = must(await api('GET', `/campaigns/${T.id}`), 200, 'get the stats campaign').stats;
  ok(s.enrolled === 7 && s.totalLeads === 2, `7 enrolled, 2 sendable: one who replied still is, as this campaign carries on after replies (${s.enrolled}, ${s.totalLeads})`);
  ok(s.emailsSent === 4 && s.openRate === 0.5 && s.clickRate === 0.25, `4 sent; the open and click rates are fractions of sent (${s.openRate}, ${s.clickRate})`);
  ok(s.replies === 1, `replies leave out out-of-office and automatic replies (${s.replies})`);
  ok(s.sequences === 2 && s.personalizedSteps === 1 && s.bounced === 1 && s.unsubscribed === 1 && s.needsCustomEmail === 1, 'steps, personalized steps, bounced, unsubscribed, waiting for custom email');
  const [planned] = await q(
    'select count(*)::int as n from mailcrm_queue_slot s join mailcrm_campaign_lead cl on cl.id = s.campaign_lead_id where s.campaign_id = $1 and cl.lead_id = any($2::uuid[])',
    [T.id, [id.st1, id.st7]],
  );
  ok(s.scheduled === planned.n && s.scheduled > 0, `scheduled counts the planned emails of sendable leads (${s.scheduled})`);
  const listed = must(await api('GET', `/campaigns?search=${encodeURIComponent(`Stats ${run}`)}`), 200, 'search campaigns');
  const fromList = (Array.isArray(listed) ? listed : listed.items ?? []).find((c) => c.id === T.id);
  ok(JSON.stringify(fromList?.stats) === JSON.stringify(s), 'the campaign list shows the same stats');
}

/**
 * Owner, 2026-12-11: the panel creates a campaign paused ("Not started"), and Start is
 * `paused: false`. Since batches (0060, owner 2026-12-14), a lead waits for its batch: nothing is
 * queued before Start, not even a batch whose time has come; Start sends every batch already due; a
 * lead added after Start waits for its batch's time or "Send now".
 */
async function notStarted() {
  console.log('\nNot started, then Start');
  const N = await newCampaign('NotStarted', { paused: true });
  await newStep(N.id, { subject: 'N1 {{name}}', body: '<p>N1</p>', isHtml: true });
  must(await addOnly(N.id, [{ email: addr('ns1'), name: 'Before' }]), 200, 'add a lead before Start');
  await waitIdle();
  ok((await slotsOf(N.id, addr('ns1'))) === 0, 'a lead added before Start gets no queue slot');
  const before = must(await api('GET', `/campaigns/${N.id}`), 200, 'read the campaign');
  ok(
    before.paused === true && before.stats.emailsSent === 0 && before.stats.scheduled === 0 && before.stats.enrolled === 1,
    'it is paused with its lead, nothing sent and nothing scheduled: the panel reads "Not started"',
  );
  const pick = (list) => list.find((x) => x.id === N.id);
  const opts = must(await api('GET', `/campaigns/options?search=${encodeURIComponent(`NotStarted ${run}`)}`), 200, 'the campaign picker');
  ok(pick(opts)?.paused === true && pick(opts)?.notStarted === true, 'the picker says it has not started');

  const nb = await batchesOf(N.id);
  ok(nb.campaignState === 'not_started' && nb.batches.length === 1 && nb.batches[0].status === 'paused', `its lead is in Batch 1, waiting for Start (${nb.campaignState}, ${nb.batches[0]?.status})`);
  const early = await api('POST', `/campaigns/${N.id}/batches/${nb.batches[0].id}/send`);
  ok(early.status === 409 && errCode(early) === 'CAMPAIGN_NOT_RUNNING', `Send now before Start is refused (${early.status} ${errCode(early)})`);
  // Batch 1's time comes while the campaign has not started: it waits.
  const past = new Date(Date.now() - 5 * 60_000);
  const due = { date: past.toISOString().slice(0, 10), time: past.toISOString().slice(11, 16) };
  must(await api('PATCH', `/campaigns/${N.id}/batches/${nb.batches[0].id}`, { body: due }), 200, 'give Batch 1 a time just gone');
  await sleep(1500);
  await waitIdle();
  ok((await slotsOf(N.id, addr('ns1'))) === 0 && !(await batchesOf(N.id)).batches[0].releasedAt, 'a batch whose time has come waits while the campaign has not started');

  await expectRebuild('Start (paused: false)', () => api('PATCH', `/campaigns/${N.id}`, { body: { paused: false } }), 'campaign_resumed');
  const released = await waitFor(async () => ((await batchesOf(N.id)).batches[0].releasedBy === 'time' ? true : null), 30_000, 500);
  await waitIdle();
  ok(!!released && (await slotsOf(N.id, addr('ns1'))) === 1, 'Start sends the batch whose time came, and queues its lead');
  must(await addOnly(N.id, [{ email: addr('ns2'), name: 'After' }]), 200, 'add a lead after Start');
  await waitIdle();
  const nb2 = await batchesOf(N.id);
  ok(
    (await slotsOf(N.id, addr('ns2'))) === 0 && nb2.batches.length === 2 && nb2.batches[1].status === 'scheduled' && nb2.batches[1].scheduledAt > new Date().toISOString(),
    `a lead added after Start waits in a new batch with a time to come (${nb2.batches[1]?.status} ${nb2.batches[1]?.date} ${nb2.batches[1]?.time})`,
  );
  const sent = must(await api('POST', `/campaigns/${N.id}/batches/${nb2.batches[1].id}/send`), 200, 'Send now on Batch 2');
  await waitIdle();
  ok(sent.queued === 1 && (await slotsOf(N.id, addr('ns2'))) === 1, '…and Send now queues it');

  // Paused after it has sent: Paused, not "Not started".
  await logSend(N.id, addr('ns1'), 0);
  must(await api('PATCH', `/campaigns/${N.id}`, { body: { paused: true } }), 200, 'pause it');
  await waitIdle();
  const paused = must(await api('GET', `/campaigns/options?search=${encodeURIComponent(`NotStarted ${run}`)}`), 200, 'the picker again');
  ok(pick(paused)?.paused === true && pick(paused)?.notStarted === false, 'paused after an email went out, it is Paused, not "Not started"');
  ok((await slotsOf(N.id, addr('ns2'))) === 0, '…and its queue is cleared');
  ok((await batchesOf(N.id)).campaignState === 'paused', '…and its batches say Paused');
}

async function duplicate() {
  console.log('\nDuplicate');
  const D = await newCampaign('Dup', {
    mailboxIds: [box.id, badBox.id],
    stopOnReply: false,
    trackOpens: true,
    trackClicks: true,
    sendFirstAsText: true,
    addOneClickUnsubscribe: false,
    customSequenceMode: 'asap',
    timezone: 'Asia/Kolkata',
    sendingHoursStart: '08:30',
    sendingHoursEnd: '18:15',
    priority: 7,
    paused: true,
  });
  const d0 = await newStep(D.id, { subject: 'D1 {{name}}', body: '<p>D1</p>', isHtml: true, previewText: 'pre' });
  must(await api('POST', `/campaigns/${D.id}/steps/${d0.id}/variants`, { body: { label: 'B', body: 'variant' } }), 201, 'variant');
  await newStep(D.id, { sequenceType: 'personalized', fallbackSubject: 'FS', fallbackBody: 'FB', waitDays: 3 });
  must(await add(D.id, [{ email: addr('dup1') }]), 200, 'add a lead');
  const r = await api('POST', `/campaigns/${D.id}/duplicate`);
  const c = r.json;
  if (c.id) created.push(c.id);
  ok(r.status === 201 && c.name === `Dup ${run} (Copy)`, `the copy is called "<name> (Copy)" (${c.name})`);
  const settings = (x) =>
    JSON.stringify([
      x.sendingDays,
      x.sendingHoursStart,
      x.sendingHoursEnd,
      x.timezone,
      x.stopOnReply,
      x.trackOpens,
      x.trackClicks,
      x.addUnsubscribeHeader,
      x.addOneClickUnsubscribe,
      x.sendFirstAsText,
      x.sendAllAsText,
      x.customSequenceMode,
    ]);
  ok(settings(c) === settings(D), 'it has the same settings');
  ok(JSON.stringify(c.mailboxIds) === JSON.stringify([box.id, badBox.id]), '…and the same mailboxes, in order');
  // Owner, 2026-12-11: a copy is not started (paused, nothing sent), so leads added to it wait for Start.
  ok(c.priority === 0 && c.paused === true && c.stats?.emailsSent === 0 && c.stats?.enrolled === 0 && c.publicId !== D.publicId, 'but priority 0, not started (paused, nothing sent), no leads and its own public id');
  const copySteps = must(await api('GET', `/campaigns/${c.id}/steps`), 200, 'steps of the copy');
  const origSteps = must(await api('GET', `/campaigns/${D.id}/steps`), 200, 'steps of the original');
  const shape = (x) => JSON.stringify([x.position, x.subject, x.body, x.isHtml, x.previewText, x.waitDays, x.sequenceType, x.fallbackSubject, x.fallbackBody]);
  ok(copySteps.length === 2 && copySteps.map(shape).join() === origSteps.map(shape).join(), 'its steps are copied');
  ok(origSteps[0].variants.length === 1 && copySteps[0].variants.length === 0, 'their A/B variants are not');
  const long = await newCampaign('L'.repeat(188));
  const longCopy = await api('POST', `/campaigns/${long.id}/duplicate`);
  if (longCopy.json.id) created.push(longCopy.json.id);
  ok(longCopy.status === 201 && longCopy.json.name?.length === 200 && longCopy.json.name.endsWith(' (Co'), `a long name is cut at 200 characters (${longCopy.json.name?.length})`);
}

async function deletion() {
  console.log('\nDelete a campaign');
  const Z = await newCampaign('Delete me');
  await newStep(Z.id, { subject: 'Z', body: 'Z' });
  must(await add(Z.id, [{ email: addr('orphan') }, { email: addr('shared') }]), 200, 'add leads');
  must(await add(A1.id, [{ email: addr('shared') }], '?skipDuplicates=false'), 200, 'the shared lead is also in another campaign');
  const orphan = (await leadOf(addr('orphan'))).id;
  const shared = (await leadOf(addr('shared'))).id;
  await logSend(Z.id, addr('orphan'), 0);
  must(await api('POST', '/leads/mark-replied', { body: { leadId: orphan, campaignId: Z.id } }), 200, 'a reply');
  await q('insert into mailcrm_unsub_token (token, lead_id, campaign_id) values ($1, $2, $3), ($4, $5, $3)', [`smoke-${run}-u1`, orphan, Z.id, `smoke-${run}-u2`, shared]);
  await waitIdle();
  const [{ n: slotsBefore }] = await q('select count(*)::int as n from mailcrm_queue_slot where campaign_id = $1', [Z.id]);
  const del = await expectRebuild('Deleting a campaign with planned emails', () => api('DELETE', `/campaigns/${Z.id}`), 'campaign_deleted');
  created.splice(created.indexOf(Z.id), 1);
  ok(slotsBefore > 0 && del.status === 200 && del.json.removedLeads === 1, `delete says how many leads went with it (${del.json.removedLeads})`);
  const [left] = await q(
    `select (select count(*) from mailcrm_lead where id = $1)::int as orphan,
            (select count(*) from mailcrm_email_log where lead_id = $1)::int as logs,
            (select count(*) from mailcrm_lead_reply where lead_id = $1)::int as replies,
            (select count(*) from mailcrm_lead where id = $2)::int as shared,
            (select count(*) from mailcrm_campaign_lead where lead_id = $2)::int as shared_enrollments,
            (select count(*) from mailcrm_unsub_token where campaign_id = $3)::int as tokens`,
    [orphan, shared, Z.id],
  );
  ok(left.orphan === 0 && left.logs === 0 && left.replies === 0, 'the lead that was only in it is deleted, with its emails and replies');
  ok(left.shared === 1 && left.shared_enrollments === 1, 'a lead in another campaign stays there');
  ok(left.tokens === 0, 'its unsubscribe links are gone');
  const emptyOne = await newCampaign('Delete empty');
  await expectNoRebuild('Deleting a campaign with nothing planned', () => api('DELETE', `/campaigns/${emptyOne.id}`));
  created.splice(created.indexOf(emptyOne.id), 1);

  // Deletes beside the rebuilds they ask for. Each delete with planned emails asks for a rebuild,
  // which starts at once, so the deletes next to it cascade into slots that rebuild is rewriting.
  // Before the queue lock (queue/lock.ts) one of the two died with "deadlock detected": the delete
  // as a 500, or the rebuild, which then failed and was retried.
  const burst = [];
  for (let i = 0; i < 5; i++) {
    const c = await newCampaign(`Burst ${i}`);
    const s = await newStep(c.id, { subject: `Burst ${i}`, body: 'B' });
    must(await add(c.id, Array.from({ length: 15 }, (_, j) => ({ email: addr(`burst${i}-${j}`) }))), 200, 'add burst leads');
    burst.push({ id: c.id, step: s.id });
  }
  await waitIdle();
  for (const b of burst) b.leads = (await q('select lead_id from mailcrm_campaign_lead where campaign_id = $1 order by lead_id', [b.id])).map((r) => r.lead_id);
  const [{ n: burstSlots }] = await q('select count(*)::int as n from mailcrm_queue_slot where campaign_id = any($1::uuid[])', [burst.map((b) => b.id)]);
  const [b0, b1, b2, b3, b4] = burst;
  const calls = [
    ['DELETE', `/campaigns/${b0.id}`],
    ['DELETE', `/campaigns/${b1.id}`],
    ['POST', `/campaigns/${b2.id}/leads/bulk-remove`, { allSelected: true }],
    ...b3.leads.slice(0, 3).map((id) => ['DELETE', `/campaigns/${b3.id}/leads/${id}`]),
    ['DELETE', `/campaigns/${b3.id}/steps/${b3.step}`],
    ['DELETE', `/leads/${b4.leads[0]}`],
    ['POST', '/leads/bulk-delete', { leadIds: b4.leads.slice(1, 4) }],
  ];
  const marker = await dbNow();
  const answers = await Promise.all(calls.map(([method, path, body]) => api(method, path, { body })));
  for (const id of [b0.id, b1.id]) created.splice(created.indexOf(id), 1);
  const refused = answers.map((r, i) => (r.status === 200 ? null : `${calls[i][0]} ${calls[i][1]} → ${r.status} ${errMsg(r)}`)).filter(Boolean);
  ok(burstSlots > 0 && refused.length === 0, `${calls.length} deletes at once, beside the rebuilds they ask for, all succeed${refused.length ? `: ${refused.join('; ')}` : ''}`);
  await waitIdle();
  const failedRebuilds = await q(
    `select id, status, last_error from mailcrm_job
      where kind like 'recalculate%' and updated_at >= $1 and (status = 'failed' or last_error is not null)`,
    [marker],
  );
  ok(failedRebuilds.length === 0, `and none of those rebuilds failed${failedRebuilds.length ? `: ${failedRebuilds.map((j) => `${j.id} ${j.status} ${j.last_error}`).join('; ')}` : ''}`);
  const [after] = await q(
    `select (select count(*) from mailcrm_campaign where id = any($1::uuid[]))::int as campaigns,
            (select count(*) from mailcrm_campaign_lead where campaign_id = $2)::int as removed_left,
            (select count(*) from mailcrm_queue_slot where campaign_id = $3)::int as stepless_slots,
            (select count(*) from mailcrm_lead where id = any($4::uuid[]))::int as deleted_left`,
    [[b0.id, b1.id], b2.id, b3.id, b4.leads.slice(0, 4)],
  );
  ok(
    after.campaigns === 0 && after.removed_left === 0 && after.stepless_slots === 0 && after.deleted_left === 0,
    `each of them did its work (campaigns ${after.campaigns}, removed ${after.removed_left}, slots of a campaign without steps ${after.stepless_slots}, deleted leads ${after.deleted_left})`,
  );
}

async function previewAndTest() {
  console.log('\nPreview and test send');
  const PV = await newCampaign('Preview', { trackOpens: true, trackClicks: true });
  const s0 = await newStep(PV.id, {
    subject: 'Hi {{name}}',
    body: '<p>Hello {{name}} at {{company}}. <a href="https://example.com/x">Read</a></p>',
    isHtml: true,
    previewText: 'Pre {{name}}',
  });
  const v1 = must(
    await api('POST', `/campaigns/${PV.id}/steps/${s0.id}/variants`, { body: { label: 'B', subject: 'Variant {{name}}', body: '<p>Variant body</p>', isHtml: true } }),
    201,
    'variant',
  );
  const s1 = await newStep(PV.id, { sequenceType: 'personalized', fallbackSubject: 'Fallback subject', fallbackBody: '<p>Fallback for {{name}}</p>', isHtml: true, waitDays: 1 });
  must(await add(PV.id, [{ email: addr('pat'), name: 'Pat', customData: { company: 'PCo' } }, { email: addr('quinn'), name: 'Quinn' }]), 200, 'add preview leads');
  const pat = (await leadOf(addr('pat'))).id;
  const quinn = (await leadOf(addr('quinn'))).id;
  must(await api('PATCH', `/campaigns/${PV.id}/leads/${pat}/custom-email/${s1.id}`, { body: { subject: 'Own subject', body: '<p>Own body</p>', isHtml: true } }), 200, 'write for pat');
  const preview = async (body, stepId = s0.id) => must(await api('POST', `/campaigns/${PV.id}/preview`, { body: { stepId, ...body } }), 200, 'preview');

  const plain = await preview({});
  ok(plain.subject === 'Hi {{name}}' && plain.body.includes('Hello {{name}} at {{company}}') && plain.previewText === 'Pre {{name}}', 'without a lead the variables show as placeholders');
  ok(plain.body.includes('data-email-normalized="1"') && plain.isHtml === true && plain.stepPosition === 0 && plain.variantLabel === null, 'the HTML is normalized as it will be sent');
  ok(plain.body.includes('/o/preview') && plain.body.includes('/c/') && /placeholders/.test(plain.trackingNote ?? ''), 'with tracking on, the pixel and tracked links are put in, with a note that they are placeholders');
  const asLead = await preview({ leadId: pat });
  ok(asLead.subject === 'Hi Pat' && asLead.body.includes('Hello Pat at PCo') && asLead.previewText === 'Pre Pat', "as a lead: the lead's name and custom fields");
  const both = await preview({ leadId: pat, variantId: v1.id, subjectOverride: 'Unsaved', bodyOverride: '<p>Unsaved body</p>' });
  ok(both.subject === 'Variant Pat' && both.body.includes('Variant body') && !both.body.includes('Unsaved') && both.variantLabel === 'B', 'a chosen variant wins over unsaved edits');
  const edits = await preview({ leadId: pat, subjectOverride: 'Draft {{name}}', bodyOverride: 'Plain draft for {{name}}', isHtmlOverride: false });
  ok(edits.subject === 'Draft Pat' && edits.body === 'Plain draft for Pat' && edits.isHtml === false && edits.trackingNote === null, 'unsaved edits are previewed; plain text gets no tracking');
  const own = await preview({ leadId: pat }, s1.id);
  const fallback = await preview({ leadId: quinn }, s1.id);
  ok(
    own.subject === 'Own subject' && own.body.includes('Own body') && fallback.subject === 'Fallback subject' && fallback.body.includes('Fallback for Quinn'),
    "a personalized step: the lead's own copy, else the fallback",
  );
  must(await api('PATCH', `/campaigns/${PV.id}`, { body: { trackOpens: false, trackClicks: false } }), 200, 'tracking off');
  const untracked = await preview({});
  ok(!untracked.body.includes('/o/') && untracked.trackingNote === null, 'with tracking off: no pixel and no note');

  const [{ n: logsBefore }] = await q('select count(*)::int as n from mailcrm_email_log where campaign_id = $1', [PV.id]);
  const before = smtp.received.length;
  const st = await api('POST', `/campaigns/${PV.id}/send-test`, { body: { stepId: s0.id, leadId: pat, toEmail: addr('inbox') } });
  ok(st.status === 200 && st.json.ok === true && st.json.fromEmail === MAILBOX && st.json.toEmail === addr('inbox') && !!st.json.messageId, `a test email is sent (${st.status} ${errMsg(st)})`);
  const got = await waitFor(async () => smtp.received[before] ?? null, 10_000, 200);
  ok(!!got && got.from.startsWith(`<${MAILBOX}>`) && got.to[0] === `<${addr('inbox')}>`, `from the campaign's first mailbox to the address given (${got?.from} → ${got?.to})`);
  const subject = got && parseMail(got.data).headers.subject;
  ok(subject === '[TEST] Hi Pat', `its subject starts with [TEST] (${subject})`);
  const [{ n: logsAfter }] = await q('select count(*)::int as n from mailcrm_email_log where campaign_id = $1', [PV.id]);
  ok(logsAfter === logsBefore, 'it is not logged as a campaign email');
  const before2 = smtp.received.length;
  const blank = await api('POST', `/campaigns/${PV.id}/send-test`, { body: { stepId: s0.id, toEmail: addr('inbox'), subjectOverride: '' } });
  const got2 = await waitFor(async () => smtp.received[before2] ?? null, 10_000, 200);
  const subject2 = got2 && parseMail(got2.data).headers.subject;
  ok(blank.status === 200 && subject2 === '[TEST] (no subject)', `with no subject it says so (${subject2})`);

  const SB = await newCampaign('Bad sender first', { mailboxIds: [badBox.id, box.id] });
  const sb0 = await newStep(SB.id, { subject: 'x', body: 'x' });
  const bad = await api('POST', `/campaigns/${SB.id}/send-test`, { body: { stepId: sb0.id, toEmail: addr('inbox') } });
  ok(bad.status === 502 && errCode(bad) === 'SEND_FAILED', `the first mailbox is used even when it cannot send: 502 SEND_FAILED (${bad.status} ${errCode(bad)})`);
  const NM = await newCampaign('No mailbox', { mailboxIds: [] });
  const nm0 = await newStep(NM.id, { subject: 'x', body: 'x' });
  const none = await api('POST', `/campaigns/${NM.id}/send-test`, { body: { stepId: nm0.id, toEmail: addr('inbox') } });
  ok(none.status === 400, `a campaign without a mailbox cannot send a test (${none.status})`);
}

async function rebuildTriggers() {
  console.log('\nEdits that ask for a queue rebuild');
  const RC = await newCampaign('Rebuild');
  const rc0 = await newStep(RC.id, { subject: 'R1', body: 'R1' });
  const keys = ['rc1', 'rc2', 'rc3', 'rc4', 'rc5'];
  must(await add(RC.id, keys.map((k) => ({ email: addr(k) }))), 200, 'add rebuild leads');
  const EM = await newCampaign('Rebuild empty');
  const patchRC = (body) => () => api('PATCH', `/campaigns/${RC.id}`, { body });
  await expectRebuild('Changing the sending window', patchRC({ sendingHoursStart: '10:00' }), 'campaign_schedule');
  await expectRebuild('Changing the sending days', patchRC({ sendingDays: [FAR_DAY, (FAR_DAY + 1) % 7] }), 'campaign_schedule');
  await expectNoRebuild('Changing the days of a campaign without leads', () => api('PATCH', `/campaigns/${EM.id}`, { body: { sendingDays: [FAR_DAY, (FAR_DAY + 1) % 7] } }));
  await expectRebuild('Pausing', patchRC({ paused: true }), 'campaign_paused');
  await expectRebuild('Resuming', patchRC({ paused: false }), 'campaign_resumed');
  await expectNoRebuild('Saving "not paused" again', patchRC({ paused: false }));
  await expectRebuild('Setting the priority', patchRC({ priority: 3 }), 'campaign_priority');
  await expectRebuild('Changing the time zone', patchRC({ timezone: 'Asia/Kolkata' }), 'campaign_timezone');
  await expectRebuild('Changing the mailboxes', patchRC({ mailboxIds: [box.id, badBox.id] }), 'campaign_mailboxes');
  await expectRebuild('Changing the custom sequence mode', patchRC({ customSequenceMode: 'asap' }), 'campaign_sequence_mode');
  await expectNoRebuild('Renaming', patchRC({ name: `Rebuild renamed ${run}` }));
  const order = await expectRebuild('Reordering campaigns', () => api('POST', '/campaigns/reorder', { body: { campaignIds: [RC.id, EM.id] } }), 'campaign_reorder');
  const [rcNow, emNow] = await Promise.all([RC.id, EM.id].map(async (cid) => must(await api('GET', `/campaigns/${cid}`), 200, 'get')));
  ok(order.status === 200 && rcNow.priority === 0 && emNow.priority === 1, `reordering sets each priority to its place in the list (${rcNow.priority}, ${emNow.priority})`);

  const rc1 = await expectRebuild('Adding a step', () => api('POST', `/campaigns/${RC.id}/steps`, { body: { subject: '', body: 'R2', waitDays: 2 } }), 'step_created');
  await expectNoRebuild('Adding a step to a campaign without leads', () => api('POST', `/campaigns/${EM.id}/steps`, { body: { subject: 'E', body: 'E' } }));
  await expectRebuild("Changing a step's wait", () => api('PATCH', `/campaigns/${RC.id}/steps/${rc1.json.id}`, { body: { waitDays: 4 } }), 'step_updated');
  await expectNoRebuild("Changing a step's wording", () => api('PATCH', `/campaigns/${RC.id}/steps/${rc1.json.id}`, { body: { body: 'R2 edited' } }));
  await expectRebuild('Deleting a step', () => api('DELETE', `/campaigns/${RC.id}/steps/${rc0.id}`), 'step_deleted');
  const left = must(await api('GET', `/campaigns/${RC.id}/steps`), 200, 'steps');
  ok(left.length === 1 && left[0].id === rc1.json.id && left[0].position === 0, 'the steps after a deleted one move up');

  const id = Object.fromEntries(await Promise.all(keys.map(async (k) => [k, (await leadOf(addr(k))).id])));
  await expectRebuild("Editing a lead's enrolment", () => api('PATCH', `/campaigns/${RC.id}/leads/${id.rc1}`, { body: { interest: 'interested' } }), 'enrollment_patch');
  await expectRebuild('Changing the status of leads', () => api('POST', '/leads/bulk-status', { body: { leadIds: [id.rc2], enrollmentStatus: 'completed' } }), 'leads_status');
  await expectRebuild("Changing a lead's status everywhere", () => api('PATCH', `/leads/${id.rc3}`, { body: { enrollmentStatus: 'contacted' } }), 'lead_patch');
  await expectNoRebuild("Changing a lead's name", () => api('PATCH', `/leads/${id.rc3}`, { body: { name: 'Renamed' } }));
  await expectRebuild('Deleting a lead', () => api('DELETE', `/leads/${id.rc4}`), 'lead_deleted');
  await expectRebuild('Deleting leads', () => api('POST', '/leads/bulk-delete', { body: { leadIds: [id.rc5] } }), 'leads_deleted');
  const rec = await expectRebuild(
    'Recovering a lead with a new address',
    () => api('POST', '/leads/bulk-recover', { body: { items: [{ leadId: id.rc2, email: addr('rc2new') }], verifyEmail: false } }),
    'leads_recovered',
  );
  const rc2 = await enrollmentOf(RC.id, addr('rc2new'));
  ok(rec.json.recovered === 1 && rc2?.enrollment_status === 'active' && rc2.interest_status === null && rc2.sending_paused === false, `a recovered lead has its new address and is active again (${JSON.stringify(rec.json)})`);

  await waitIdle();
  const marker = await dbNow();
  const imp = await api('POST', `/campaigns/${RC.id}/leads/import`, { csv: `email\n${addr('rc6')}\n${addr('rc7')}\n` });
  await releaseBatches(owner, RC.id); // they wait for their batch (0060): Send now places them
  const [reserve] = await q(`select payload from mailcrm_job where kind = 'recalculate_reserve' and created_at >= $1 and payload->>'campaignId' = $2`, [marker, RC.id]);
  const others = await rebuildsSince(marker);
  ok(
    imp.json.added === 2 && reserve?.payload?.campaignLeadIds?.length === 2 && !others.some((x) => x.startsWith('recalculate_global')),
    `leads from a file are placed by themselves when their batch is sent, without a full rebuild [${others.join(', ')}]`,
  );

  const other = savedStrategy === 'priority' ? 'round_robin' : 'priority';
  await expectRebuild('Changing the scheduling strategy', () => api('POST', '/settings/scheduling-strategy', { body: { schedulingStrategy: other } }), 'scheduling_strategy');
  must(await api('POST', '/settings/scheduling-strategy', { body: { schedulingStrategy: savedStrategy } }), 200, 'put the strategy back');
}

async function cleanup() {
  try {
    if (!owner) return;
    if (mailtester) {
      await verificationOff();
      await mailtester.close();
    }
    if (savedStrategy) {
      const now = (await api('GET', '/settings/scheduling-strategy')).json.schedulingStrategy;
      if (now !== savedStrategy) await api('POST', '/settings/scheduling-strategy', { body: { schedulingStrategy: savedStrategy } });
    }
    // One after another, each asking for a rebuild that starts at once: the same race as the burst above.
    const refused = [];
    for (const id of created) {
      const r = await api('DELETE', `/campaigns/${id}`);
      if (r.status !== 200 && r.status !== 404) refused.push(`${id} → ${r.status} ${errMsg(r)}`);
    }
    console.log('\nCleanup');
    ok(refused.length === 0, `every campaign the test made is deleted (${created.length - refused.length} of ${created.length})${refused.length ? `: ${refused.join('; ')}` : ''}`);
    const leftover = await q('delete from mailcrm_lead where email like $1 returning id', [`${tag}-%`]);
    for (const m of [box, badBox].filter(Boolean)) {
      const [row] = await q('select paused from mailcrm_mailbox where id = $1', [m.id]);
      if (row?.paused) await api('POST', `/mailboxes/${m.id}/unpause`);
    }
    console.log(`Cleaned up: ${leftover.length} leftover lead(s) deleted; the strategy and verification settings are as they were.`);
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
