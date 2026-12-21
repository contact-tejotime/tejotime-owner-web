// End-to-end smoke test for MailCRM sending (docs/mailcrm.md, Phase 3): a real campaign goes through
// the queue planner and the send worker to an SMTP server, then tracking, unsubscribe, threading,
// bounces, a refused login and test mode are checked, over real HTTP against a running API and a
// migrated throwaway database, which this script also reads and writes.
//
// No email can leave the machine: the stand-in SMTP server on 127.0.0.1 (smoke-mailcrm-lib.mjs)
// receives everything, and the API under test points MAILCRM_SMTP_HOST there.
//
// RUNNING IT: start the API exactly as for smoke-mailcrm.mjs (see its header), plus
//   MAILCRM_MODE=development MAILCRM_PUBLIC_BASE_URL=http://localhost:8081
// then
//   SMOKE_BASE_URL=http://localhost:8081/api/v1 SMOKE_DATABASE_URL=<the same throwaway> node scripts/smoke-mailcrm-send.mjs
//
// Run it on a freshly started API, or at least 15 minutes after smoke-mailcrm.mjs: that script's
// wrong-password checks put wrongpw@fake.test into the sender's 15-minute login cooldown, which is
// kept in the API's memory (credentials.ts), so the "refused login pauses its mailbox" step below
// never gets its send and the whole SENDING wait times out (seen 2026-12-11, run straight after it).
// smoke-mailcrm-campaigns.mjs does the same with its test send from wrongpw@fake.test (any refused
// login starts the cooldown, transport.ts), so don't run the two together either (seen 2026-12-14).
//
// It takes about 10 minutes: the mailbox waits a minute between two sends, and the sender looks for
// due emails once a minute, exactly as in production. Each campaign it creates is deleted at the
// end; both env mailboxes are put back to 50 a day, 5 minutes apart, 180 s jitter, not paused, and
// test mode and the pre-send hook are switched off again. The hook it uses listens on 127.0.0.1.
//
// What it proves:
//   - adding leads plans them (one slot per lead per step, a minute apart, in the window, on the
//     campaign's mailbox); a full rebuild leaves no lead with two slots for one step;
//   - the sender sends each first email at its time, with the lead's name and custom fields, the
//     preview text, the open pixel, tracked links (but not the unsubscribe link), List-Unsubscribe and
//     one-click headers; the Message-ID is logged; the enrollment becomes "contacted";
//   - an open is recorded once (repeat within 5 s ignored), a click redirects and is recorded, an
//     unknown click token is 404; unsubscribe (GET and the one-click POST) stops the lead and drops
//     its next email; an invalid unsubscribe link is 404;
//   - a follow-up with no subject is sent as "Re: <first subject>" in the same thread (In-Reply-To,
//     References) with the first email quoted, and completes the lead;
//   - a recipient the server refuses becomes "bounced" with no log and no slots left;
//   - the sent emails make no notification (nor a notification job), while the open and the bounce
//     still do (owner, 2026-12-11);
//   - a mailbox whose password the server refuses is paused; its lead stays active, nothing is logged;
//   - Schedule, status and Queue APIs report all of it;
//   - the sending settings: test mode, scheduling strategy, time offset, pre-send hook;
//   - the pre-send hook is asked (signed, with the lead's contact fields) and its allow / deny / hold
//     are obeyed: sent / paused with no email left / kept, and recorded on the lead;
//   - test mode records a send without delivering anything;
//   - the daily limit is counted on the campaign's own day, not the UTC day (2026-12-21): sends
//     logged in today's UTC day but before the campaign's day began don't hold its email back.
//     SMOKE_ONLY=sender-day runs just this check (a few minutes), e.g. against the code before the fix.
//     It needs the clock past 01:05 UTC.
import { createHmac } from 'node:crypto';
import http from 'node:http';
import {
  BAD_MAILBOX,
  BASE,
  MAILBOX,
  call,
  checks,
  mc,
  openSmokeDb,
  ownerLogin,
  parseMail,
  releaseBatches,
  sleep,
  standInSmtp,
  waitFor,
} from './smoke-mailcrm-lib.mjs';

const { db, q } = openSmokeDb();
const t = checks();
const ok = t.ok;
const smtp = standInSmtp();

const run = String(Date.now()).slice(-7);
const LEAD1 = `lead1-${run}@fake.test`;
const LEAD2 = `lead2-${run}@fake.test`;
const BOUNCER = `bounce-${run}@fake.test`;
const AUTHFAIL = `authfail-${run}@fake.test`;
const SIMULATED = `sim-${run}@fake.test`;
const HOOK_ALLOW = `allow-${run}@fake.test`;
const HOOK_DENY = `deny-${run}@fake.test`;
const HOOK_HOLD = `hold-${run}@fake.test`;
const HOOK_SECRET = `hook-secret-${run}`;
const PUBLIC = `${BASE}/public/mailcrm`;

