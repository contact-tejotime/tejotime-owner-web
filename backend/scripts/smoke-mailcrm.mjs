// End-to-end smoke test for MailCRM, Phase 1 (docs/mailcrm.md): Zoho mailboxes from env, their
// connection settings, connection tests, Diagnose, test sends and the owner-only gate, over real
// HTTP against a running API and a migrated throwaway database, which this script also reads (to
// check what was stored) and writes (to make an employee admin and a detached mailbox).
//
// No email can leave the machine: the script runs its own plain SMTP server on 127.0.0.1 standing in
// for Zoho, and the API under test points MAILCRM_SMTP_HOST there. That needs plain SMTP allowed,
// which only a test API should ever allow.
//
// RUNNING IT
//   cd backend
//   DATABASE_URL=<throwaway> npm run migrate
//   DATABASE_URL=<throwaway> PORT=8081 SMS_ENABLED=false WHATSAPP_ENABLED=false \
//     MAILCRM_SMTP_HOST=127.0.0.1 MAILCRM_SMTP_PORT=2526 MAILCRM_IMAP_HOST= MAILCRM_SMTP_ALLOW_PLAIN=true MAILCRM_TEST_TO= \
//     MAILCRM_MAILBOXES='[{"email":"smoke@fake.test","name":"Smoke Sender","password":"secret"},{"email":"wrongpw@fake.test","password":"nope"}]' \
//     npm run dev
//   SMOKE_BASE_URL=http://localhost:8081/api/v1 SMOKE_DATABASE_URL=<the same throwaway> node scripts/smoke-mailcrm.mjs
//
// SMOKE_SMTP_PORT (2526) is where the stand-in server listens; it accepts only smoke@fake.test with
// the password "secret", so wrongpw@fake.test is a mailbox whose Zoho password is wrong.
// SMOKE_DATABASE_URL is refused when it is the database backend/.env points at (the live preprod
// DB). The admin login defaults to the demo admin `npm run migrate` gives a throwaway database
// (919399385943 / admin456): SMOKE_ADMIN_MOBILE, SMOKE_ADMIN_PASSWORD.
//
// It spends 2 admin logins, creates 1 employee admin and one detached mailbox (deleted again) and
// leaves the employee behind. It takes a few seconds. Run it again after 20 seconds at the earliest:
// Diagnose and Send test have a 20-second cooldown per mailbox.
//
// What it proves:
//   - /admin/mailcrm is 401 without a token and 403 for an EMPLOYEE admin;
//   - the env mailboxes are listed and connected; their settings are the env servers with the address
//     as login, and no password is in any answer or anywhere in the database;
//   - nothing adds a mailbox, stores credentials or connects OAuth any more (404);
//   - the connection test, a real test send (seen by the stand-in server: subject, sender name and
//     address), and the 20-second cooldown between two test sends (429 COOLDOWN with retryAfter);
//   - Diagnose passes every stage and stores its report; a wrong Zoho password fails the test and
//     fails Diagnose at the login stage;
//   - limits and warm-up: the effective daily cap follows the warm-up start; pause / unpause;
//   - a mailbox that left env is listed as detached, can't be tested (409), and can be deleted (then 404);
//   - a mailbox still in env can't be deleted (409).
import { BAD_MAILBOX, MAILBOX, SMTP_PORT, call, checks, mc, openSmokeDb, ownerLogin, standInSmtp } from './smoke-mailcrm-lib.mjs';

const { db, q } = openSmokeDb();
const t = checks();
const ok = t.ok;

const run = String(Date.now()).slice(-7);
const TEST_TO = `inbox-${run}@fake.test`;

// The stand-in for Zoho's SMTP (smoke-mailcrm-lib.mjs): AUTH PLAIN as smoke@fake.test / secret, no TLS.
const smtp = standInSmtp();
const received = smtp.received; // { from, to: [], data }

