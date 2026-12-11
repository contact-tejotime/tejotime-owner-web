// Runs the node, as n8n would, against a running MailCRM API, through every resource. For a test
// MailCRM only: it creates and deletes campaigns, leads, a webhook and a known IP, switches test
// mode on and back, and marks notifications read.
//
//   MAILCRM_TEST_URL       the API's address, e.g. http://localhost:8081
//   MAILCRM_TEST_KEY       an API key with read & write on every area
//   MAILCRM_TEST_READ_KEY  (optional) a key with read-only scopes, for the scope check
//   MAILCRM_TEST_SENDS=1   (optional) a mail sink takes the mailboxes' SMTP, so test emails must succeed
//   MAILCRM_TEST_MAILBOX   (optional) the mailbox to use; default: the first one
//
// Local stand-ins on 127.0.0.1 receive the webhook and answer the custom verification test, so the
// API must allow loopback targets (development mode does).
import { createServer } from 'node:http';
import { csvItem, makeHttp, pick, run } from './harness.mjs';

const URL_ = process.env.MAILCRM_TEST_URL;
const KEY = process.env.MAILCRM_TEST_KEY;
if (!URL_ || !KEY) {
  console.error('Set MAILCRM_TEST_URL and MAILCRM_TEST_KEY (a test MailCRM: this creates and deletes data).');
  process.exit(2);
}
const http = makeHttp({ baseUrl: URL_, apiKey: KEY });
const rl = (value) => ({ __rl: true, mode: 'id', value });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tag = `n8n${Date.now().toString(36)}`;

let pass = 0;
let fail = 0;
async function step(label, fn) {
  try {
    const r = await fn();
    if (r === undefined || r === true) {
      pass++;
      console.log(`  ✓ ${label}`);
    } else {
      fail++;
      console.log(`  ✗ ${label} (${typeof r === 'string' ? r : JSON.stringify(r)})`);
    }
  } catch (e) {
    fail++;
    console.log(`  ✗ ${label} (threw ${e.constructor?.name}: ${e.message}${e.description ? ` — ${e.description}` : ''})`);
  }
}
/** The error an operation throws, or null. */
async function errorOf(set, items) {
  try {
    await run(http, set, items);
    return null;
  } catch (e) {
    return e;
  }
}
const one = async (set, items) => (await run(http, set, items))[0]?.json;
const all = async (set, items) => (await run(http, set, items)).map((x) => x.json);

// ---- Local stand-ins ----
const hooks = [];
const hookServer = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    hooks.push({ headers: req.headers, body: body ? JSON.parse(body) : null });
    res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
  });
});
const verifyServer = createServer((req, res) => {
  const email = new URL(req.url, 'http://x').searchParams.get('email') ?? '';
  const status = email.startsWith('good') ? 'deliverable' : email.startsWith('bad') ? 'undeliverable' : 'unclear';
  res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: { status } }));
});
await new Promise((r) => hookServer.listen(0, '127.0.0.1', r));
await new Promise((r) => verifyServer.listen(0, '127.0.0.1', r));
const hookUrl = `http://127.0.0.1:${hookServer.address().port}/hook`;
const verifyUrl = `http://127.0.0.1:${verifyServer.address().port}/check?email={email}`;

const ids = {};
const leads = {};

console.log('Account and mailboxes');
await step('Account → Get API Key describes the key in use', async () => {
  const me = await one({ resource: 'account', operation: 'getApiKey' });
  return (Array.isArray(me.scopes) && me.prefix?.startsWith('mc_') && me.revoked === false) || me;
});
await step('Mailbox → Get Many lists them; Get answers one', async () => {
  const list = await all({ resource: 'mailbox', operation: 'getAll' });
  const mb = list.find((m) => m.email === process.env.MAILCRM_TEST_MAILBOX) ?? list[0];
  ids.mailbox = mb?.id;
  ids.signature = mb?.signature ?? '';
  const got = await one({ resource: 'mailbox', operation: 'get', mailboxId: rl(ids.mailbox) });
  return (list.length > 0 && got.email === mb.email) || { n: list.length };
});
await step('Mailbox → Update changes only what was added (signature), and Get Usage answers', async () => {
  const before = await one({ resource: 'mailbox', operation: 'get', mailboxId: rl(ids.mailbox) });
  const m = await one({ resource: 'mailbox', operation: 'update', mailboxId: rl(ids.mailbox), mailboxUpdateFields: { signature: `${tag} signature` } });
  const usage = await one({ resource: 'mailbox', operation: 'getUsage', mailboxId: rl(ids.mailbox) });
  await one({ resource: 'mailbox', operation: 'update', mailboxId: rl(ids.mailbox), mailboxUpdateFields: { signature: ids.signature } });
  return (m.signature === `${tag} signature` && m.maxPerDay === before.maxPerDay && usage && typeof usage === 'object') || { sig: m.signature };
});
await step('Mailbox → Pause (pausing its leads) and Unpause', async () => {
  const p = await one({ resource: 'mailbox', operation: 'pause', mailboxId: rl(ids.mailbox), pauseAction: 'pause_leads' });
  const u = await one({ resource: 'mailbox', operation: 'unpause', mailboxId: rl(ids.mailbox) });
  const m = await one({ resource: 'mailbox', operation: 'get', mailboxId: rl(ids.mailbox) });
  return (p && u && m.paused === false) || { p, u, paused: m.paused };
});
await step('Email Account → Get Many and Get show the SMTP settings, never a password', async () => {
  const list = await all({ resource: 'emailAccount', operation: 'getAll' });
  const acc = await one({ resource: 'emailAccount', operation: 'get', mailboxId: rl(ids.mailbox) });
  const text = JSON.stringify([list, acc]).toLowerCase();
  return (list.some((a) => a.mailboxId === ids.mailbox) && acc.smtpHost && !/"(smtp|imap)?password"\s*:\s*"[^"]/.test(text)) || acc;
});
await step('Mailbox → Test Connection and Send Test Email, Email Account → Diagnose', async () => {
  const sends = process.env.MAILCRM_TEST_SENDS === '1';
  const test = await errorOf({ resource: 'mailbox', operation: 'testConnection', mailboxId: rl(ids.mailbox) });
  const send = await errorOf({ resource: 'mailbox', operation: 'sendTestEmail', mailboxId: rl(ids.mailbox), toEmail: `${tag}@example.test` });
  const diag = await one({ resource: 'emailAccount', operation: 'diagnose', mailboxId: rl(ids.mailbox) });
  if (sends) return (!test && !send && Array.isArray(diag.stages ?? diag.steps ?? [])) || { test: test?.message, send: send?.message };
  return (!send || /SMTP|connect|refused|send/i.test(send.message)) || send.message;
});