const stripIds = (v) => String(v ?? '').replace(/[<>\s]/g, '');
const mailTo = (addr) => smtp.received.filter((m) => m.to.some((t) => t.toLowerCase().includes(addr)));
const created = [];
let owner;
let box;
let badBox;

async function enrollmentOf(campaignId, email) {
  const [r] = await q(
    `select cl.id, cl.enrollment_status as status from mailcrm_campaign_lead cl join mailcrm_lead l on l.id = cl.lead_id
      where cl.campaign_id = $1 and l.email = $2`,
    [campaignId, email],
  );
  return r;
}

async function logsOf(campaignId, email) {
  return q(
    `select e.* from mailcrm_email_log e join mailcrm_lead l on l.id = e.lead_id
      where e.campaign_id = $1 and l.email = $2 order by e.step_position`,
    [campaignId, email],
  );
}

// The owner's pre-send hook, standing in: deny-… is denied, hold-… held for an hour, anything else allowed.
const hookCalls = [];
const hookServer = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    hookCalls.push({ headers: req.headers, body });
    const email = (() => {
      try {
        return JSON.parse(body).lead?.email ?? '';
      } catch {
        return '';
      }
    })();
    const answer = email.startsWith('deny-')
      ? { decision: 'deny', reason: 'Existing customer', reference: 'CRM-1' }
      : email.startsWith('hold-')
        ? { decision: 'hold', reason: 'Ask later', retry_after_seconds: 3600 }
        : { decision: 'allow' };
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(answer));
  });
});

async function newCampaign(name, mailboxId, steps, extra = {}) {
  const c = await mc('POST', '/campaigns', {
    token: owner,
    body: {
      name,
      mailboxIds: [mailboxId],
      sendingDays: [0, 1, 2, 3, 4, 5, 6],
      sendingHoursStart: '00:00',
      sendingHoursEnd: '24:00',
      timezone: 'UTC',
      trackOpens: true,
      trackClicks: true,
      // Batches by hand (Send now): automatic batches (0064) are smoke-mailcrm-batches.mjs's.
      batchAuto: false,
      ...extra,
    },
  });
  if (c.status !== 201) throw new Error(`campaign create failed: ${c.status} ${JSON.stringify(c.json)}`);
  created.push(c.json.id);
  for (const s of steps) {
    const r = await mc('POST', `/campaigns/${c.json.id}/steps`, { token: owner, body: s });
    if (r.status !== 201 && r.status !== 200) throw new Error(`step create failed: ${r.status} ${JSON.stringify(r.json)}`);
  }
  return c.json.id;
}

