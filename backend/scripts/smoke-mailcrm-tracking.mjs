// Smoke test for where MailCRM's tracking links point (docs/mailcrm.md §Tracking domains and Beacon,
// Phase 7): the DNS setup (a mailbox's own hostname, the pending list a reverse proxy asks about,
// Verify, the guard that hides everything but tracking links on that hostname) and Beacon relays
// (connect, reuse, links registered before each email, the signed events coming back, Health's
// reconciliation, disconnect). Real HTTP against a running API and a migrated throwaway database.
//
// Nothing leaves the machine: the Beacon is a stand-in on 127.0.0.1:9197 (smoke-mailcrm-lib.mjs),
// reachable because the API runs in development mode, and mail goes to the stand-in SMTP server.
// The one exception is a DNS lookup of a name under .invalid, which no resolver answers.
//
// RUNNING IT: start the API as for smoke-mailcrm-send.mjs (MAILCRM_MODE=development,
// MAILCRM_PUBLIC_BASE_URL=http://localhost:8081, MAILCRM_SMTP_HOST=127.0.0.1 MAILCRM_SMTP_PORT=2526,
// the two smoke mailboxes in MAILCRM_MAILBOXES), then
//   SMOKE_BASE_URL=http://localhost:8081/api/v1 SMOKE_DATABASE_URL=<the same throwaway> node scripts/smoke-mailcrm-tracking.mjs
// About five minutes: the sender looks for due emails once a minute. Its campaigns are deleted at
// the end, both mailboxes go back to the app address (no domain, no Beacon), 50 a day, 5 minutes
// apart, 180 s jitter.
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
  standInBeacon,
  standInSmtp,
  waitFor,
} from './smoke-mailcrm-lib.mjs';

const { db, q } = openSmokeDb();
const t = checks();
const ok = t.ok;
const smtp = standInSmtp();
const run = String(Date.now()).slice(-7);
const SETUP = `setup-${run}`;
const beacon = standInBeacon(Number(process.env.SMOKE_BEACON_PORT ?? 9197), SETUP);
const DOMAIN = `track-${run}.example.com`;
const LEAD = `beacon-${run}@fake.test`;
const HELD = `held-${run}@fake.test`;
const api = new URL(BASE);
const created = [];
let owner;
let box;
let badBox;

/** A GET to the API with another Host header (fetch cannot set one). */
function getWithHost(path, host) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: api.hostname, port: api.port, path, method: 'GET', headers: { host } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, type: String(res.headers['content-type'] ?? ''), body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

const inboxIdOf = async (id) => Number((await q('select beacon_inbox_id from mailcrm_mailbox where id = $1', [id]))[0].beacon_inbox_id);
const health = async () => (await mc('GET', '/health?refresh=true', { token: owner })).json;
const healthOf = (h, id) => (h?.mailboxes ?? []).find((m) => m.id === id);

async function resetTracking(m) {
  const [row] = await q('select beacon_connected from mailcrm_mailbox where id = $1', [m.id]);
  if (row?.beacon_connected) await mc('POST', `/mailboxes/${m.id}/beacon/disconnect`, { token: owner });
  await mc('PATCH', `/mailboxes/${m.id}`, { token: owner, body: { trackingDomain: null } });
}

async function newCampaign(name, steps) {
  const c = await mc('POST', '/campaigns', {
    token: owner,
    body: {
      name,
      mailboxIds: [box.id],
      sendingDays: [0, 1, 2, 3, 4, 5, 6],
      sendingHoursStart: '00:00',
      sendingHoursEnd: '24:00',
      timezone: 'UTC',
      trackOpens: true,
      trackClicks: true,
    },
  });
  if (c.status !== 201) throw new Error(`campaign create failed: ${c.status} ${JSON.stringify(c.json)}`);
  created.push(c.json.id);
  for (const s of steps) await mc('POST', `/campaigns/${c.json.id}/steps`, { token: owner, body: s });
  return c.json.id;
}