console.log('Campaigns, steps and variants');
await step('Campaign → Create sends only the fields added, with days as numbers', async () => {
  const c = await one({
    resource: 'campaign',
    operation: 'create',
    name: `${tag} campaign`,
    mailboxIds: [ids.mailbox],
    additionalFields: { sendingDays: ['0', '1', '2', '3', '4', '5', '6'], sendingHoursStart: '00:00', sendingHoursEnd: '24:00', timezone: 'Asia/Kolkata', paused: true },
  });
  ids.campaign = c.id;
  return (c.name === `${tag} campaign` && JSON.stringify(c.sendingDays) === '[0,1,2,3,4,5,6]' && c.paused === true && c.stopOnReply === true) || c;
});
await step('Campaign → Get, and Update with Update Fields', async () => {
  const g = await one({ resource: 'campaign', operation: 'get', campaignId: rl(ids.campaign) });
  const u = await one({ resource: 'campaign', operation: 'update', campaignId: rl(ids.campaign), updateFields: { name: `${tag} campaign 2`, trackOpens: true } });
  return (g.id === ids.campaign && u.name === `${tag} campaign 2` && u.trackOpens === true && u.paused === true) || u;
});
await step('Campaign → Get Many pages through (search, Return All, Limit)', async () => {
  const found = await all({ resource: 'campaign', operation: 'getAll', returnAll: true, filters: { search: tag } });
  const limited = await all({ resource: 'campaign', operation: 'getAll', returnAll: false, limit: 1 });
  return (found.length === 1 && found[0].id === ids.campaign && limited.length === 1) || { found: found.length, limited: limited.length };
});
await step('Campaign → Duplicate names the copy "(Copy)"; Reorder sets the order; Has Leads answers', async () => {
  const d = await one({ resource: 'campaign', operation: 'duplicate', campaignId: rl(ids.campaign) });
  ids.copy = d.id;
  await one({ resource: 'campaign', operation: 'reorder', campaignIds: `${ids.copy}\n${ids.campaign}` });
  const [a, b] = await Promise.all([ids.copy, ids.campaign].map((id) => one({ resource: 'campaign', operation: 'get', campaignId: rl(id) })));
  const has = await one({ resource: 'campaign', operation: 'hasLeads' });
  return (d.name === `${tag} campaign 2 (Copy)` && a.priority < b.priority && typeof has.hasLeads === 'boolean') || { name: d.name, pa: a.priority, pb: b.priority, has };
});
await step('Sequence Step → Create a standard and a personalized step; Get Many lists them in order', async () => {
  const s1 = await one({
    resource: 'step',
    operation: 'create',
    campaignId: rl(ids.campaign),
    body: '<p>Hello {{name}} from {{company}}</p>',
    stepFields: { subject: 'Hi {{name}}', isHtml: true },
  });
  const s2 = await one({
    resource: 'step',
    operation: 'create',
    campaignId: rl(ids.campaign),
    sequenceType: 'personalized',
    waitDays: 2,
    stepFields: { fallbackSubject: 'Following up', fallbackBody: '<p>A short follow-up</p>' },
  });
  ids.step1 = s1.id;
  ids.step2 = s2.id;
  const list = await all({ resource: 'step', operation: 'getAll', campaignId: rl(ids.campaign) });
  return (list.length === 2 && list[0].id === s1.id && s2.sequenceType === 'personalized' && s2.waitDays === 2) || list;
});
await step('Sequence Step → Update', async () => {
  const s = await one({ resource: 'step', operation: 'update', campaignId: rl(ids.campaign), stepId: rl(ids.step1), stepUpdateFields: { previewText: 'A quick question' } });
  return s.previewText === 'A quick question' || s;
});
await step('Step Variant → Create, Get Many, Update', async () => {
  const v = await one({ resource: 'variant', operation: 'create', campaignId: rl(ids.campaign), stepId: rl(ids.step1), variantBody: '<p>Hey {{name}}</p>', variantFields: { label: 'B', subject: 'Hey {{name}}' } });
  ids.variant = v.id;
  const list = await all({ resource: 'variant', operation: 'getAll', campaignId: rl(ids.campaign), stepId: rl(ids.step1) });
  const off = await one({ resource: 'variant', operation: 'update', campaignId: rl(ids.campaign), stepId: rl(ids.step1), variantId: rl(v.id), variantUpdateFields: { enabled: false } });
  await one({ resource: 'variant', operation: 'update', campaignId: rl(ids.campaign), stepId: rl(ids.step1), variantId: rl(v.id), variantUpdateFields: { enabled: true } });
  return (list.length === 1 && off.enabled === false && off.label === 'B') || { n: list.length, off };
});
await step('a refusal comes back with MailCRM’s own message (a variant on a personalized step)', async () => {
  const e = await errorOf({ resource: 'variant', operation: 'create', campaignId: rl(ids.campaign), stepId: rl(ids.step2), variantBody: 'x' });
  return (e && e.httpCode === '400' && !/please check your parameters/i.test(e.message) && /personali[sz]ed/i.test(`${e.message} ${e.description ?? ''}`)) || { msg: e?.message, code: e?.httpCode };
});

