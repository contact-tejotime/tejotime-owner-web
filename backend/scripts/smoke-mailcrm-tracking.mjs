// Smoke test for where MailCRM's tracking links point (docs/mailcrm.md §5E.3). Every email's open
// pixel, tracked links and unsubscribe link use the API's own public address: the owner removed
// Quickly's Beacon relay and per-mailbox tracking hostname (DNS setup) on 2026-12-11. This proves
// they are gone end to end:
//  - the setup endpoints and the public ones they opened (the relay's event intake, tls-ask, the
//    tracking probe) answer 404, and a mailbox can no longer be given a tracking hostname;
//  - the mailbox, Health and server-info answers carry no Beacon or DNS fields;
//  - a mailbox whose leftover columns still say "Beacon connected" and "tracking domain" (preprod
//    keeps the columns) is ignored: the preview and a real send use the app address only, and a
//    request on that old hostname is answered normally (the hostname guard went with it).
// It also proves that mail scanners are not counted (owner, 2026-12-11; docs/mailcrm.md §5A.3). The
// pixel loaded by Google's delivery-time scanner is not an open. A link followed by Zoho's servers is
// not a click (Zoho follows the links in every reply that lands in the mailbox). Neither makes a
// notification, while a person's open and click still count, and so does an open from Zoho's network.
// Real HTTP against a running API and a migrated throwaway database.
//
// Nothing leaves the machine: mail goes to the stand-in SMTP server (smoke-mailcrm-lib.mjs).
//
// RUNNING IT: start the API as for smoke-mailcrm-send.mjs (MAILCRM_MODE=development,
// MAILCRM_PUBLIC_BASE_URL=http://localhost:8081, MAILCRM_SMTP_HOST=127.0.0.1 MAILCRM_SMTP_PORT=2526,
// the two smoke mailboxes in MAILCRM_MAILBOXES), then
//   SMOKE_BASE_URL=http://localhost:8081/api/v1 SMOKE_DATABASE_URL=<the same throwaway> node scripts/smoke-mailcrm-tracking.mjs
// About two minutes: the sender looks for due emails once a minute. Its campaign is deleted at the
// end and the mailbox goes back to 50 a day, 5 minutes apart, 180 s jitter, its old columns blank.
import http from 'node:http';
import { BASE, MAILBOX, call, checks, mc, openSmokeDb, ownerLogin, parseMail, releaseBatches, standInSmtp, waitFor } from './smoke-mailcrm-lib.mjs';

const { db, q } = openSmokeDb();
const t = checks();
const ok = t.ok;
const smtp = standInSmtp();
const run = String(Date.now()).slice(-7);
const OLD_DOMAIN = `track-${run}.example.com`;
const OLD_RELAY = 'http://127.0.0.1:9197';
const LEAD = `links-${run}@fake.test`;
const api = new URL(BASE);
const created = [];
let owner;
let box;

/** A GET to the API with another Host header (fetch cannot set one). */
function getWithHost(path, host) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: api.hostname, port: api.port, path, method: 'GET', headers: { host } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end();
  });
}

const BEACON_OR_DNS_KEY = /beacon|trackingDomain|cname|tlsAsk/i;
const leftoverKeys = (obj) => Object.keys(obj ?? {}).filter((k) => BEACON_OR_DNS_KEY.test(k));

const logOf = async (campaignId, email) =>
  (
    await q(
      `select e.* from mailcrm_email_log e join mailcrm_lead l on l.id = e.lead_id where e.campaign_id = $1 and l.email = $2 and e.message_id <> ''`,
      [campaignId, email],
    )
  )[0] ?? null;