async function main() {
  await smtp.listen();

  console.log('\nGATE');
  ok((await mc('GET', '/mailboxes')).status === 401, 'no token: 401');
  const login = await ownerLogin();
  ok(login.status === 200 && login.token, `the platform owner logs in (${login.status})`);
  const owner = login.token;
  const empMobile = `9198${run}`.padEnd(12, '0').slice(0, 12);
  const created = await call('POST', '/admin/admins', { token: owner, body: { name: `MailCRM smoke ${run}`, mobile: empMobile, password: 'smoke-pass-1' } });
  ok(created.status === 201, `an employee admin is created (${created.status})`);
  const employee = (await call('POST', '/admin/auth/login', { body: { mobile: empMobile, password: 'smoke-pass-1' } })).json.token;
  for (const path of ['/mailboxes', '/smtp/accounts']) {
    const r = await mc('GET', path, { token: employee });
    ok(r.status === 403, `employee GET ${path}: 403 (${r.status})`);
  }
  const list = await mc('GET', '/mailboxes', { token: owner });
  ok(list.status === 200 && Array.isArray(list.json), `the owner lists mailboxes (${list.status})`);

  console.log('\nMAILBOXES FROM ENV');
  const box = list.json.find((m) => m.email === MAILBOX);
  const badBox = list.json.find((m) => m.email === BAD_MAILBOX);
  ok(box?.connected === true && box.detached === false && box.displayName === 'Smoke Sender', `${MAILBOX} is listed, connected, with its env name`);
  ok(badBox?.connected === true, `${BAD_MAILBOX} is listed too`);
  ok(!('provider' in (box ?? {})) && box?.imapConfigured === false, 'no provider field; IMAP off (MAILCRM_IMAP_HOST blank)');
  if (!box || !badBox) throw new Error('the env mailboxes are missing: start the API with the MAILCRM_MAILBOXES above');
  const id = box.id;
  const acc = await mc('GET', `/smtp/mailboxes/${id}`, { token: owner });
  ok(acc.status === 200 && acc.json.inEnv === true && acc.json.smtpHost === '127.0.0.1' && acc.json.smtpPort === SMTP_PORT && acc.json.smtpUsername === MAILBOX,
    `its settings are the env servers, the address as login (${acc.status})`);
  const all = await mc('GET', '/smtp/accounts', { token: owner });
  ok(all.status === 200 && !JSON.stringify([list.json, acc.json, all.json]).includes('secret'), 'no password in any answer');
  const stored = await q(`select row_to_json(m)::text as m, row_to_json(h)::text as h
                            from mailcrm_mailbox m left join mailcrm_mailbox_health h on h.mailbox_id = m.id`);
  const settings = await q('select value::text as v from mailcrm_setting');
  ok(![...stored.flatMap((r) => [r.m, r.h]), ...settings.map((r) => r.v)].some((t) => t && (t.includes('"secret"') || t.includes('nope'))), 'no password anywhere in the database');
  for (const [method, path] of [['POST', '/mailboxes'], ['PUT', `/smtp/mailboxes/${id}`], ['POST', '/smtp/diagnose'], ['GET', '/gmail/status'], ['POST', '/oauth/google/authorize'], ['POST', `/mailboxes/${id}/generate-connect-url`]]) {
    const r = await mc(method, path, { token: owner, body: method === 'GET' ? undefined : {} });
    ok(r.status === 404, `${method} ${path}: gone (${r.status})`);
  }
  const oauthPage = await call('GET', '/public/mailcrm/oauth/connected?email=a%40b.c&sig=0', { raw: true });
  ok(oauthPage.status === 404, `the public OAuth pages are gone (${oauthPage.status})`);
  const del = await mc('DELETE', `/mailboxes/${id}`, { token: owner });
  ok(del.status === 409 && del.json.error?.code === 'MAILBOX_IN_ENV', `a mailbox still in env can't be deleted (${del.status})`);

  console.log('\nTEST AND SEND');
  const test = await mc('POST', `/mailboxes/${id}/test`, { token: owner });
  ok(test.status === 200 && test.json.ok === true && test.json.smtp.ok === true, `connection test passes (${test.status}${test.json.smtp?.error ? `: ${test.json.smtp.error}` : ''})`);
  const badTest = await mc('POST', `/mailboxes/${badBox.id}/test`, { token: owner });
  ok(badTest.status === 200 && badTest.json.ok === false && /Authentication failed/.test(badTest.json.smtp?.error ?? ''), `a wrong Zoho password fails the test as an authentication error (${badTest.status})`);

  const before = received.length;
  const send = await mc('POST', `/mailboxes/${id}/send-test`, { token: owner, body: { toEmail: TEST_TO } });
  ok(send.status === 200 && send.json.ok === true, `test send accepted (${send.status}${send.json.message ? `: ${send.json.message}` : ''})`);
  const got = received.slice(before).find((m) => m.to.some((t) => t.includes(TEST_TO)));
  ok(!!got && /Subject: MailCRM test email/i.test(got.data), 'the stand-in server got it, with its subject');
  ok(!!got && got.from.includes(MAILBOX) && /From: "?Smoke Sender"? <smoke@fake\.test>/i.test(got.data), 'sent from the mailbox, with its sender name');
  const again = await mc('POST', `/mailboxes/${id}/send-test`, { token: owner, body: { toEmail: TEST_TO } });
  ok(again.status === 429 && again.json.error?.code === 'COOLDOWN' && again.json.error?.details?.some((d) => d.field === 'retryAfter'), `a second test send within 20 s: 429 COOLDOWN with retryAfter (${again.status})`);

  console.log('\nDIAGNOSE');
  const diag = await mc('POST', `/smtp/mailboxes/${id}/diagnose`, { token: owner, body: {} });
  ok(diag.status === 200 && diag.json.ok === true, `every stage passes (${diag.status}: ${diag.json.verdict ?? diag.json.error?.message ?? ''})`);
  const after = await mc('GET', `/smtp/mailboxes/${id}`, { token: owner });
  ok(after.json.lastDiagnostic?.ok === true && after.json.lastTestOk === true, 'the report is stored on the mailbox');
  const wrong = await mc('POST', `/smtp/mailboxes/${badBox.id}/diagnose`, { token: owner, body: {} });
  const authStage = wrong.json.stages?.find((s) => s.name === 'auth');
  ok(wrong.status === 200 && wrong.json.ok === false && authStage && authStage.ok === false, `a wrong Zoho password fails at the login stage (${wrong.status})`);
  ok(!JSON.stringify(wrong.json).includes('nope'), 'the transcript does not show the password');

  console.log('\nLIMITS, WARM-UP, PAUSE');
  const patch = await mc('PATCH', `/mailboxes/${id}`, {
    token: owner,
    body: { maxPerDay: 100, waitMinutes: 3, jitterSeconds: 90, rampUpEnabled: true, rampUpStart: 7, rampUpStep: 2 },
  });
  ok(patch.status === 200 && patch.json.maxPerDay === 100 && patch.json.effectiveMaxPerDay === 7, `warm-up on: today's cap is the start, 7 (${patch.status}, ${patch.json.effectiveMaxPerDay})`);
  const tooMany = await mc('PATCH', `/mailboxes/${id}`, { token: owner, body: { maxPerDay: 5000 } });
  ok(tooMany.status === 400, `5000 a day: 400 (${tooMany.status})`);
  const paused = await mc('POST', `/mailboxes/${id}/pause`, { token: owner, body: { action: 'pause_leads' } });
  ok(paused.status === 200 && paused.json.paused === true && paused.json.rampUpPausedAt, `paused, warm-up clock frozen (${paused.status})`);
  const twice = await mc('POST', `/mailboxes/${id}/pause`, { token: owner, body: { action: 'reassign' } });
  ok(twice.status === 400, `pausing a paused mailbox: 400 (${twice.status})`);
  const resumed = await mc('POST', `/mailboxes/${id}/unpause`, { token: owner });
  ok(resumed.status === 200 && resumed.json.paused === false && !resumed.json.rampUpPausedAt, `resumed (${resumed.status})`);
  // Leave it as the next run expects it.
  await mc('PATCH', `/mailboxes/${id}`, { token: owner, body: { maxPerDay: 50, waitMinutes: 5, jitterSeconds: 180, rampUpEnabled: false } });

  console.log('\nA MAILBOX THAT LEFT ENV');
  // What the boot sync leaves behind when an address is taken out of MAILCRM_MAILBOXES.
  const gone = `gone-${run}@fake.test`;
  const [row] = await q(`insert into mailcrm_mailbox (email, display_name, detached, paused) values ($1, 'Gone', true, true) returning id`, [gone]);
  const listed = (await mc('GET', '/mailboxes', { token: owner })).json.find((m) => m.id === row.id);
  ok(listed?.detached === true && listed.connected === false, 'listed as detached, not connected');
  const goneTest = await mc('POST', `/mailboxes/${row.id}/test`, { token: owner });
  ok(goneTest.status === 409 && goneTest.json.error?.code === 'MAILBOX_NOT_IN_ENV', `it can't be tested (${goneTest.status})`);
  const goneDel = await mc('DELETE', `/mailboxes/${row.id}`, { token: owner });
  ok(goneDel.status === 200, `it can be deleted (${goneDel.status})`);
  ok((await mc('GET', `/mailboxes/${row.id}`, { token: owner })).status === 404, 'then 404');
}

main()
  .catch((err) => {
    t.fail++;
    console.error('  ✗ FAIL: threw', err);
  })
  .finally(async () => {
    console.log(`\n${t.pass} passed, ${t.fail} failed`);
    await db.end().catch(() => undefined);
    smtp.close();
    process.exit(t.fail ? 1 : 0);
  });