console.log('Campaign leads');
await step('Campaign Lead → Add one lead from fields (custom data from JSON)', async () => {
  const r = await one({ resource: 'campaignLead', operation: 'add', campaignId: rl(ids.campaign), leadEmail: `${tag}-a@example.test`, leadName: 'Ann', leadCustomData: '{"company":"Acme"}' });
  leads.a = r.results?.find((x) => x.status === 'added')?.leadId;
  return (r.added === 1 && Boolean(leads.a)) || r;
});
await step('Campaign Lead → Add a JSON list, Quickly’s custom_data spelling included', async () => {
  const r = await one({
    resource: 'campaignLead',
    operation: 'add',
    campaignId: rl(ids.campaign),
    addMode: 'json',
    leadsJson: JSON.stringify([{ email: `${tag}-b@example.test`, name: 'Bob', custom_data: { company: 'Beta' } }, { email: `${tag}-c@example.test` }]),
  });
  leads.b = r.results?.find((x) => x.email === `${tag}-b@example.test`)?.leadId;
  leads.c = r.results?.find((x) => x.email === `${tag}-c@example.test`)?.leadId;
  const bob = await one({ resource: 'lead', operation: 'get', leadId: rl(leads.b) });
  return (r.added === 2 && bob.customData?.company === 'Beta' && Boolean(leads.c)) || { r, cd: bob.customData };
});
await step('Campaign Lead → Add with Dry Run reports and adds nothing', async () => {
  const r = await one({
    resource: 'campaignLead',
    operation: 'add',
    campaignId: rl(ids.campaign),
    addMode: 'json',
    leadsJson: JSON.stringify([{ email: `${tag}-z@example.test` }, { email: 'not-an-address' }]),
    addOptions: { confirmOnly: true },
  });
  const after = await all({ resource: 'campaignLead', operation: 'getAll', campaignId: rl(ids.campaign), returnAll: true });
  return (r.totalValid === 1 && after.length === 3) || { r, n: after.length };
});
await step('bad JSON stops with a clear message, before any request', async () => {
  const before = http.calls.length;
  const e = await errorOf({ resource: 'campaignLead', operation: 'add', campaignId: rl(ids.campaign), addMode: 'json', leadsJson: '[{"email": ' });
  return (e?.message === 'Leads (JSON) is not valid JSON' && http.calls.length === before) || e?.message;
});
await step('Campaign Lead → Get Many with filters', async () => {
  const everyone = await all({ resource: 'campaignLead', operation: 'getAll', campaignId: rl(ids.campaign), returnAll: true });
  const bob = await all({ resource: 'campaignLead', operation: 'getAll', campaignId: rl(ids.campaign), returnAll: true, enrollmentFilters: { q: `${tag}-b` } });
  return (everyone.length === 3 && bob.length === 1 && bob[0].leadId === leads.b) || { n: everyone.length, bob: bob.length };
});
await step('Campaign Lead → Update Enrollment sets an interest, and Clear sends null', async () => {
  const set = { resource: 'campaignLead', operation: 'updateEnrollment', campaignId: rl(ids.campaign), campaignLeadId: rl(leads.a) };
  await one({ ...set, enrollmentUpdateFields: { interest: 'interested' } });
  const on = await all({ resource: 'campaignLead', operation: 'getAll', campaignId: rl(ids.campaign), returnAll: true, enrollmentFilters: { interest: 'interested' } });
  await one({ ...set, enrollmentUpdateFields: { interest: 'clear' } });
  const off = await all({ resource: 'campaignLead', operation: 'getAll', campaignId: rl(ids.campaign), returnAll: true, enrollmentFilters: { q: `${tag}-a` } });
  return (on.length === 1 && off[0].interest === null) || { on: on.length, interest: off[0]?.interest };
});
await step('Campaign Lead → Write Custom Email for the personalized step', async () => {
  const r = await one({
    resource: 'campaignLead',
    operation: 'writeCustomEmail',
    campaignId: rl(ids.campaign),
    campaignLeadId: rl(leads.a),
    stepId: rl(ids.step2),
    customSubject: 'For Ann',
    customBody: '<p>Written for Ann</p>',
  });
  const row = (await all({ resource: 'campaignLead', operation: 'getAll', campaignId: rl(ids.campaign), returnAll: true, enrollmentFilters: { q: `${tag}-a` } }))[0];
  return (r && row.personalized?.some((p) => p.written)) || row.personalized;
});
await step('Campaign → Preview Email as a lead, then with a variant', async () => {
  const base = { resource: 'campaign', operation: 'previewEmail', campaignId: rl(ids.campaign), stepId: rl(ids.step1), previewLeadId: rl(leads.a) };
  const p = await one(base);
  const v = await one({ ...base, previewVariantId: rl(ids.variant) });
  return (p.subject === 'Hi Ann' && /Hello Ann from Acme/.test(p.body ?? p.html ?? '') && v.subject === 'Hey Ann') || { s: p.subject, vs: v.subject };
});
await step('Campaign → Send Test Email', async () => {
  const e = await errorOf({ resource: 'campaign', operation: 'sendTestEmail', campaignId: rl(ids.campaign), stepId: rl(ids.step1), previewLeadId: rl(leads.a), toEmail: `${tag}@example.test` });
  if (process.env.MAILCRM_TEST_SENDS === '1') return !e || e.message;
  return !e || !/please check your parameters/i.test(e.message) || e.message;
});
await step('Campaign → queue, queue summary, recalculate, reconcile, step analytics, sent', async () => {
  const q = await all({ resource: 'campaign', operation: 'getQueue', campaignId: rl(ids.campaign), returnAll: true });
  const s = await one({ resource: 'campaign', operation: 'getQueueSummary', campaignId: rl(ids.campaign) });
  const r = await one({ resource: 'campaign', operation: 'recalculateQueue', campaignId: rl(ids.campaign) });
  const p = await one({ resource: 'campaign', operation: 'reconcilePersonalized', campaignId: rl(ids.campaign) });
  const a = await run(http, { resource: 'campaign', operation: 'getAnalyticsSteps', campaignId: rl(ids.campaign) });
  const sent = await all({ resource: 'campaign', operation: 'getSent', campaignId: rl(ids.campaign), returnAll: true, sentFilters: { filter: 'opened' } });
  return (Array.isArray(q) && s && r && p && a.length >= 1 && sent.length === 0) || { q: q.length, a: a.length, sent: sent.length };
});
await step('Campaign Lead → verification counts and provider detection', async () => {
  const v = await one({ resource: 'campaignLead', operation: 'verificationStatus', campaignId: rl(ids.campaign) });
  const d = await one({ resource: 'campaignLead', operation: 'detectProviders', campaignId: rl(ids.campaign) });
  return (v !== null && typeof v === 'object' && d?.ok === true) || { v, d };
});
await step('Campaign Lead → Export CSV gives a file named after the campaign', async () => {
  const [item] = await run(http, { resource: 'campaignLead', operation: 'exportCsv', campaignId: rl(ids.campaign) });
  const csv = Buffer.from(item.binary.data.data, 'base64').toString('utf8');
  return (item.json.fileName.startsWith('leads_') && item.json.fileName.endsWith('.csv') && csv.split(/\r?\n/)[0].startsWith('email,') && csv.includes(`${tag}-b@example.test`)) || item.json;
});
await step('Campaign Lead → Import CSV from a binary field, and a dry run', async () => {
  const r = await one({ resource: 'campaignLead', operation: 'importCsv', campaignId: rl(ids.campaign) }, [csvItem(`email,name,company\n${tag}-e@example.test,Eve,Echo\n`)]);
  const dry = await one({ resource: 'campaignLead', operation: 'importCsv', campaignId: rl(ids.campaign), csvOptions: { confirmOnly: true } }, [
    csvItem(`email\n${tag}-f@example.test\nnot-an-email\n`),
  ]);
  const added = Array.isArray(r.added) ? r.added.length : r.added;
  return (added === 1 && JSON.stringify(dry).includes('not-an-email')) || { r, dry };
});
await step('a missing binary field stops with a clear message', async () => {
  const e = await errorOf({ resource: 'campaignLead', operation: 'importCsv', campaignId: rl(ids.campaign) }, [{ json: {} }]);
  return /binary/i.test(e?.message ?? '') || e?.message;
});
await step('Campaign Lead → Start Background Import, then Get Import Status until it is done', async () => {
  const job = await one({ resource: 'campaignLead', operation: 'importCsvAsync', campaignId: rl(ids.campaign) }, [csvItem(`email\n${tag}-g@example.test\n`, 'more.csv')]);
  const jobId = job.jobId ?? job.id;
  let st = null;
  for (let t = 0; t < 30; t++) {
    st = await one({ resource: 'campaignLead', operation: 'getImportStatus', campaignId: rl(ids.campaign), importJobId: jobId });
    if (st.status === 'completed' || st.status === 'failed') break;
    await sleep(1000);
  }
  return (Boolean(jobId) && st?.status === 'completed' && st.added === 1) || { job, st };
});
await step('Campaign Lead → Remove keeps the lead; Bulk Remove takes several', async () => {
  const rows = await all({ resource: 'campaignLead', operation: 'getAll', campaignId: rl(ids.campaign), returnAll: true });
  leads.e = rows.find((x) => x.email === `${tag}-e@example.test`)?.leadId;
  leads.g = rows.find((x) => x.email === `${tag}-g@example.test`)?.leadId;
  await one({ resource: 'campaignLead', operation: 'remove', campaignId: rl(ids.campaign), campaignLeadId: rl(leads.c) });
  await one({ resource: 'campaignLead', operation: 'bulkRemove', campaignId: rl(ids.campaign), campaignLeadIds: [leads.e, leads.g] });
  const left = await all({ resource: 'campaignLead', operation: 'getAll', campaignId: rl(ids.campaign), returnAll: true });
  const stillThere = await one({ resource: 'lead', operation: 'get', leadId: rl(leads.c) });
  return (rows.length === 5 && left.length === 2 && stillThere.id === leads.c) || { before: rows.length, after: left.length };
});