async function main() {
  await smtp.listen();
  const now = new Date();
  if (now.getUTCHours() === 23 && now.getUTCMinutes() >= 50) {
    console.log('It is just before midnight UTC: the email would move to tomorrow. Run this after 00:00 UTC.');
    t.fail++;
    return;
  }

  console.log('\nSETUP');
  const login = await ownerLogin();
  ok(login.status === 200 && login.token, `the platform owner logs in (${login.status})`);
  owner = login.token;
  box = (await mc('GET', '/mailboxes', { token: owner })).json.find?.((m) => m.email === MAILBOX);
  if (!box) throw new Error('the env mailbox is missing: start the API with the smoke MAILCRM_MAILBOXES');
  if (box.paused) await mc('POST', `/mailboxes/${box.id}/unpause`, { token: owner });
  await mc('PATCH', `/mailboxes/${box.id}`, { token: owner, body: { maxPerDay: 50, waitMinutes: 1, jitterSeconds: 0, rampUpEnabled: false } });
  await q(`delete from mailcrm_setting where key in ('test_mode', 'pre_send_hook')`);
  // What a mailbox set up before the removal would still hold.
  await q(`update mailcrm_mailbox set tracking_domain = $2, beacon_connected = true, beacon_base_url = $3 where id = $1`, [box.id, OLD_DOMAIN, OLD_RELAY]);
  ok(true, `${MAILBOX} still has an old tracking domain (${OLD_DOMAIN}) and a "connected" Beacon in its columns`);

  console.log('\nTHE APP ADDRESS');
  const info = await mc('GET', '/settings/server-info', { token: owner });
  const base = String(info.json.trackingBaseUrl ?? '');
  ok(info.status === 200 && base.endsWith('/api/v1/public/mailcrm') && String(info.json.baseUrl) && base.startsWith(info.json.baseUrl), `server info gives the one tracking address: ${base} (${info.status})`);
  ok(leftoverKeys(info.json).length === 0, `and nothing about DNS setup (${leftoverKeys(info.json).join(', ') || 'no such keys'})`);

  console.log('\nBEACON AND DNS SETUP ARE GONE');
  const gone = [
    ['POST', `/admin/mailcrm/mailboxes/${box.id}/beacon/connect`, { setupUrl: `${OLD_RELAY}/setup?token=x` }],
    ['POST', `/admin/mailcrm/mailboxes/${box.id}/beacon/connect-from`, { sourceMailboxId: box.id }],
    ['POST', `/admin/mailcrm/mailboxes/${box.id}/beacon/disconnect`],
    ['GET', `/admin/mailcrm/mailboxes/${box.id}/beacon/pending-registration-count`],
    ['POST', '/admin/mailcrm/settings/register-tracking-domain-pending', { domain: OLD_DOMAIN }],
    ['GET', `/admin/mailcrm/settings/verify-tracking-domain?domain=${OLD_DOMAIN}`],
  ];
  const adminAnswers = [];
  for (const [method, path, body] of gone) adminAnswers.push((await call(method, path, { token: owner, body })).status);
  ok(adminAnswers.every((s) => s === 404), `the six Beacon and DNS setup endpoints answer 404 (${adminAnswers.join(', ')})`);
  const ingest = await call('POST', '/public/mailcrm/api/beacon/ingest', { body: { kind: 'open', token: 'x' } });
  const tlsAsk = await call('GET', `/public/mailcrm/tls-ask?domain=${OLD_DOMAIN}`);
  const probe = await call('GET', '/public/mailcrm/tracking-probe');
  ok(
    ingest.status === 404 && tlsAsk.status === 404 && probe.status === 404,
    `and so do the public relay intake, tls-ask and the tracking probe (${ingest.status}, ${tlsAsk.status}, ${probe.status})`,
  );
  const setDomain = await mc('PATCH', `/mailboxes/${box.id}`, { token: owner, body: { trackingDomain: 'track.brand.example' } });
  ok(setDomain.status === 400, `a mailbox can no longer be given a tracking hostname (${setDomain.status})`);
  const [stillOld] = await q('select tracking_domain from mailcrm_mailbox where id = $1', [box.id]);
  ok(stillOld.tracking_domain === OLD_DOMAIN, 'and the refused edit changed nothing');
  const one = await mc('GET', `/mailboxes/${box.id}`, { token: owner });
  ok(one.status === 200 && leftoverKeys(one.json).length === 0, `the mailbox answer has no Beacon or tracking-domain fields (${leftoverKeys(one.json).join(', ') || 'none'})`);
  const health = (await mc('GET', '/health?refresh=true', { token: owner })).json;
  const hb = (health?.mailboxes ?? []).find((m) => m.id === box.id);
  ok(!!hb && leftoverKeys(hb).length === 0 && leftoverKeys(health).length === 0, `nor does Health, for the mailbox or overall (${[...leftoverKeys(hb), ...leftoverKeys(health)].join(', ') || 'none'})`);
  const onOldHost = await getWithHost('/healthz', OLD_DOMAIN);
  ok(onOldHost.status === 200 && onOldHost.body !== '{"ts":null,"ref":0}', `a request on the old tracking hostname is answered normally, not hidden (${onOldHost.status})`);

  console.log('\nTHE PREVIEW AND A REAL SEND USE THE APP ADDRESS');
  const c = await mc('POST', '/campaigns', {
    token: owner,
    body: {
      name: `Smoke links ${run}`,
      mailboxIds: [box.id],
      sendingDays: [0, 1, 2, 3, 4, 5, 6],
      sendingHoursStart: '00:00',
      sendingHoursEnd: '24:00',
      timezone: 'UTC',
      trackOpens: true,
      trackClicks: true,
      // Batches by hand (Send now): automatic batches (0064) are smoke-mailcrm-batches.mjs's.
      batchAuto: false,
    },
  });
  if (c.status !== 201) throw new Error(`campaign create failed: ${c.status} ${JSON.stringify(c.json)}`);
  const campaign = c.json.id;
  created.push(campaign);
  const step = await mc('POST', `/campaigns/${campaign}/steps`, {
    token: owner,
    body: {
      subject: 'Links for {{name}}',
      body: '<p>Hi {{name}}, see <a href="https://example.com/tour">the tour</a>.</p><p><a href="{{unsubscribe_link}}">Unsubscribe</a></p>',
    },
  });
  const stepId = step.json.id ?? (await mc('GET', `/campaigns/${campaign}/steps`, { token: owner })).json?.[0]?.id;
  const pv = await mc('POST', `/campaigns/${campaign}/preview`, { token: owner, body: { stepId } });
  const pvBody = String(pv.json.body ?? '');
  ok(
    pv.status === 200 && pvBody.includes(`${base}/o/preview`) && pvBody.includes(`${base}/u/preview`) && !pvBody.includes(OLD_DOMAIN) && !pvBody.includes(OLD_RELAY),
    `the preview's pixel and unsubscribe link are on the app address (${pv.status})`,
  );

  const add = await mc('POST', `/campaigns/${campaign}/leads`, { token: owner, body: [{ email: LEAD, name: 'Link Lead' }] });
  // Since batches (0060) a new lead waits for its batch's time: Send now hands it to the planner.
  if (add.status === 200) await releaseBatches(owner, campaign);
  ok(add.status === 200 && add.json.added === 1, `a lead is added to a campaign with opens and clicks tracked (${add.status})`);
  const log = await waitFor(() => logOf(campaign, LEAD), 3 * 60_000, 3000);
  ok(!!log, 'the email went out (no relay to register its links with first)');
  if (!log) throw new Error('the email was not sent in time: see the API log');
  const mail = parseMail(smtp.received.find((m) => m.to.some((x) => x.includes(LEAD)))?.data ?? '');
  const links = await q('select token, original_url from mailcrm_tracked_link where email_log_id = $1', [log.id]);
  const tour = links.find((l) => l.original_url === 'https://example.com/tour');
  const [unsub] = await q('select token from mailcrm_unsub_token u join mailcrm_lead l on l.id = u.lead_id where l.email = $1 and u.campaign_id = $2', [LEAD, campaign]);
  ok(mail.body.includes(`${base}/o/${log.open_token}`), 'the open pixel is on the app address');
  ok(!!tour && mail.body.includes(`${base}/c/${tour.token}`), 'so is the tracked link');
  ok(
    !!unsub && mail.body.includes(`${base}/u/${unsub.token}`) && (mail.headers['list-unsubscribe'] ?? '').includes(`${base}/u/${unsub.token}`),
    'and the unsubscribe link and List-Unsubscribe header',
  );
  ok(!mail.body.includes(OLD_DOMAIN) && !mail.body.includes(OLD_RELAY), 'the old tracking domain and relay appear nowhere in the email');

  const pixel = await call('GET', `/public/mailcrm/o/${log.open_token}`, { raw: true });
  ok(
    pixel.status === 200 && (pixel.headers.get('content-type') ?? '').startsWith('image/gif') && pixel.headers.get('cross-origin-resource-policy') === 'cross-origin',
    `the pixel answers as an image webmail may show (${pixel.status}, ${pixel.headers.get('cross-origin-resource-policy')})`,
  );
  const click = await call('GET', `/public/mailcrm/c/${tour?.token}`, { raw: true });
  ok(click.status === 302 && click.headers.get('location') === 'https://example.com/tour', `the tracked link redirects to the tour (${click.status})`);

  console.log('\nMAIL SCANNERS ARE NOT COUNTED (owner, 2026-12-11)');
  // What the owner's live test recorded on 2026-12-11. Google loaded each email's pixel about 18 s
  // after delivery, before anyone had opened it. Zoho followed the link about 20 s after each reply
  // landed in the Zoho mailbox, because the reply quoted our email. The API trusts one proxy, so
  // X-Forwarded-For stands in for the caller's address.
  const tally = async () =>
    (
      await q(
        `select (select count(*)::int from mailcrm_email_open where email_log_id = $1) as opens,
                (select count(*)::int from mailcrm_email_click where email_log_id = $1) as clicks`,
        [log.id],
      )
    )[0];
  const notifyJobsFrom = async (ip) =>
    (
      await q(
        `select count(*)::int as n from mailcrm_job where kind = 'notification_dispatch' and payload->'data'->>'email_log_id' = $1 and payload->'data'->>'ip_address' = $2`,
        [log.id, ip],
      )
    )[0].n;
  const hit = (path, ip, userAgent) =>
    fetch(`${BASE}/public/mailcrm${path}`, { redirect: 'manual', headers: { 'x-forwarded-for': ip, 'user-agent': userAgent } });
  const GOOGLE_SCANNER_UA =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/42.0.2311.135 Safari/537.36 Edge/12.246 Mozilla/5.0';
  const ZOHO_SCANNER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36';
  const GMAIL_PROXY_UA = 'Mozilla/5.0 (Windows NT 5.1; rv:11.0) Gecko Firefox/11.0 (via ggpht.com GoogleImageProxy)';
  const PERSON_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36';
  const SCANNERS = { google: '209.85.238.76', zoho: '103.89.75.49', zoho6: '2400:6d20:10::25' };

  const before = await tally();
  const scanPixel = await hit(`/o/${log.open_token}`, SCANNERS.google, GOOGLE_SCANNER_UA);
  ok(scanPixel.status === 200 && (scanPixel.headers.get('content-type') ?? '').startsWith('image/gif'), `Google's scanner still gets the pixel (${scanPixel.status})`);
  const afterScanPixel = await tally();
  ok(afterScanPixel.opens === before.opens, `but its load is not an open (${before.opens} → ${afterScanPixel.opens})`);
  const scanClicks = [
    await hit(`/c/${tour?.token}`, SCANNERS.zoho, ZOHO_SCANNER_UA),
    await hit(`/c/${tour?.token}`, SCANNERS.zoho6, ZOHO_SCANNER_UA),
    await hit(`/c/${tour?.token}`, SCANNERS.google, GOOGLE_SCANNER_UA),
  ];
  ok(
    scanClicks.every((r) => r.status === 302 && r.headers.get('location') === 'https://example.com/tour'),
    `Zoho's servers (IPv4 and IPv6) and Google's scanner are sent on to the page like anyone (${scanClicks.map((r) => r.status).join(', ')})`,
  );
  const afterScanClicks = await tally();
  ok(afterScanClicks.clicks === before.clicks, `but none of their requests is a click (${before.clicks} → ${afterScanClicks.clicks})`);
  const scannerJobs = (await Promise.all(Object.values(SCANNERS).map(notifyJobsFrom))).reduce((a, b) => a + b, 0);
  ok(scannerJobs === 0, `and none made a notification ("Link clicked" / "Email opened") (${scannerJobs})`);

  const viaGmail = await hit(`/o/${log.open_token}`, '74.125.209.105', GMAIL_PROXY_UA);
  const afterRealOpen = await tally();
  ok(viaGmail.status === 200 && afterRealOpen.opens === before.opens + 1, `a person opening it in Gmail (Google's image proxy) is an open (${before.opens} → ${afterRealOpen.opens})`);
  const person = await hit(`/c/${tour?.token}`, '198.51.100.23', PERSON_UA);
  const afterRealClick = await tally();
  ok(person.status === 302 && afterRealClick.clicks === before.clicks + 1, `a person's click is a click (${before.clicks} → ${afterRealClick.clicks})`);
  ok(
    (await notifyJobsFrom('74.125.209.105')) === 1 && (await notifyJobsFrom('198.51.100.23')) === 1,
    'and each makes its notification, once',
  );
  const zohoOpen = await hit(`/o/${log.open_token}`, '103.89.75.50', 'Mozilla/5.0');
  const afterZohoOpen = await tally();
  ok(
    zohoOpen.status === 200 && afterZohoOpen.opens === afterRealClick.opens + 1,
    `an open from Zoho's network still counts: Zoho Mail may show a reader's images through its servers (${afterRealClick.opens} → ${afterZohoOpen.opens})`,
  );
}

async function cleanup() {
  try {
    if (!owner) return;
    for (const id of created) await mc('DELETE', `/campaigns/${id}`, { token: owner });
    if (box) {
      await q(`update mailcrm_mailbox set tracking_domain = null, beacon_connected = false, beacon_base_url = null where id = $1`, [box.id]);
      await mc('PATCH', `/mailboxes/${box.id}`, { token: owner, body: { maxPerDay: 50, waitMinutes: 5, jitterSeconds: 180, rampUpEnabled: false } });
    }
    console.log(`\nCleaned up: ${created.length} campaign(s) deleted; the mailbox's old columns cleared.`);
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