async function main() {
  await smtp.listen();
  const now = new Date();
  if (now.getUTCHours() === 23 && now.getUTCMinutes() >= 50) {
    console.log('It is just before midnight UTC: the first emails would move to tomorrow. Run this after 00:00 UTC.');
    t.fail++;
    return;
  }

  console.log('\nSETUP');
  const login = await ownerLogin();
  ok(login.status === 200 && login.token, `the platform owner logs in (${login.status})`);
  owner = login.token;
  const boxes = (await mc('GET', '/mailboxes', { token: owner })).json;
  box = boxes.find((m) => m.email === MAILBOX);
  badBox = boxes.find((m) => m.email === BAD_MAILBOX);
  if (!box || !badBox) throw new Error('the env mailboxes are missing: start the API with the MAILCRM_MAILBOXES in smoke-mailcrm.mjs');
  for (const m of [box, badBox]) {
    if (m.paused) await mc('POST', `/mailboxes/${m.id}/unpause`, { token: owner });
    const p = await mc('PATCH', `/mailboxes/${m.id}`, {
      token: owner,
      body: { maxPerDay: 50, waitMinutes: 1, jitterSeconds: 0, rampUpEnabled: false },
    });
    ok(p.status === 200 && p.json.waitMinutes === 1 && p.json.jitterSeconds === 0, `${m.email}: one minute between sends, no jitter (${p.status})`);
  }
  await q(`delete from mailcrm_setting where key = 'test_mode'`);

  // The sender's day check runs first, before any other campaign plans on the mailbox: the run's UTC
  // campaigns plan their next sends from 00:00 UTC tomorrow, which on its UTC−1 clock is 23:00 today,
  // and those took the two sends of room it leaves (failed that way on 2026-12-21, in a full run).
  // SMOKE_ONLY=sender-day runs just this check: a few minutes, for a before/after run.
  await senderDay();
  if (process.env.SMOKE_ONLY === 'sender-day') return;

  const campaignA = await newCampaign(`Smoke send ${run}`, box.id, [
    {
      subject: 'Quick question for {{name}}',
      body: '<p>Hi {{name}},</p><p>Have a look at <a href="https://example.com/pricing">our pricing</a> for {{company}}.</p><p><a href="{{unsubscribe_link}}">Unsubscribe</a></p>',
      previewText: 'A short note before the weekend',
    },
    // No subject: a reply in the first email's thread. A day later, so it waits in the queue.
    { subject: '', body: 'Just following up, {{name}}.', waitDays: 1 },
  ]);
  const campaignB = await newCampaign(`Smoke refused login ${run}`, badBox.id, [{ subject: 'Hello {{name}}', body: 'Hi there.' }]);
  ok(true, `two campaigns: ${campaignA} on ${MAILBOX}, ${campaignB} on ${BAD_MAILBOX}`);

  console.log('\nPLANNING');
  const add = await mc('POST', `/campaigns/${campaignA}/leads`, {
    token: owner,
    body: [
      { email: LEAD1, name: 'Lead One', customData: { company: 'Acme' } },
      { email: LEAD2, name: 'Lead Two', customData: { company: 'Globex' } },
      { email: BOUNCER, name: 'Nobody', customData: { company: 'Void' } },
    ],
  });
  ok(add.status === 200 && add.json.added === 3 && add.json.queuedForScheduling === 0, `3 leads added; they wait for their batch (${add.status}, ${add.json.added})`);
  // Since batches (0060) a new lead waits for its batch's time: Send now hands them to the planner.
  const sentA = await releaseBatches(owner, campaignA);
  ok(sentA === 3, `Send now on their batch sends the 3 leads to the planner (${sentA})`);
  const addB = await mc('POST', `/campaigns/${campaignB}/leads`, { token: owner, body: [{ email: AUTHFAIL, name: 'Auth Fail' }] });
  ok(addB.status === 200 && addB.json.added === 1, `1 lead added to the refused-login campaign (${addB.status})`);
  await releaseBatches(owner, campaignB);

  const planned = await waitFor(async () => {
    const [r] = await q(
      `select (select count(*) from mailcrm_queue_slot where campaign_id = $1)::int as a,
              (select count(*) from mailcrm_queue_slot where campaign_id = $2)::int as b`,
      [campaignA, campaignB],
    );
    return r.a + (await q(`select count(*)::int as n from mailcrm_email_log where campaign_id = $1`, [campaignA]))[0].n >= 6 && r.b >= 1 ? r : null;
  }, 60_000);
  ok(!!planned, `every lead is planned: a slot per step (${JSON.stringify(planned)})`);

  const queue = await mc('GET', `/campaigns/${campaignA}/queue`, { token: owner });
  ok(queue.status === 200 && Array.isArray(queue.json), `the Queue tab lists the slots (${queue.status})`);
  const firsts = (queue.json ?? []).filter((s) => s.stepPosition === 0).sort((a, b) => a.scheduledAt.localeCompare(b.scheduledAt));
  const seconds = (queue.json ?? []).filter((s) => s.stepPosition === 1);
  const today = new Date().toISOString().slice(0, 10);
  ok(firsts.every((s) => s.scheduledDate === today && s.mailboxEmail === MAILBOX), `first emails are today, on ${MAILBOX}`);
  const gaps = firsts.slice(1).map((s, i) => Date.parse(s.scheduledAt) - Date.parse(firsts[i].scheduledAt));
  ok(gaps.every((g) => g >= 60_000), `first emails are at least a minute apart (${gaps.map((g) => g / 1000).join(', ')} s)`);
  // The refused recipient may already have bounced (and lost its follow-up) by now.
  ok(seconds.length >= 2 && seconds.every((s) => s.scheduledDate > today), `follow-ups wait for a later day (${seconds.map((s) => s.scheduledDate).join(', ')})`);
  ok(firsts.every((s) => Date.parse(s.scheduledAt) > Date.now() - 120_000), 'nothing is planned in the past');

  const paged = await mc('GET', `/campaigns/${campaignA}/queue?page=1&pageSize=2`, { token: owner });
  ok(paged.status === 200 && paged.json.items?.length <= 2 && typeof paged.json.total === 'number', `paged on request: {items, total, hasMore} (${paged.status})`);
  const summary = await mc('GET', `/campaigns/${campaignA}/queue/summary`, { token: owner });
  ok(summary.status === 200 && summary.json.totalLeads === 3 && summary.json.incompleteLeads === 0, `queue summary: 3 leads, none missing a step (${summary.status})`);

  const rebuild = await mc('POST', '/schedule/recalculate-all?sync=true', { token: owner });
  ok(rebuild.status === 200 && rebuild.json.ok === true && rebuild.json.mode === 'v2', `a full rebuild runs inline (${rebuild.status}, ${rebuild.json.totalSlots} slots)`);
  const dupes = await q(
    `select campaign_lead_id, step_position from mailcrm_queue_slot where campaign_id = any($1::uuid[])
      group by 1, 2 having count(*) > 1`,
    [[campaignA, campaignB]],
  );
  ok(dupes.length === 0, 'after the rebuild no lead has two slots for one step');
  const queued = await mc('POST', '/schedule/recalculate-all', { token: owner });
  ok(queued.status === 202 && queued.json.accepted === true, `a background rebuild is accepted (${queued.status})`);
  const campaignQueued = await mc('POST', `/campaigns/${campaignA}/recalculate-queue`, { token: owner });
  ok(campaignQueued.status === 202 && campaignQueued.json.queued === true, `a campaign rebuild is accepted (${campaignQueued.status})`);

  console.log('\nSENDING (the sender looks once a minute; this takes a few minutes)');
  const sent = await waitFor(async () => {
    const l1 = (await logsOf(campaignA, LEAD1)).filter((l) => l.message_id);
    const l2 = (await logsOf(campaignA, LEAD2)).filter((l) => l.message_id);
    const bounced = (await enrollmentOf(campaignA, BOUNCER))?.status === 'bounced';
    const [paused] = await q('select paused from mailcrm_mailbox where id = $1', [badBox.id]);
    return l1.length && l2.length && bounced && paused.paused ? { l1: l1[0], l2: l2[0] } : null;
  }, 6 * 60_000, 3000);
  ok(!!sent, 'both first emails went out, the refused recipient bounced and the refused login paused its mailbox');
  if (!sent) throw new Error('the sends did not happen in time: see the API log');

  const mail1 = mailTo(LEAD1)[0];
  ok(!!mail1, 'the SMTP server received the first email to lead 1');
  const m1 = parseMail(mail1?.data ?? '');
  ok(m1.headers.subject === 'Quick question for Lead One', `subject with the lead's name: "${m1.headers.subject}"`);
  ok(/"?Smoke Sender"? <smoke@fake\.test>/.test(m1.headers.from ?? ''), `from the mailbox with its name: ${m1.headers.from}`);
  ok(stripIds(m1.headers['message-id']) === stripIds(sent.l1.message_id), 'the Message-ID sent is the one logged');
  ok(m1.body.includes('for Acme') && m1.body.includes('A short note before the weekend'), 'custom field and preview text in the body');
  ok(m1.body.includes(`/public/mailcrm/o/${sent.l1.open_token}`), 'the open pixel is in the body');
  const unsubHeader = /<([^>]+\/public\/mailcrm\/u\/([A-Za-z0-9_-]+))>/.exec(m1.headers['list-unsubscribe'] ?? '');
  ok(!!unsubHeader, `List-Unsubscribe points at the unsubscribe page: ${m1.headers['list-unsubscribe']}`);
  ok(m1.headers['list-unsubscribe-post'] === 'List-Unsubscribe=One-Click', 'one-click unsubscribe header');
  const links = await q('select token, original_url from mailcrm_tracked_link where email_log_id = $1', [sent.l1.id]);
  const pricing = links.find((l) => l.original_url === 'https://example.com/pricing');
  ok(!!pricing && m1.body.includes(`/public/mailcrm/c/${pricing.token}`), 'the pricing link is tracked');
  ok(!links.some((l) => l.original_url.includes('/public/mailcrm/u/')) && unsubHeader && m1.body.includes(`/u/${unsubHeader[2]}`), 'the unsubscribe link is not wrapped in a tracked link');
  ok(sent.l1.step_position === 0 && sent.l1.subject === 'Quick question for Lead One' && !sent.l1.body.includes('/o/'), 'the log keeps the step, subject and the body before tracking');
  ok((await enrollmentOf(campaignA, LEAD1)).status === 'contacted', 'lead 1 is now "contacted"');

  const bouncer = await enrollmentOf(campaignA, BOUNCER);
  ok(bouncer.status === 'bounced', 'the refused recipient is "bounced"');
  ok((await q('select 1 from mailcrm_queue_slot where campaign_lead_id = $1', [bouncer.id])).length === 0, 'and has no slots left');
  ok((await logsOf(campaignA, BOUNCER)).length === 0 && mailTo(BOUNCER).length === 0, 'and no log; the server accepted nothing for it');

  // Its slot stays until the next rebuild, which leaves a paused mailbox out of the plan.
  ok((await enrollmentOf(campaignB, AUTHFAIL)).status === 'active', 'the lead behind a refused login is still "active", not bounced');
  ok((await q('select 1 from mailcrm_email_log where campaign_id = $1', [campaignB])).length === 0 && mailTo(AUTHFAIL).length === 0, 'with no log and nothing delivered');

  console.log('\nTRACKING');
  const pixel = await call('GET', `/public/mailcrm/o/${sent.l1.open_token}`, { raw: true });
  ok(pixel.status === 200 && /image\/gif/.test(pixel.headers.get('content-type') ?? '') && /no-store/.test(pixel.headers.get('cache-control') ?? ''), `the pixel is a GIF, not cached (${pixel.status})`);
  await call('GET', `/public/mailcrm/o/${sent.l1.open_token}`, { raw: true });
  const opens = await q('select count(*)::int as n from mailcrm_email_open where email_log_id = $1', [sent.l1.id]);
  const [afterOpen] = await q('select opened, clicked from mailcrm_email_log where id = $1', [sent.l1.id]);
  ok(afterOpen.opened === true && opens[0].n === 1, `opened, counted once for two loads within 5 s (${opens[0].n})`);
  const bogusPixel = await call('GET', '/public/mailcrm/o/nope', { raw: true });
  ok(bogusPixel.status === 200, 'an unknown pixel still answers with the GIF');

  const click = await call('GET', `/public/mailcrm/c/${pricing?.token}`, { raw: true });
  ok(click.status === 302 && click.headers.get('location') === 'https://example.com/pricing', `a click redirects to the real link (${click.status})`);
  const [afterClick] = await q('select clicked from mailcrm_email_log where id = $1', [sent.l1.id]);
  const clicks = await q('select count(*)::int as n from mailcrm_email_click where email_log_id = $1', [sent.l1.id]);
  ok(afterClick.clicked === true && clicks[0].n === 1, 'the click is recorded');
  ok((await call('GET', '/public/mailcrm/c/not-a-token', { raw: true })).status === 404, 'an unknown click token is 404');

  console.log('\nNOTIFICATIONS (a sent email makes none: owner, 2026-12-11)');
  // The open and the bounce still notify: wait for those, so the dispatch jobs of the earlier sends
  // have long run by the time the sent ones are counted.
  const notes = await waitFor(async () => {
    const rows = await q(`select event from mailcrm_notification where campaign_id = $1`, [campaignA]);
    const events = rows.map((r) => r.event);
    return events.includes('email.opened') && events.includes('email.bounced') ? events : null;
  }, 90_000, 3000);
  ok(!!notes, `the open and the bounce made notifications (${(notes ?? []).join(', ')})`);
  ok(!!notes && !notes.includes('email.sent'), 'no "Email sent" notification for the emails sent');
  const sentJobs = await q(
    `select count(*)::int as n from mailcrm_job
      where kind = 'notification_dispatch' and payload->>'event' = 'email.sent' and payload->'data'->>'campaign_id' = $1`,
    [campaignA],
  );
  ok(sentJobs[0].n === 0, `and no notification job was even queued for them (${sentJobs[0].n})`);
  const sentLogs = await q(`select count(*)::int as n from mailcrm_email_log where campaign_id = $1 and message_id is not null`, [campaignA]);
  ok(sentLogs[0].n >= 2, `while ${sentLogs[0].n} emails of that campaign were sent`);

  const m2 = parseMail(mailTo(LEAD2)[0]?.data ?? '');
  const unsub2 = /\/public\/mailcrm\/u\/([A-Za-z0-9_-]+)/.exec(m2.headers['list-unsubscribe'] ?? '')?.[1];
  const lead2 = await enrollmentOf(campaignA, LEAD2);
  ok(!!unsub2 && (await q('select 1 from mailcrm_queue_slot where campaign_lead_id = $1', [lead2.id])).length === 1, 'lead 2 has its own unsubscribe link and a follow-up waiting');
  const page = await call('GET', `/public/mailcrm/u/${unsub2}`, { raw: true });
  ok(page.status === 200 && /unsubscribed/i.test(page.text), `the unsubscribe page confirms (${page.status})`);
  ok((await enrollmentOf(campaignA, LEAD2)).status === 'unsubscribed', 'lead 2 is "unsubscribed"');
  ok((await q('select 1 from mailcrm_queue_slot where campaign_lead_id = $1', [lead2.id])).length === 0, 'and its follow-up is dropped');
  const oneClick = await fetch(`${PUBLIC}/u/${unsub2}`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: 'List-Unsubscribe=One-Click',
  });
  ok(oneClick.status === 200, `the one-click POST answers 200 when already unsubscribed (${oneClick.status})`);
  ok((await call('GET', '/public/mailcrm/u/not-a-token', { raw: true })).status === 404, 'an invalid unsubscribe link is 404');
  const preview = await call('GET', '/public/mailcrm/u/preview', { raw: true });
  ok(preview.status === 200 && /preview/i.test(preview.text), 'the preview placeholder link changes nothing');

  console.log('\nTHREADED FOLLOW-UP');
  // The follow-up is planned for tomorrow; bring it forward instead of waiting a day.
  const lead1 = await enrollmentOf(campaignA, LEAD1);
  const moved = await q(
    `update mailcrm_queue_slot set scheduled_date = (now() at time zone 'UTC')::date, scheduled_at = now() + interval '5 seconds'
      where campaign_lead_id = $1 and step_position = 1 returning id`,
    [lead1.id],
  );
  ok(moved.length === 1, "lead 1's follow-up is brought forward to now");
  const follow = await waitFor(async () => (await logsOf(campaignA, LEAD1)).find((l) => l.step_position === 1 && l.message_id), 3 * 60_000, 3000);
  ok(!!follow, 'the follow-up went out');
  const mailF = mailTo(LEAD1).find((m) => parseMail(m.data).headers.subject?.startsWith('Re:'));
  const f = parseMail(mailF?.data ?? '');
  ok(f.headers.subject === 'Re: Quick question for Lead One', `subject "Re: " + the first subject: "${f.headers.subject}"`);
  ok(stripIds(f.headers['in-reply-to']) === stripIds(sent.l1.message_id), 'In-Reply-To is the first email');
  ok((f.headers.references ?? '').includes(stripIds(sent.l1.message_id)), 'References carries the first email');
  ok(f.body.includes('Just following up, Lead One.') && /wrote:/.test(f.body) && f.body.includes('for Acme'), 'the first email is quoted under the follow-up');
  ok(follow && stripIds(follow.thread_id) === stripIds(sent.l1.thread_id), 'logged in the same thread');
  ok((await enrollmentOf(campaignA, LEAD1)).status === 'completed', 'lead 1 completed the sequence');

  console.log('\nSCHEDULE APIS');
  const sentList = await mc('GET', `/schedule/sent?campaignId=${campaignA}&daysBack=1`, { token: owner });
  ok(sentList.status === 200 && Array.isArray(sentList.json) && sentList.json.length === 3, `Sent lists the 3 emails of the campaign (${sentList.status}, ${sentList.json.length})`);
  const detail = await mc('GET', `/schedule/sent/${sent.l1.id}`, { token: owner });
  ok(detail.status === 200 && detail.json.opens?.length === 1 && detail.json.clicks?.length === 1 && detail.json.body.includes('Acme'), `the sent detail has the body, open and click (${detail.status})`);
  const scheduled = await mc('GET', '/schedule/scheduled?daysAhead=0', { token: owner });
  ok(scheduled.status === 200 && Array.isArray(scheduled.json), `Scheduled answers (${scheduled.status}, ${scheduled.json.length})`);
  const stats = await mc('GET', '/schedule/stats', { token: owner });
  ok(stats.status === 200, `stats answer (${stats.status})`);
  const status = await mc('GET', '/schedule/status', { token: owner });
  ok(status.status === 200 && status.json.testMode === false && status.json.sender?.running === true && status.json.queueMode === 'v2', `status: sender running, v2 queue, not test mode (${status.status})`);
  ok(status.json.globalRecalcFinishedAt && (status.json.nextSendAt === null || Date.parse(status.json.nextSendAt) > 0), `status knows the last rebuild and the next send (${status.json.nextSendAt})`);
  const devOpen = await mc('POST', `/schedule/sent/${sent.l2.id}/open`, { token: owner, body: {} });
  ok(devOpen.status === 200, `development mode can record an open by hand (${devOpen.status})`);

  console.log('\nSETTINGS');
  const strategy = await mc('GET', '/settings/scheduling-strategy', { token: owner });
  ok(strategy.status === 200 && strategy.json.schedulingStrategy === 'priority', `scheduling strategy: priority (${strategy.status})`);
  const badStrategy = await mc('POST', '/settings/scheduling-strategy', { token: owner, body: { schedulingStrategy: 'random' } });
  ok(badStrategy.status === 400, `an unknown strategy: 400 (${badStrategy.status})`);
  const setStrategy = await mc('POST', '/settings/scheduling-strategy', { token: owner, body: { schedulingStrategy: 'priority' } });
  ok(setStrategy.status === 200 && setStrategy.json.ok === true, `saving the strategy rebuilds the queue (${setStrategy.status})`);
  const offset = await mc('GET', '/settings/time-offset', { token: owner });
  ok(offset.status === 200 && offset.json.timeOffsetDays === 0, `time offset: 0 days (${offset.status})`);
  const testOff = await mc('GET', '/settings/test-mode', { token: owner });
  ok(testOff.status === 200 && testOff.json.testMode === false, `test mode: off (${testOff.status})`);

  console.log('\nPRE-SEND HOOK');
  await new Promise((r) => hookServer.listen(0, '127.0.0.1', r));
  const hookUrl = `http://127.0.0.1:${hookServer.address().port}/hook`;
  const notHttps = await mc('POST', '/settings/pre-send-hook', { token: owner, body: { url: 'http://hooks.example.com/x' } });
  ok(notHttps.status === 400, `a plain-http hook elsewhere than localhost: 400 (${notHttps.status})`);
  const privateHook = await mc('POST', '/settings/pre-send-hook', { token: owner, body: { url: 'https://10.0.0.5/hook' } });
  ok(privateHook.status === 400, `a hook on a private address: 400 (${privateHook.status})`);
  const savedHook = await mc('POST', '/settings/pre-send-hook', {
    token: owner,
    body: { url: hookUrl, secret: HOOK_SECRET, onError: 'allow', scope: 'first', fields: 'contact' },
  });
  ok(savedHook.status === 200 && savedHook.json.url === hookUrl && savedHook.json.secretSet === true && savedHook.json.fields === 'contact', `the hook is saved (${savedHook.status})`);
  const hookView = await mc('GET', '/settings/pre-send-hook', { token: owner });
  ok(hookView.status === 200 && !JSON.stringify(hookView.json).includes(HOOK_SECRET), 'its secret is never shown');
  const [storedHook] = await q(`select value::text as v from mailcrm_setting where key = 'pre_send_hook'`);
  ok(storedHook && !storedHook.v.includes(HOOK_SECRET), 'nor stored in clear');

  const campaignD = await newCampaign(`Smoke hook ${run}`, box.id, [{ subject: 'Checked {{name}}', body: 'Only if the hook says so.' }]);
  const addD = await mc('POST', `/campaigns/${campaignD}/leads`, {
    token: owner,
    body: [
      { email: HOOK_ALLOW, name: 'Allowed One', customData: { company: 'Allowed Ltd' } },
      { email: HOOK_DENY, name: 'Denied One', customData: { company: 'Customer Inc' } },
      { email: HOOK_HOLD, name: 'Held One' },
    ],
  });
  ok(addD.status === 200 && addD.json.added === 3, `3 leads added behind the hook (${addD.status})`);
  await releaseBatches(owner, campaignD);
  const hookDone = await waitFor(async () => {
    const leads = await q(
      `select l.email, l.pre_send_decision as d, l.pre_send_check as c, cl.id as cl, cl.sending_paused as paused
         from mailcrm_lead l join mailcrm_campaign_lead cl on cl.lead_id = l.id where cl.campaign_id = $1`,
      [campaignD],
    );
    const by = Object.fromEntries(leads.map((l) => [l.email, l]));
    const sentAllow = (await logsOf(campaignD, HOOK_ALLOW)).some((l) => l.message_id);
    return sentAllow && by[HOOK_DENY]?.d === 'deny' && by[HOOK_HOLD]?.d === 'hold' ? by : null;
  }, 5 * 60_000, 3000);
  ok(!!hookDone, 'the hook was asked for all three');
  if (hookDone) {
    ok(mailTo(HOOK_ALLOW).length === 1 && hookDone[HOOK_ALLOW].d === 'allow', '"allow": sent, and recorded on the lead');
    ok(hookDone[HOOK_DENY].paused === true && mailTo(HOOK_DENY).length === 0, '"deny": nothing sent, the lead is paused in the campaign');
    ok((await q('select 1 from mailcrm_queue_slot where campaign_lead_id = $1', [hookDone[HOOK_DENY].cl])).length === 0, '"deny": its queued email is dropped');
    ok(hookDone[HOOK_DENY].c?.reason === 'Existing customer' && hookDone[HOOK_DENY].c?.reference === 'CRM-1' && hookDone[HOOK_DENY].c?.host === '127.0.0.1', '"deny": the reason and reference are kept on the lead');
    ok(mailTo(HOOK_HOLD).length === 0 && (await q('select 1 from mailcrm_queue_slot where campaign_lead_id = $1', [hookDone[HOOK_HOLD].cl])).length === 1, '"hold": nothing sent, its email stays queued');
    ok(Date.parse(hookDone[HOOK_HOLD].c?.retryAt) - Date.parse(hookDone[HOOK_HOLD].c?.checkedAt) === 3_600_000, '"hold": asked again in an hour, as it said');
  }
  const calls = hookCalls.map((c) => ({ ...c, json: JSON.parse(c.body) }));
  const signed = calls.every(
    (c) => c.headers['x-mailcrm-signature'] === `v1=${createHmac('sha256', HOOK_SECRET).update(`${c.headers['x-mailcrm-timestamp']}.${c.body}`).digest('hex')}`,
  );
  ok(calls.length >= 3 && signed, `every request is signed with the secret (${calls.length} requests)`);
  const allowCall = calls.find((c) => c.json.lead?.email === HOOK_ALLOW);
  ok(allowCall?.json.event === 'pre_send' && allowCall.json.lead.name === 'Allowed One' && allowCall.json.lead.company === 'Allowed Ltd' && allowCall.json.campaign?.id === campaignD,
    'the request carries the lead\'s contact fields and the campaign');
  const before = hookCalls.length;
  await sleep(65_000); // one more scan: the held lead is not asked again before its retry time
  ok(hookCalls.length === before, `the held lead is not asked again within its hour (${hookCalls.length - before} new requests)`);
  const offHook = await mc('POST', '/settings/pre-send-hook', { token: owner, body: { url: '' } });
  ok(offHook.status === 200 && offHook.json.url === '' && offHook.json.secretSet === true, 'an empty URL turns the hook off (the secret is kept)');

  console.log('\nTEST MODE');
  const testOn = await mc('POST', '/settings/test-mode', { token: owner, body: { testMode: true } });
  ok(testOn.status === 200 && testOn.json.testMode === true, `test mode switched on (${testOn.status})`);
  const statusT = await mc('GET', '/schedule/status', { token: owner });
  ok(statusT.json.testMode === true, 'status shows test mode');
  const campaignC = await newCampaign(`Smoke test mode ${run}`, box.id, [{ subject: 'Simulated {{name}}', body: 'Nobody gets this.' }]);
  const addC = await mc('POST', `/campaigns/${campaignC}/leads`, { token: owner, body: [{ email: SIMULATED, name: 'Sim' }] });
  ok(addC.status === 200 && addC.json.added === 1, `a lead added to a third campaign (${addC.status})`);
  await releaseBatches(owner, campaignC);
  const sim = await waitFor(async () => (await logsOf(campaignC, SIMULATED)).find((l) => l.message_id), 3 * 60_000, 3000);
  ok(!!sim && /@test\.local>$/.test(sim.message_id) && /^test-thread-/.test(sim.thread_id ?? ''), `the send is recorded as simulated (${sim?.message_id}, ${sim?.thread_id})`);
  ok(mailTo(SIMULATED).length === 0, 'and nothing reached the SMTP server');
}