console.log('Leads');
await step('Lead → Get Many with a search, Return All and Limit', async () => {
  const mine = await all({ resource: 'lead', operation: 'getAll', returnAll: true, leadFilters: { q: tag } });
  const two = await all({ resource: 'lead', operation: 'getAll', returnAll: false, limit: 2, leadFilters: { q: tag } });
  return (mine.length === 5 && two.length === 2) || { mine: mine.length, two: two.length };
});
await step('Lead → Get and Update (custom data from JSON)', async () => {
  const u = await one({ resource: 'lead', operation: 'update', leadId: rl(leads.a), leadUpdateFields: { name: 'Ann B', customData: '{"company":"Acme 2"}' } });
  const g = await one({ resource: 'lead', operation: 'get', leadId: rl(leads.a) });
  return (g.name === 'Ann B' && g.customData?.company === 'Acme 2' && Boolean(u)) || g;
});
await step('Lead → Mark Replied, then Get Replies and Get History', async () => {
  await one({ resource: 'lead', operation: 'markReplied', leadId: rl(leads.a), repliedCampaignId: rl(ids.campaign) });
  const replies = await all({ resource: 'lead', operation: 'getReplies', leadId: rl(leads.a) });
  const history = await run(http, { resource: 'lead', operation: 'getHistory', leadId: rl(leads.a) });
  return (replies.length >= 1 && Array.isArray(history)) || { replies };
});
await step('Lead → Export CSV with a search', async () => {
  const n = (await all({ resource: 'lead', operation: 'getAll', returnAll: true, leadFilters: { q: tag } })).length;
  const [item] = await run(http, { resource: 'lead', operation: 'exportCsv', leadFilters: { q: tag } });
  const csv = Buffer.from(item.binary.data.data, 'base64').toString('utf8');
  const lines = csv.split(/\r?\n/).filter(Boolean);
  return (n === 5 && lines.length === n + 1 && lines[0].startsWith('id,email,') && item.json.mimeType.includes('csv')) || { n, lines: lines.length };
});
await step('Lead → Bulk Set Enrollment Status, Recover and Bulk Recover', async () => {
  await one({ resource: 'lead', operation: 'bulkStatus', leadIds: [leads.b], enrollmentStatus: 'bounced' });
  const r = await one({ resource: 'lead', operation: 'recover', leadId: rl(leads.b), recoverEmail: `${tag}-b2@example.test`, verifyEmail: false });
  await one({ resource: 'lead', operation: 'bulkStatus', leadIds: [leads.a], enrollmentStatus: 'bounced' });
  const br = await one({ resource: 'lead', operation: 'bulkRecover', recoverItems: { item: [{ leadId: leads.a, email: `${tag}-a2@example.test` }] }, verifyEmail: false });
  const b = await one({ resource: 'lead', operation: 'get', leadId: rl(leads.b) });
  const a = await one({ resource: 'lead', operation: 'get', leadId: rl(leads.a) });
  return (b.email === `${tag}-b2@example.test` && a.email === `${tag}-a2@example.test` && Boolean(r && br)) || { b: b.email, a: a.email };
});
await step('Lead → Delete one', async () => {
  await one({ resource: 'lead', operation: 'delete', leadId: rl(leads.g) });
  const e = await errorOf({ resource: 'lead', operation: 'get', leadId: rl(leads.g) });
  return e?.httpCode === '404' || e?.message;
});