const logOf = async (campaignId, email) =>
  (
    await q(
      `select e.* from mailcrm_email_log e join mailcrm_lead l on l.id = e.lead_id where e.campaign_id = $1 and l.email = $2 and e.message_id <> ''`,
      [campaignId, email],
    )
  )[0] ?? null;

async function main() {
  await smtp.listen();
  await beacon.listen();
  const now = new Date();
  if (now.getUTCHours() === 23 && now.getUTCMinutes() >= 50) {
    console.log('It is just before midnight UTC: the emails would move to tomorrow. Run this after 00:00 UTC.');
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
  if (!box || !badBox) throw new Error('the env mailboxes are missing: start the API with the smoke MAILCRM_MAILBOXES');
  for (const m of [box, badBox]) await resetTracking(m);
  if (box.paused) await mc('POST', `/mailboxes/${box.id}/unpause`, { token: owner });
  await mc('PATCH', `/mailboxes/${box.id}`, { token: owner, body: { maxPerDay: 50, waitMinutes: 1, jitterSeconds: 0, rampUpEnabled: false } });
  await q(`delete from mailcrm_setting where key in ('test_mode', 'pre_send_hook')`);
  ok(true, `both mailboxes start on the app address; ${MAILBOX} one minute between sends`);

  console.log('\nDNS SETUP');
  const info = await mc('GET', '/settings/server-info', { token: owner });
  ok(
    info.status === 200 && info.json.cnameTarget === api.hostname && info.json.customTrackingCnameUiEnabled === true,
    `server info: CNAME target ${info.json.cnameTarget}, DNS setup offered (${info.status})`,
  );
  ok(String(info.json.trackingBaseUrl).endsWith('/api/v1/public/mailcrm') && String(info.json.tlsAskUrl).endsWith('/public/mailcrm/tls-ask'), 'and the tracking base and tls-ask addresses');

  const pend = await mc('POST', '/settings/register-tracking-domain-pending', { token: owner, body: { domain: `https://Track-${run}.Example.com/some/path` } });
  ok(pend.status === 200 && pend.json.domain === DOMAIN, `a hostname is registered as pending, cleaned up: ${pend.json.domain} (${pend.status})`);
  const [pendRow] = await q(`select extract(epoch from expires_at - now())::int as s from mailcrm_tracking_domain_pending where domain = $1`, [DOMAIN]);
  ok(pendRow && pendRow.s > 23 * 3600 && pendRow.s <= 24 * 3600, `for 24 hours (${pendRow?.s} s left)`);
  const askPending = await call('GET', `/public/mailcrm/tls-ask?domain=${DOMAIN}`, { raw: true });
  ok(askPending.status === 200, `tls-ask says yes to the pending hostname (${askPending.status})`);
  const askOther = await call('GET', `/public/mailcrm/tls-ask?domain=other-${run}.example.com`, { raw: true });
  const askIp = await call('GET', '/public/mailcrm/tls-ask?domain=203.0.113.9', { raw: true });
  const askBare = await call('GET', '/public/mailcrm/tls-ask?domain=localhost', { raw: true });
  ok(askOther.status === 403 && askIp.status === 403 && askBare.status === 403, `and no to an unknown name, an IP and a dotless name (${askOther.status}, ${askIp.status}, ${askBare.status})`);
  const pendIp = await mc('POST', '/settings/register-tracking-domain-pending', { token: owner, body: { domain: '203.0.113.9' } });
  const pendBare = await mc('POST', '/settings/register-tracking-domain-pending', { token: owner, body: { domain: 'nodot' } });
  ok(pendIp.status === 400 && pendBare.status === 400, `an IP or a dotless name cannot be registered (${pendIp.status}, ${pendBare.status})`);

  const vBare = await mc('GET', '/settings/verify-tracking-domain?domain=localhost', { token: owner });
  ok(vBare.status === 200 && vBare.json.ok === false && /hostname/i.test(vBare.json.error), `verify refuses a dotless name: "${vBare.json.error}"`);
  const vGone = await mc('GET', `/settings/verify-tracking-domain?domain=nope-${run}.invalid`, { token: owner });
  ok(vGone.status === 200 && vGone.json.ok === false && /resolve/i.test(vGone.json.error), `verify explains a name with no DNS record: "${vGone.json.error}"`);

  const saveBad = await mc('PATCH', `/mailboxes/${box.id}`, { token: owner, body: { trackingDomain: 'not a host!' } });
  ok(saveBad.status === 400, `a mailbox cannot save something that is not a hostname (${saveBad.status})`);
  const saved = await mc('PATCH', `/mailboxes/${box.id}`, { token: owner, body: { trackingDomain: `Track-${run}.Example.com.` } });
  ok(saved.status === 200 && saved.json.trackingDomain === DOMAIN, `the mailbox saves its tracking domain: ${saved.json.trackingDomain} (${saved.status})`);
  await q(`delete from mailcrm_tracking_domain_pending where domain = $1`, [DOMAIN]);
  const askSaved = await call('GET', `/public/mailcrm/tls-ask?domain=${DOMAIN.toUpperCase()}`, { raw: true });
  ok(askSaved.status === 200, `tls-ask says yes to a saved domain, whatever its case (${askSaved.status})`);

  // The guard caches the hostnames for a minute; the save above cleared it.
  const guardRoot = await getWithHost('/health', DOMAIN);
  ok(guardRoot.status === 200 && guardRoot.body === '{"ts":null,"ref":0}', `on the tracking hostname anything else gets a vague answer: ${guardRoot.body}`);
  const guardApi = await getWithHost('/api/v1/admin/mailcrm/mailboxes', DOMAIN);
  ok(guardApi.body === '{"ts":null,"ref":0}', 'the admin API too');
  const guardProbe = await getWithHost('/api/v1/public/mailcrm/tracking-probe', DOMAIN);
  ok(guardProbe.status === 200 && JSON.parse(guardProbe.body).ok === true, 'but the tracking probe answers there');
  const guardPixel = await getWithHost('/api/v1/public/mailcrm/o/nothing-here', DOMAIN);
  ok(guardPixel.status === 200 && guardPixel.type.startsWith('image/gif'), 'and so does the open pixel');
  const ownHost = await getWithHost('/health', `${api.hostname}:${api.port}`);
  ok(ownHost.body !== '{"ts":null,"ref":0}', "the API's own hostname is never guarded");

  const h1 = await health();
  const hb1 = healthOf(h1, box.id);
  ok(hb1?.trackingDomain === DOMAIN && hb1?.trackingDomainStatus === 'error', `Health probes the domain (it does not resolve here): ${hb1?.trackingDomainStatus}`);

  console.log('\nBEACON: CONNECT');
  const noToken = await mc('POST', `/mailboxes/${box.id}/beacon/connect`, { token: owner, body: { setupUrl: `${beacon.base}/` } });
  ok(noToken.status === 400 && /token/i.test(noToken.json.error?.message ?? ''), `a setup URL without its token is refused (${noToken.status})`);
  const ftp = await mc('POST', `/mailboxes/${box.id}/beacon/connect`, { token: owner, body: { setupUrl: 'ftp://127.0.0.1/?token=x' } });
  ok(ftp.status === 400, `only http and https (${ftp.status})`);
  const wrong = await mc('POST', `/mailboxes/${box.id}/beacon/connect`, { token: owner, body: { setupUrl: beacon.setupUrl('wrong-token') } });
  ok(wrong.status === 502 && /HTTP 401/.test(wrong.json.error?.message ?? ''), `a wrong token: the relay's refusal is shown: "${wrong.json.error?.message}"`);
  beacon.state.probeOk = false;
  const noProbe = await mc('POST', `/mailboxes/${box.id}/beacon/connect`, { token: owner, body: { setupUrl: beacon.setupUrl() } });
  beacon.state.probeOk = true;
  ok(noProbe.status === 502 && /tracking check/i.test(noProbe.json.error?.message ?? ''), `a relay whose tracking check fails is not connected (${noProbe.status})`);
  const [stillDomain] = await q('select tracking_domain, beacon_connected from mailcrm_mailbox where id = $1', [box.id]);
  ok(stillDomain.tracking_domain === DOMAIN && !stillDomain.beacon_connected, 'and a failed connect changes nothing');

  const conn = await mc('POST', `/mailboxes/${box.id}/beacon/connect`, { token: owner, body: { setupUrl: beacon.setupUrl() } });
  ok(
    conn.status === 200 && conn.json.beaconConnected === true && conn.json.beaconBaseUrl === beacon.base && conn.json.trackingDomain === null,
    `connected: links now go through ${conn.json.beaconBaseUrl}, the tracking domain is cleared (${conn.status})`,
  );
  const boxInbox = await inboxIdOf(box.id);
  const connectCall = beacon.calls.filter((c) => c.path === '/api/v1/connect').at(-1);
  ok(
    connectCall?.headers.authorization === `Bearer ${SETUP}` &&
      connectCall.body.inbox_id === boxInbox &&
      connectCall.body.quickly_base_url === `${api.origin}/api/v1/public/mailcrm` &&
      typeof connectCall.body.webhook_secret === 'string' &&
      connectCall.body.webhook_secret.length >= 40,
    `the relay was told the mailbox number ${boxInbox}, where to post events, and a signing secret`,
  );
  const [sealedRow] = await q('select beacon_setup_token_sealed as t, beacon_webhook_secret_sealed as s from mailcrm_mailbox where id = $1', [box.id]);
  ok(sealedRow.t && !sealedRow.t.includes(SETUP) && sealedRow.s && !sealedRow.s.includes(connectCall.body.webhook_secret), 'the token and the secret are sealed in the database');
  const blocked = await mc('PATCH', `/mailboxes/${box.id}`, { token: owner, body: { trackingDomain: DOMAIN } });
  ok(blocked.status === 400 && /Beacon/.test(blocked.json.error?.message ?? ''), `no tracking domain while a Beacon is connected (${blocked.status})`);

  const selfFrom = await mc('POST', `/mailboxes/${box.id}/beacon/connect-from`, { token: owner, body: { sourceMailboxId: box.id } });
  const fromUnconnected = await mc('POST', `/mailboxes/${box.id}/beacon/connect-from`, { token: owner, body: { sourceMailboxId: badBox.id } });
  ok(selfFrom.status === 400 && fromUnconnected.status === 400, `reuse needs another mailbox that has a Beacon (${selfFrom.status}, ${fromUnconnected.status})`);
  const reuse = await mc('POST', `/mailboxes/${badBox.id}/beacon/connect-from`, { token: owner, body: { sourceMailboxId: box.id } });
  const badInbox = await inboxIdOf(badBox.id);
  ok(reuse.status === 200 && reuse.json.beaconConnected === true && reuse.json.beaconBaseUrl === beacon.base, `${BAD_MAILBOX} takes the same relay without its URL (${reuse.status})`);
  ok(beacon.inboxes.has(boxInbox) && beacon.inboxes.has(badInbox) && boxInbox !== badInbox, `the relay now knows mailboxes ${boxInbox} and ${badInbox}`);
  const devCount = await mc('GET', `/mailboxes/${box.id}/beacon/pending-registration-count`, { token: owner });
  const synced = await waitFor(async () => ((beacon.items.get(boxInbox)?.size ?? 0) === devCount.json.count ? true : null), 20_000, 500);
  ok(devCount.status === 200 && synced, `every earlier link of the mailbox went to the relay (${devCount.json.count}; dev-only count)`);

  console.log('\nBEACON: SENDING');
  const campaign = await newCampaign(`Smoke beacon ${run}`, [
    {
      subject: 'Through the relay, {{name}}',
      body: '<p>Hi {{name}}, see <a href="https://example.com/tour">the tour</a>.</p><p><a href="{{unsubscribe_link}}">Unsubscribe</a></p>',
    },
  ]);
  const add = await mc('POST', `/campaigns/${campaign}/leads`, { token: owner, body: [{ email: LEAD, name: 'Relay Lead' }] });
  ok(add.status === 200 && add.json.added === 1, `a lead is added to a campaign with tracking on (${add.status})`);
  const log = await waitFor(() => logOf(campaign, LEAD), 3 * 60_000, 3000);
  ok(!!log, 'the email went out');
  if (!log) throw new Error('the email was not sent in time: see the API log');
  const mail = parseMail(smtp.received.find((m) => m.to.some((x) => x.includes(LEAD)))?.data ?? '');
  const links = await q('select token, original_url from mailcrm_tracked_link where email_log_id = $1', [log.id]);
  const tour = links.find((l) => l.original_url === 'https://example.com/tour');
  const [unsub] = await q('select token from mailcrm_unsub_token u join mailcrm_lead l on l.id = u.lead_id where l.email = $1 and u.campaign_id = $2', [LEAD, campaign]);
  ok(mail.body.includes(`${beacon.base}/o/${log.open_token}`), 'the open pixel is on the relay');
  ok(!!tour && mail.body.includes(`${beacon.base}/c/${tour.token}`), 'the link goes through the relay');
  ok(mail.body.includes(`${beacon.base}/u/${unsub.token}`) && (mail.headers['list-unsubscribe'] ?? '').includes(`${beacon.base}/u/${unsub.token}`), 'and the unsubscribe link and header');
  const reg = beacon.items.get(boxInbox);
  ok(
    reg?.has(`open:${log.open_token}`) &&
      reg.get(`click:${tour.token}`)?.original_url === 'https://example.com/tour' &&
      reg.has(`unsubscribe:${unsub.token}`) &&
      reg.get(`open:${log.open_token}`).inbox_id === boxInbox,
    'all three were registered with the relay before the email went out',
  );

  console.log('\nBEACON: EVENTS');
  const opened = await beacon.fire(boxInbox, { kind: 'open', path_token: log.open_token, ip_address: '203.0.113.7' });
  ok(opened.status === 200 && opened.json.ok === true, `a signed open is accepted (${opened.status})`);
  const [openRow] = await q('select ip_address from mailcrm_email_open where email_log_id = $1', [log.id]);
  const [openedLog] = await q('select opened from mailcrm_email_log where id = $1', [log.id]);
  ok(openRow?.ip_address === '203.0.113.7' && openedLog.opened, `and recorded with the recipient's address (${openRow?.ip_address})`);
  const badSig = await beacon.fire(boxInbox, { kind: 'open', path_token: log.open_token }, { secret: 'not-the-secret' });
  const noSig = await beacon.fire(boxInbox, { kind: 'open', path_token: log.open_token }, { signature: '' });
  const nobody = await beacon.fire(999999, { kind: 'open', path_token: log.open_token }, { secret: 'x' });
  ok(badSig.status === 401 && noSig.status === 401 && nobody.status === 401, `a wrong or missing signature, or an unknown mailbox, is 401 (${badSig.status}, ${noSig.status}, ${nobody.status})`);
  const notJson = await beacon.fire(boxInbox, {}, { rawBody: 'not json' });
  const badKind = await beacon.fire(boxInbox, { kind: 'bounce', path_token: 'x' });
  const noToken2 = await beacon.fire(boxInbox, { kind: 'open' });
  ok(notJson.status === 400 && badKind.status === 422 && noToken2.status === 422, `bad JSON 400, an unknown kind or no token 422 (${notJson.status}, ${badKind.status}, ${noToken2.status})`);
  const forged = await beacon.fire(badInbox, { kind: 'open', path_token: log.open_token, ip_address: '198.51.100.1' });
  const [forgedRow] = await q(`select count(*)::int as n from mailcrm_email_open where email_log_id = $1 and ip_address = '198.51.100.1'`, [log.id]);
  ok(forged.status === 200 && forged.json.skipped === true && forgedRow.n === 0, "another mailbox's relay cannot record this mailbox's open");
  const wrongUrl = await beacon.fire(boxInbox, { kind: 'click', path_token: tour.token, original_url: 'https://evil.example/' });
  ok(wrongUrl.status === 200 && wrongUrl.json.skipped === true, 'a click whose URL does not match its link is skipped');
  const clicked = await beacon.fire(boxInbox, { kind: 'click', path_token: tour.token, original_url: 'https://example.com/tour', ip_address: '203.0.113.7' });
  const [clickRow] = await q('select original_url from mailcrm_email_click where email_log_id = $1', [log.id]);
  ok(clicked.status === 200 && clickRow?.original_url === 'https://example.com/tour', `a matching click is recorded (${clicked.status})`);
  const unsubbed = await beacon.fire(boxInbox, { kind: 'unsubscribe', path_token: unsub.token });
  const [enr] = await q(
    `select cl.enrollment_status as s from mailcrm_campaign_lead cl join mailcrm_lead l on l.id = cl.lead_id where l.email = $1 and cl.campaign_id = $2`,
    [LEAD, campaign],
  );
  ok(unsubbed.status === 200 && enr.s === 'unsubscribed', `an unsubscribe through the relay stops the lead (${enr.s})`);

  console.log('\nBEACON: A RELAY THAT REFUSES LINKS');
  beacon.state.failRegister = true;
  const notifBefore = (await q(`select count(*)::int as n from mailcrm_notification where event = 'feature.error' and data->>'feature' = 'beacon'`))[0].n;
  const add2 = await mc('POST', `/campaigns/${campaign}/leads`, { token: owner, body: [{ email: HELD, name: 'Held Lead' }] });
  ok(add2.status === 200 && add2.json.added === 1, 'another lead is added while the relay refuses links');
  const triedTwice = await waitFor(
    async () => (beacon.calls.filter((c) => c.path === '/api/v1/register' && JSON.stringify(c.body).includes('"unsubscribe"')).length >= 2 ? true : null),
    3 * 60_000,
    3000,
  );
  const heldLog = await logOf(campaign, HELD);
  const [heldSlot] = await q(
    `select count(*)::int as n from mailcrm_queue_slot s join mailcrm_campaign_lead cl on cl.id = s.campaign_lead_id join mailcrm_lead l on l.id = cl.lead_id where l.email = $1`,
    [HELD],
  );
  const [anyLog] = await q(`select count(*)::int as n from mailcrm_email_log e join mailcrm_lead l on l.id = e.lead_id where l.email = $1`, [HELD]);
  ok(triedTwice && !heldLog && anyLog.n === 0 && heldSlot.n === 1, `the email is held: no log, its slot kept, tried again on the next scan (${heldSlot.n} slot)`);
  ok(!smtp.received.some((m) => m.to.some((x) => x.includes(HELD))), 'and nothing reached the SMTP server');
  const notified = await waitFor(
    async () => ((await q(`select count(*)::int as n from mailcrm_notification where event = 'feature.error' and data->>'feature' = 'beacon'`))[0].n > notifBefore ? true : null),
    30_000,
    1000,
  );
  ok(notified, 'the owner is told (a "Beacon tracking" feature error, at most hourly)');
  beacon.state.failRegister = false;
  const heldSent = await waitFor(() => logOf(campaign, HELD), 3 * 60_000, 3000);
  ok(!!heldSent, 'once the relay takes links again, the email goes out');

  console.log('\nBEACON: HEALTH');
  const h2 = await health();
  const hb2 = healthOf(h2, box.id);
  ok(
    hb2?.beaconStatus === 'ok' && hb2.beaconRegistrationOk === true && hb2.beaconRegistrationExpected === hb2.beaconRegistrationActual,
    `Health: the relay lists the mailbox and has all ${hb2?.beaconRegistrationExpected} of its links`,
  );
  beacon.items.set(boxInbox, new Map());
  const h3 = await health();
  const hb3 = healthOf(h3, box.id);
  ok(
    hb3?.beaconRegistrationRepaired === true && hb3.beaconRegistrationOk === true && (h3.beaconReconciliation?.repairedMailboxIds ?? []).includes(box.id),
    `a relay that lost its links gets them all again (${hb3?.beaconRegistrationActual}/${hb3?.beaconRegistrationExpected}, repaired)`,
  );
  beacon.state.hideInbox = boxInbox;
  const hb4 = healthOf(await health(), box.id);
  beacon.state.hideInbox = null;
  ok(hb4?.beaconStatus === 'error' && /not listed/i.test(hb4.beaconRegistrationNote ?? ''), `a relay that no longer lists the mailbox is an error: "${hb4?.beaconRegistrationNote}"`);
  beacon.state.healthOk = false;
  const hb5 = healthOf(await health(), box.id);
  beacon.state.healthOk = true;
  ok(hb5?.beaconStatus === 'error', 'so is a relay that says it is not ok');

  console.log('\nBEACON: DISCONNECT');
  const dis = await mc('POST', `/mailboxes/${badBox.id}/beacon/disconnect`, { token: owner });
  ok(dis.status === 200 && dis.json.beaconConnected === false && dis.json.beaconBaseUrl === null, `${BAD_MAILBOX} disconnects (${dis.status})`);
  ok(!beacon.inboxes.has(badInbox), 'and the relay was asked to forget it');
  const [cleared] = await q('select beacon_setup_token_sealed as t, beacon_webhook_secret_sealed as s from mailcrm_mailbox where id = $1', [badBox.id]);
  ok(cleared.t === null && cleared.s === null, 'its token and secret are gone');
  beacon.state.failDisconnect = true;
  const dis2 = await mc('POST', `/mailboxes/${box.id}/beacon/disconnect`, { token: owner });
  beacon.state.failDisconnect = false;
  ok(dis2.status === 200 && dis2.json.beaconConnected === false, `a relay refusing the disconnect does not keep the mailbox connected (${dis2.status})`);
  const late = await beacon.fire(boxInbox, { kind: 'open', path_token: log.open_token }, { secret: connectCall.body.webhook_secret });
  ok(late.status === 401, `events for a disconnected mailbox are refused (${late.status})`);
}

async function cleanup() {
  try {
    if (!owner) return;
    for (const id of created) await mc('DELETE', `/campaigns/${id}`, { token: owner });
    for (const m of [box, badBox].filter(Boolean)) {
      await resetTracking(m);
      const [row] = await q('select paused from mailcrm_mailbox where id = $1', [m.id]);
      if (row?.paused) await mc('POST', `/mailboxes/${m.id}/unpause`, { token: owner });
      await mc('PATCH', `/mailboxes/${m.id}`, { token: owner, body: { maxPerDay: 50, waitMinutes: 5, jitterSeconds: 180, rampUpEnabled: false } });
    }
    await q(`delete from mailcrm_tracking_domain_pending where domain like $1`, [`%-${run}.example.com`]);
    console.log(`\nCleaned up: ${created.length} campaign(s) deleted; both mailboxes back on the app address.`);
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
    await beacon.close();
    process.exit(t.fail ? 1 : 0);
  });