/**
 * The sender counts a mailbox's daily limit on the campaign's own day, the day the planner fills,
 * not the UTC day (2026-12-21, time.ts sendDayBounds). A New York campaign's evening sends fell in
 * the next UTC day, so the limit was reached early there and mail planned for the day was held back.
 *
 * Here the campaign is on Etc/GMT+1 (UTC−1), whose day starts at 01:00 UTC. Five sends are logged
 * between 00:00 and 01:00 UTC: in today's UTC day, but in the campaign's previous day. The limit is
 * set to what the campaign's day has used + 2. Counted on the UTC day (the code before the fix) the
 * mailbox is full and the email is held (`daily_limit`); counted on the campaign's day it goes.
 */
async function senderDay() {
  console.log("\nTHE SENDER'S DAY (the daily limit is counted on the campaign's day, not the UTC day)");
  const now = new Date();
  const utcStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const localStart = new Date(utcStart.getTime() + 3_600_000);
  if (now.getTime() - localStart.getTime() < 5 * 60_000) {
    console.log('  It is before 01:05 UTC: Etc/GMT+1 has not started its day yet. Run this after 01:05 UTC.');
    t.fail++;
    return;
  }
  // The five sends belong to a campaign that never starts, and its one lead.
  const holder = await newCampaign(`Smoke sender day log ${run}`, box.id, [{ subject: 'Never', body: 'Never sent.' }], { paused: true });
  const filler = `dayfill-${run}@fake.test`;
  const addF = await mc('POST', `/campaigns/${holder}/leads`, { token: owner, body: [{ email: filler, name: 'Filler' }] });
  if (addF.status !== 200) throw new Error(`filler lead: ${addF.status}`);
  const [fillerLead] = await q('select id from mailcrm_lead where email = $1', [filler]);
  await q(
    `insert into mailcrm_email_log (campaign_id, lead_id, mailbox_id, step_position, subject, sent_at)
     select $1, $2, $3, 0, 'seeded by smoke-mailcrm-send', $4::timestamptz + g * interval '1 minute' from generate_series(1, 5) g`,
    [holder, fillerLead.id, box.id, utcStart],
  );
  const count = async (from) =>
    (await q('select count(*)::int as n from mailcrm_email_log where mailbox_id = $1 and sent_at >= $2', [box.id, from]))[0].n;
  const inDay = await count(localStart);
  const inUtc = await count(utcStart);
  const limit = inDay + 2;
  const lim = await mc('PATCH', `/mailboxes/${box.id}`, { token: owner, body: { maxPerDay: limit } });
  ok(lim.status === 200 && inUtc >= limit && inDay < limit, `the mailbox's UTC day is full (${inUtc} of ${limit}) while the campaign's day has room (${inDay})`);

  const campaignD = await newCampaign(`Smoke sender day ${run}`, box.id, [{ subject: 'Your day, {{name}}', body: 'Counted on your day.' }], {
    timezone: 'Etc/GMT+1',
  });
  const dayLead = `day-${run}@fake.test`;
  const addD = await mc('POST', `/campaigns/${campaignD}/leads`, { token: owner, body: [{ email: dayLead, name: 'Day' }] });
  ok(addD.status === 200 && addD.json.added === 1, `a lead in a campaign on Etc/GMT+1 (${addD.status})`);
  ok((await releaseBatches(owner, campaignD)) === 1, 'Send now hands it to the planner');
  const sentDay = await waitFor(async () => (await logsOf(campaignD, dayLead)).find((l) => l.message_id) ?? null, 4 * 60_000, 3000);
  ok(!!sentDay, "its email goes: the five sends before the campaign's day began don't count toward it");
  ok(mailTo(dayLead).length === 1, 'and reaches the SMTP server');
  await mc('PATCH', `/mailboxes/${box.id}`, { token: owner, body: { maxPerDay: 50 } });
}

async function cleanup() {
  try {
    await q(`delete from mailcrm_setting where key in ('test_mode', 'pre_send_hook')`);
    hookServer.close();
    if (!owner) return;
    for (const id of created) await mc('DELETE', `/campaigns/${id}`, { token: owner });
    for (const m of [box, badBox].filter(Boolean)) {
      const [row] = await q('select paused from mailcrm_mailbox where id = $1', [m.id]);
      if (row?.paused) await mc('POST', `/mailboxes/${m.id}/unpause`, { token: owner });
      await mc('PATCH', `/mailboxes/${m.id}`, { token: owner, body: { maxPerDay: 50, waitMinutes: 5, jitterSeconds: 180, rampUpEnabled: false } });
    }
    const left = await q('select count(*)::int as n from mailcrm_campaign where id = any($1::uuid[])', [created]);
    console.log(`\nCleaned up: ${created.length - left[0].n}/${created.length} campaigns deleted; mailboxes, test mode and the hook restored.`);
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