console.log('Schedule, status and analytics');
await step('Schedule → stats, sent, scheduled (with limits), validate and recalculate', async () => {
  const st = await one({ resource: 'schedule', operation: 'getStats' });
  const sent = await all({ resource: 'schedule', operation: 'getSent', returnAll: false, limit: 3, sentFilters: { daysBack: 0 } });
  const sched = await all({ resource: 'schedule', operation: 'getScheduled', returnAll: false, limit: 3 });
  const v = await one({ resource: 'schedule', operation: 'validateQueue' });
  const r = await one({ resource: 'schedule', operation: 'recalculateAll', recalculateSync: true });
  ids.log = sent[0]?.logId;
  return (Boolean(st && v && r?.ok) && sent.length <= 3 && sched.length <= 3) || { sent: sent.length, sched: sched.length, r };
});
await step('Schedule → a sent email, and Record Open / Record Click on it (development mode)', async () => {
  if (!ids.log) return true; // nothing has been sent on this server yet
  const s = await one({ resource: 'schedule', operation: 'getSentEmail', emailLogId: rl(ids.log) });
  const o = await errorOf({ resource: 'schedule', operation: 'recordOpen', emailLogId: rl(ids.log), eventIp: '198.51.100.7' });
  const c = await errorOf({ resource: 'schedule', operation: 'recordClick', emailLogId: rl(ids.log) });
  return (s.logId === ids.log && !o && !c) || { o: o?.message, c: c?.message };
});
await step('Status → App Status and System Health', async () => {
  const s = await one({ resource: 'status', operation: 'getStatus' });
  const h = await one({ resource: 'status', operation: 'getSystemHealth', refresh: true });
  return (typeof s.testMode === 'boolean' && h && typeof h === 'object') || s;
});
await step('Analytics → daily, summary, lead totals and the campaign table', async () => {
  const range = { startDate: '2026-12-01', endDate: '2026-12-31' };
  const d = await run(http, { resource: 'analytics', operation: 'getDaily', ...range });
  const s = await run(http, { resource: 'analytics', operation: 'getSummary', ...range, analyticsOptions: { tz: 'Asia/Kolkata' } });
  const l = await one({ resource: 'analytics', operation: 'getLeadTotals', ...range });
  const c = await all({ resource: 'analytics', operation: 'getCampaigns', ...range, returnAll: true, campaignTableOptions: { sort: 'name' } });
  const bad = await errorOf({ resource: 'analytics', operation: 'getSummary', startDate: 'yesterday', endDate: '2026-12-31' });
  const days = s.every((x) => /^\d{4}-\d{2}-\d{2}$/.test(x.json.date) && typeof x.json.sent === 'number');
  return (Array.isArray(d) && days && typeof l.leads === 'number' && Array.isArray(c) && /Start Date/.test(bad?.message ?? '')) || { l, bad: bad?.message };
});

console.log('Settings and webhooks');
await step('Settings → strategy, offset, test mode, server info, MCP setup (read, and written back unchanged)', async () => {
  const s = await one({ resource: 'settings', operation: 'getSchedulingStrategy' });
  const strategy = s.schedulingStrategy ?? s.strategy;
  const w = await one({ resource: 'settings', operation: 'setSchedulingStrategy', schedulingStrategy: strategy });
  const o = await one({ resource: 'settings', operation: 'getTimeOffset' });
  const t = await one({ resource: 'settings', operation: 'getTestMode' });
  const info = await one({ resource: 'settings', operation: 'getServerInfo' });
  const mcp = await one({ resource: 'settings', operation: 'getMcpSetup' });
  return (Boolean(strategy && w && info.version && mcp?.mcpHttpUrl) && typeof o.timeOffsetDays === 'number' && typeof t.testMode === 'boolean') || { s, o, t };
});
await step('Settings → Verify Tracking Domain says why a hostname fails', async () => {
  const v = await one({ resource: 'settings', operation: 'verifyTrackingDomain', domain: 'track.nowhere.invalid' });
  return (v.ok === false && typeof v.error === 'string') || v;
});
await step('Settings → Known IPs: list, add, delete, heartbeat', async () => {
  const add = await one({ resource: 'settings', operation: 'addKnownIp', ipAddress: '203.0.113.77', permanent: false });
  const list = await one({ resource: 'settings', operation: 'listKnownIps' });
  const row = list.knownIps.find((k) => k.ipAddress === '203.0.113.77');
  await one({ resource: 'settings', operation: 'deleteKnownIp', knownIpId: rl(row.id) });
  const had = new Set(list.knownIps.map((k) => k.id));
  const hb = await one({ resource: 'settings', operation: 'heartbeatKnownIp' });
  const after = await one({ resource: 'settings', operation: 'listKnownIps' });
  if (hb?.knownIpId && !had.has(hb.knownIpId)) await one({ resource: 'settings', operation: 'deleteKnownIp', knownIpId: rl(hb.knownIpId) });
  return (Boolean(add && row && hb?.ok) && !after.knownIps.some((k) => k.id === row.id) && after.knownIps.some((k) => k.id === hb.knownIpId)) || { row, hb };
});
await step('Settings → AI settings, one feature and the providers (nothing sent to a provider)', async () => {
  const a = await one({ resource: 'settings', operation: 'getAiSettings' });
  const f = await one({ resource: 'settings', operation: 'getAiFeature', featureId: 'reply_classifier' });
  const p = await one({ resource: 'settings', operation: 'listAiProviders' });
  return (Array.isArray(a.features) && f && Array.isArray(p.providers)) || { a, p };
});
await step('Settings → Email Verification: read it, and test a custom API (a local stand-in)', async () => {
  const g = await one({ resource: 'settings', operation: 'getEmailVerification' });
  const r = await one({
    resource: 'settings',
    operation: 'testEmailVerificationCustom',
    customTestUrl: verifyUrl,
    customTestFieldPath: 'data.status',
    customTestValid: 'deliverable',
    customTestInvalid: 'undeliverable',
    customTestEmails: 'good@one.test, bad@two.test',
  });
  const results = r.results ?? r.items ?? [];
  const by = Object.fromEntries(results.map((x) => [x.email, x.status]));
  return (g && by['good@one.test'] === 'valid' && by['bad@two.test'] === 'invalid') || r;
});
await step('Settings → Pre-Send Hook and Unibox settings (read, and written back unchanged)', async () => {
  const h = await one({ resource: 'settings', operation: 'getPreSendHook' });
  const u = await one({ resource: 'settings', operation: 'getUniboxSettings' });
  const w = await one({ resource: 'settings', operation: 'updateUniboxSettings', syncIntervalMinutes: u.syncIntervalMinutes });
  return (h && w.syncIntervalMinutes === u.syncIntervalMinutes) || { h, u, w };
});
await step('Webhook → event types, create (events from the list), get many, update', async () => {
  const ev = await one({ resource: 'webhook', operation: 'listEventTypes' });
  const w = await one({
    resource: 'webhook',
    operation: 'create',
    webhookUrl: hookUrl,
    webhookEvents: ['lead.replied', 'email.sent'],
    webhookFields: { secret: `${tag}-secret`, description: `${tag} hook` },
  });
  ids.webhook = w.id;
  const list = await all({ resource: 'webhook', operation: 'getAll' });
  const off = await one({ resource: 'webhook', operation: 'update', webhookId: rl(w.id), webhookUpdateFields: { active: false } });
  await one({ resource: 'webhook', operation: 'update', webhookId: rl(w.id), webhookUpdateFields: { active: true } });
  return (ev.events?.includes('email.sent') && list.some((x) => x.id === w.id) && off.active === false && !JSON.stringify(w).includes(`${tag}-secret`)) || { w, off };
});
await step('Webhook → Test and Simulate Event reach the URL, with the secret and a signature', async () => {
  hooks.length = 0;
  await one({ resource: 'webhook', operation: 'test', webhookId: rl(ids.webhook) });
  await one({ resource: 'webhook', operation: 'simulateEvent', webhookId: rl(ids.webhook), simulateEventType: 'email.sent' });
  for (let t = 0; t < 40 && hooks.length < 2; t++) await sleep(250);
  const auth = hooks.every((h) => h.headers.authorization === `Bearer ${tag}-secret` && h.headers['x-mailcrm-signature']);
  return (hooks.length >= 2 && auth && hooks.some((h) => h.body?.event === 'email.sent')) || hooks.map((h) => ({ a: h.headers.authorization, e: h.body?.event }));
});
await step('Webhook → Delete', async () => {
  await one({ resource: 'webhook', operation: 'delete', webhookId: rl(ids.webhook) });
  const list = await all({ resource: 'webhook', operation: 'getAll' });
  return !list.some((x) => x.id === ids.webhook) || 'still listed';
});

console.log('Notifications and the Unibox');
await step('Notification → Get Many (limit), unread count, settings written back unchanged', async () => {
  const list = await all({ resource: 'notification', operation: 'list', returnAll: false, limit: 2 });
  const n = await one({ resource: 'notification', operation: 'unreadCount' });
  const cfg = await one({ resource: 'notification', operation: 'getConfig' });
  const w = await one({
    resource: 'notification',
    operation: 'updateConfig',
    notifyEnabled: cfg.enabled,
    notificationEmail: cfg.notificationEmail ?? '',
    notificationEvents: cfg.events ?? [],
    rateLimitPerHour: cfg.rateLimitPerHour,
    senderMailboxId: cfg.senderMailboxId ?? '',
  });
  ids.notification = list[0]?.id;
  return (list.length <= 2 && typeof (n.count ?? n.unread ?? n.unreadCount) === 'number' && w.rateLimitPerHour === cfg.rateLimitPerHour) || { n, w };
});
await step('Notification → Mark Read, Mark All Read', async () => {
  if (ids.notification) await one({ resource: 'notification', operation: 'markRead', notificationId: rl(ids.notification) });
  await one({ resource: 'notification', operation: 'markAllRead' });
  const n = await one({ resource: 'notification', operation: 'unreadCount' });
  return (n.count ?? n.unread ?? n.unreadCount) === 0 || n;
});
await step('Notification → Delete', async () => {
  if (!ids.notification) return true;
  await one({ resource: 'notification', operation: 'delete', notificationId: rl(ids.notification) });
  const list = await all({ resource: 'notification', operation: 'list', returnAll: true });
  return !list.some((x) => x.id === ids.notification) || 'still listed';
});
await step('Unibox → conversations (limit), sync status, unread count, a thread and mark read', async () => {
  const list = await all({ resource: 'unibox', operation: 'listConversations', returnAll: false, limit: 3, uniboxFilters: { leadsOnly: false } });
  const st = await one({ resource: 'unibox', operation: 'getSyncStatus' });
  const n = await one({ resource: 'unibox', operation: 'getUnreadCount' });
  if (list[0]) {
    const t = await one({ resource: 'unibox', operation: 'getThread', threadId: rl(list[0].threadId) });
    await one({ resource: 'unibox', operation: 'markThreadRead', threadId: rl(list[0].threadId) });
    if (!t) return 'no thread';
  }
  return (list.length <= 3 && Boolean(st) && typeof n.count === 'number') || { n: list.length, st, count: n };
});
await step('Unibox → Sync and Load Older Mail', async () => {
  const s = await errorOf({ resource: 'unibox', operation: 'sync', syncMailboxId: ids.mailbox });
  const l = await errorOf({ resource: 'unibox', operation: 'loadMore', windowDays: 1 });
  return (!s && !l) || { s: s?.message, l: l?.message };
});
await step('Unibox → Send Email (in test mode: simulated, nothing delivered)', async () => {
  const was = (await one({ resource: 'settings', operation: 'getTestMode' })).testMode;
  await one({ resource: 'settings', operation: 'setTestMode', testMode: true });
  try {
    const r = await one({ resource: 'unibox', operation: 'sendEmail', sendMailboxId: rl(ids.mailbox), toEmail: `${tag}-c@example.test`, subject: 'From n8n', body: 'Hello from n8n' });
    return Boolean(r) || r;
  } finally {
    await one({ resource: 'settings', operation: 'setTestMode', testMode: was });
  }
});

console.log('Errors and access');
await step('an unknown ID comes back as MailCRM’s 404, not n8n’s generic text', async () => {
  const e = await errorOf({ resource: 'campaign', operation: 'get', campaignId: rl('00000000-0000-4000-8000-000000000000') });
  return (e?.httpCode === '404' && /not found/i.test(e.message) && !/resource you are requesting/i.test(e.message)) || { m: e?.message, c: e?.httpCode };
});
await step('a missing ID stops before any request', async () => {
  const before = http.calls.length;
  const e = await errorOf({ resource: 'campaign', operation: 'get', campaignId: rl('') });
  return (e?.message === 'Campaign is required' && http.calls.length === before) || e?.message;
});
await step('a key without write access is refused with a reason', async () => {
  if (!process.env.MAILCRM_TEST_READ_KEY) return true;
  const ro = makeHttp({ baseUrl: URL_, apiKey: process.env.MAILCRM_TEST_READ_KEY });
  let e = null;
  try {
    await run(ro, { resource: 'campaign', operation: 'create', name: 'nope' });
  } catch (err) {
    e = err;
  }
  const read = await run(ro, { resource: 'campaign', operation: 'getAll', returnAll: false, limit: 1 });
  return (e?.httpCode === '403' && /campaigns:write/.test(`${e.message} ${e.description ?? ''}`) && Array.isArray(read)) || { m: e?.message, d: e?.description };
});
await step('a wrong key is refused (401)', async () => {
  const bad = makeHttp({ baseUrl: URL_, apiKey: 'mc_not_a_real_key' });
  let e = null;
  try {
    await run(bad, { resource: 'account', operation: 'getApiKey' });
  } catch (err) {
    e = err;
  }
  return e?.httpCode === '401' || e?.message;
});
await step('the address works with or without /api/v1/mailcrm-api and a trailing slash', async () => {
  const full = makeHttp({ baseUrl: `${URL_.replace(/\/+$/, '')}/api/v1/mailcrm-api/`, apiKey: KEY });
  const me = (await run(full, { resource: 'account', operation: 'getApiKey' }))[0].json;
  return Boolean(me.prefix) || me;
});

console.log('Pickers');
await step('searchable lists: campaigns (server-side search), steps, variants, campaign leads, leads, mailboxes', async () => {
  const c = await pick(http, 'listSearch', 'searchCampaigns', {}, tag);
  const s = await pick(http, 'listSearch', 'searchSteps', { campaignId: rl(ids.campaign) });
  const v = await pick(http, 'listSearch', 'searchVariants', { campaignId: rl(ids.campaign), stepId: rl(ids.step1) });
  const cl = await pick(http, 'listSearch', 'searchCampaignLeads', { campaignId: rl(ids.campaign) });
  const l = await pick(http, 'listSearch', 'searchLeads', {}, `${tag}-a2`);
  const m = await pick(http, 'listSearch', 'searchMailboxes', {});
  const ok =
    c.results.length === 2 &&
    [ids.campaign, ids.copy].every((id) => c.results.some((x) => x.value === id)) &&
    s.results.length === 2 &&
    s.results[0].name.startsWith('Step 1 — Hi {{name}}') &&
    v.results.length === 1 &&
    cl.results.some((x) => x.value === leads.b) &&
    l.results.length === 1 &&
    m.results.some((x) => x.value === ids.mailbox);
  return ok || { c: c.results.length, s: s.results.map((x) => x.name), v: v.results.length, cl: cl.results.length, l: l.results.length };
});
await step('searchable lists: webhooks, known IPs, threads, sent emails, notifications answer', async () => {
  for (const m of ['searchWebhooks', 'searchKnownIps', 'searchThreads', 'searchSentEmails', 'searchNotifications']) {
    const r = await pick(http, 'listSearch', m, {});
    if (!Array.isArray(r.results)) return `${m} answered no list`;
  }
  return true;
});
await step('dropdowns: mailboxes, campaigns, leads, campaign leads, events (Quickly’s were empty), AI features and providers', async () => {
  const mb = await pick(http, 'loadOptions', 'getMailboxes');
  const any = await pick(http, 'loadOptions', 'getMailboxesOrAll');
  const camps = await pick(http, 'loadOptions', 'getCampaigns');
  const ls = await pick(http, 'loadOptions', 'getLeads');
  const cl = await pick(http, 'loadOptions', 'getCampaignLeads', { campaignId: rl(ids.campaign) });
  const ev = await pick(http, 'loadOptions', 'getEvents');
  const f = await pick(http, 'loadOptions', 'getAiFeatures');
  const p = await pick(http, 'loadOptions', 'getAiProviders');
  const ok =
    mb.some((o) => o.value === ids.mailbox) &&
    any[0].value === '' &&
    camps.some((o) => o.value === ids.campaign) &&
    ls.some((o) => o.value === leads.a) &&
    cl.length === 2 &&
    ev.some((o) => o.value === 'email.sent') &&
    f.some((o) => o.value === 'reply_classifier') &&
    p.some((o) => o.value === 'openai');
  return ok || { mb: mb.length, camps: camps.length, ls: ls.length, cl: cl.length, ev: ev.length, f: f.length, p: p.length };
});

console.log('Clean-up');
await step('Sequence Step → Use Fallback, Step Variant → Delete, Sequence Step → Delete', async () => {
  const u = await one({ resource: 'step', operation: 'useFallback', campaignId: rl(ids.campaign), stepId: rl(ids.step2) });
  await one({ resource: 'variant', operation: 'delete', campaignId: rl(ids.campaign), stepId: rl(ids.step1), variantId: rl(ids.variant) });
  await one({ resource: 'step', operation: 'delete', campaignId: rl(ids.campaign), stepId: rl(ids.step2) });
  const left = await all({ resource: 'step', operation: 'getAll', campaignId: rl(ids.campaign) });
  return (u && left.length === 1 && (left[0].variants ?? []).length === 0) || left;
});
await step('Campaign → Delete both; Lead → Bulk Delete what is left', async () => {
  for (const id of [ids.campaign, ids.copy]) if (id) await one({ resource: 'campaign', operation: 'delete', campaignId: rl(id) });
  const rest = await all({ resource: 'lead', operation: 'getAll', returnAll: true, leadFilters: { q: tag } });
  if (rest.length) await one({ resource: 'lead', operation: 'bulkDelete', leadIds: rest.map((l) => l.id) });
  const after = await all({ resource: 'lead', operation: 'getAll', returnAll: true, leadFilters: { q: tag } });
  const camps = await all({ resource: 'campaign', operation: 'getAll', returnAll: true, filters: { search: tag } });
  return (after.length === 0 && camps.length === 0) || { leads: after.length, camps: camps.length };
});

hookServer.close();
verifyServer.close();
console.log(`\n${pass} passed, ${fail} failed (${http.calls.length} API calls)`);
process.exit(fail ? 1 : 0);
