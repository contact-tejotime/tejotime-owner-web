// End-to-end smoke test for MailCRM Phase 7 (docs/mailcrm.md): API keys, the API-key mount
// (/api/v1/mailcrm-api), MCP, and backups — settings, a run that keeps a copy and posts it to a
// webhook, downloads, and a restore in its three steps — over real HTTP against a running API and a
// migrated throwaway database, which this script also reads.
//
// Nothing leaves the machine: backup copies go to a stand-in S3 bucket and the backup webhook is a
// stand-in receiver, both on 127.0.0.1. The webhook is a localhost URL, which only development mode
// accepts.
//
// RUNNING IT
//   cd backend
//   DATABASE_URL=<throwaway> npm run migrate
//   DATABASE_URL=<throwaway> PORT=8081 SMS_ENABLED=false WHATSAPP_ENABLED=false MAILCRM_MODE=development \
//     MAILCRM_PUBLIC_BASE_URL=http://localhost:8081 \
//     MAILCRM_SMTP_HOST=127.0.0.1 MAILCRM_SMTP_PORT=2526 MAILCRM_IMAP_HOST= MAILCRM_SMTP_ALLOW_PLAIN=true MAILCRM_TEST_TO= \
//     MAILCRM_MAILBOXES='[{"email":"smoke@fake.test","name":"Smoke Sender","password":"secret"}]' \
//     S3_ENDPOINT=http://127.0.0.1:9199 S3_FORCE_PATH_STYLE=true S3_BUCKET=smoke-bucket \
//     S3_ACCESS_KEY_ID=smoke S3_SECRET_ACCESS_KEY=smoke \
//     npm run dev
//   SMOKE_BASE_URL=http://localhost:8081/api/v1 SMOKE_DATABASE_URL=<the same throwaway> node scripts/smoke-mailcrm-ops.mjs
//
// SMOKE_S3_PORT (9199) and SMOKE_HOOK_PORT (9198) are where the stand-ins listen. The S3_* variables
// above override backend/.env's bucket, so no copy is ever written to a real one.
//
// The restore REPLACES every MailCRM table of the throwaway database with the backup's, so run it
// on a database whose MailCRM data you do not need. It starts by forgetting the saved backup
// settings, spends 1 admin login and 17 of the 20 backup requests an owner gets per 10 minutes
// (run it again after 10 minutes, or restart the API), and takes ~15 seconds.
//
// What it proves:
//   - API keys: created once (the key itself is never stored), listed without the key, a key reaches
//     only its scopes, never the key routes or the restore, and stops working when revoked;
//   - MCP over the key: initialize, tools/list filtered by scope, tools/call;
//   - backup settings: cron and webhook checks, the webhook header and password stored sealed;
//   - "Run backup now": a copy in the bucket and the same bytes posted to the webhook as multipart
//     `file` with its Authorization header; only the newest 10 copies kept; copies listed,
//     downloaded and deleted;
//   - downloads: plain, a one-off password, the saved password, refused without a password;
//   - restore: the summary without a password (masked mailboxes), a wrong password refused, a
//     confirmation that works once, MailCRM's data back as it was, the backup settings kept, the
//     env mailbox still there, a queue rebuild requested; a plain file and a stored copy restore too;
//   - (0060, 2026-12-14) the campaign's batches come back as they were (numbers, times, each lead in
//     its batch with its old order), and the lead-order sequence is set past the restored rows.
import { BASE, checks, mc, openSmokeDb, ownerLogin, parseMultipart, standInS3, standInWebhook } from './smoke-mailcrm-lib.mjs';

const { db, q } = openSmokeDb();
const t = checks();
const ok = t.ok;
const run = String(Date.now()).slice(-7);

const s3 = standInS3();
const hook = standInWebhook();

/** A request on the API-key mount. */
async function api(method, path, { key, body, raw } = {}) {
  const res = await fetch(`${BASE}/mailcrm-api${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...(key ? { 'x-api-key': key } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (raw) return { status: res.status, bytes: Buffer.from(await res.arrayBuffer()), headers: res.headers };
  return { status: res.status, json: await res.json().catch(() => ({})) };
}

/** An owner request whose answer is a file. */
async function file(method, path, token, body) {
  const res = await fetch(`${BASE}/admin/mailcrm${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, bytes: Buffer.from(await res.arrayBuffer()), headers: res.headers };
}

/** Restore step 1: the file as the raw body. */
async function upload(token, bytes) {
  const res = await fetch(`${BASE}/admin/mailcrm/settings/backup/restore/metadata`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/octet-stream' },
    body: bytes,
  });
  return { status: res.status, json: await res.json().catch(() => ({})) };
}

const MAGIC = 'MAILCRMBK\x01';
const isBackup = (b) => b.subarray(0, 10).toString('latin1') === MAGIC;

async function main() {
  await s3.listen();
  await hook.listen();
  // A clean start: no saved password or webhook from an earlier run.
  await q(`delete from mailcrm_setting where key = 'backup'`);
  const login = await ownerLogin();
  ok(login.status === 200 && login.token, `the platform owner logs in (${login.status})`);
  const token = login.token;
  const as = (method, path, body) => mc(method, path, { token, body });

  console.log('\nAPI KEYS');
  const scopes = await as('GET', '/settings/api-keys/scopes');
  ok(scopes.status === 200 && scopes.json.scopes.includes('backup:write') && scopes.json.areas.some((a) => a.area === 'leads'), 'the scope catalogue lists every area');
  const created = await as('POST', '/settings/api-keys', {
    name: `Smoke ${run}`,
    scopes: ['leads:read', 'campaigns:write', 'backup:read', 'backup:write'],
    expiresInDays: 1,
  });
  const key = created.json.key;
  ok(created.status === 201 && /^mc_[A-Za-z0-9_-]{64}$/.test(key ?? ''), `a key is created and shown once (${created.status})`);
  ok(created.json.prefix === key?.slice(0, 12), 'its prefix is the first 12 characters');
  const [stored] = await q('select key_hash, prefix, scopes from mailcrm_api_key where id = $1', [created.json.id]);
  ok(stored && stored.key_hash !== key && !JSON.stringify(stored).includes(key), 'only a hash of the key is stored');
  const listed = await as('GET', '/settings/api-keys');
  ok(listed.json.some((k) => k.id === created.json.id && !('key' in k)), 'the list shows the key without the key itself');

  ok((await api('GET', '/leads')).status === 401, 'the mount refuses a request with no key (401)');
  const leadsByKey = await api('GET', '/leads', { key });
  ok(leadsByKey.status === 200 && Array.isArray(leadsByKey.json), `leads:read reads the leads (${leadsByKey.status})`);
  const noScope = await api('GET', '/mailboxes', { key });
  ok(noScope.status === 403 && noScope.json.error?.code === 'MISSING_SCOPE', `a missing scope is 403 MISSING_SCOPE (${noScope.status})`);
  ok((await api('GET', '/settings/api-keys', { key })).status === 403, 'no key reaches the key routes');
  // Nor stage or restore a backup, and the answer says who can. It said "done from the panel" until
  // the panel lost its restore screen (2026-12-11). The guard runs before the backup limiter, so
  // these four spend none of the 20 backup requests.
  for (const path of ['/settings/backup/copies/a.mcbk/stage', '/settings/backup/restore/metadata', '/settings/backup/restore/preview', '/settings/backup/restore/execute']) {
    const keyRestore = await api('POST', path, { key, body: { restoreToken: 'x'.repeat(20) } });
    ok(
      keyRestore.status === 403 && keyRestore.json.error?.message === 'Only the owner, signed in, can restore a backup; an API key cannot do it',
      `no key can restore, whatever its scopes, and the 403 says who can: ${path} (${keyRestore.status})`,
    );
  }
  ok((await api('GET', '/settings/backup/config', { key })).status === 200, 'backup:read reads the backup settings');

  console.log('\nMCP');
  const mcp = (body) => api('POST', '/mcp', { key, body });
  const init = await mcp({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'smoke', version: '1' } } });
  ok(init.status === 200 && init.json.result?.protocolVersion === '2025-06-18' && init.json.result.serverInfo?.name === 'mailcrm-leads', 'initialize answers with the version asked for');
  const tools = await mcp({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  const names = (tools.json.result?.tools ?? []).map((x) => x.name).sort();
  ok(JSON.stringify(names) === JSON.stringify(['add_campaign_leads', 'get_lead', 'list_leads']), `tools/list shows only what the scopes allow (${names.join(', ')})`);
  const called = await mcp({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_leads', arguments: { page: 1, page_size: 5 } } });
  ok(called.status === 200 && called.json.result?.isError !== true && Array.isArray(JSON.parse(called.json.result?.content?.[0]?.text ?? 'null')), 'tools/call list_leads answers with leads');
  const refused = await mcp({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'delete_lead', arguments: { lead_id: '11111111-1111-4111-8111-111111111111' } } });
  ok(refused.json.result?.isError === true, 'a tool outside the scopes is refused');
  const setup = await as('GET', '/settings/mcp-setup');
  ok(setup.status === 200 && setup.json.mcpHttpUrl?.endsWith('/mailcrm-api/mcp') && !JSON.stringify(setup.json).includes(key), 'the MCP setup shows the endpoint, never a key');

  console.log('\nBACKUP SETTINGS');
  // A batch of one lead each, so the two leads make two batches to bring back. Paused: no batch time
  // can come during the run.
  const camp = await as('POST', '/campaigns', { name: `Backup smoke ${run}`, batchSize: 1, paused: true, batchAuto: false });
  ok(camp.status === 201 || camp.status === 200, `a campaign to back up (${camp.status})`);
  const campaignId = camp.json.id;
  const added = await as('POST', `/campaigns/${campaignId}/leads`, [
    { email: `bk1-${run}@fake.test`, name: 'Before One' },
    { email: `bk2-${run}@fake.test`, name: 'Before Two' },
  ]);
  ok(added.status === 200 || added.status === 201, `two leads in it (${added.status})`);
  // The campaign's batches and each lead's place in them, compared after the restore.
  const batchState = async () =>
    JSON.stringify(
      await q(
        `select b.batch_no, b.scheduled_at, b.released_at, l.email, cl.seq::text
           from mailcrm_campaign_lead cl
           join mailcrm_lead l on l.id = cl.lead_id
           left join mailcrm_campaign_batch b on b.id = cl.batch_id
          where cl.campaign_id = $1 order by cl.seq`,
        [campaignId],
      ),
    );
  const batchesBefore = await batchState();
  ok(/"batch_no":1,.*"batch_no":2,/.test(batchesBefore), 'they make Batch 1 and Batch 2 (batch size 1)');

  const cfg0 = await as('GET', '/settings/backup/config');
  ok(cfg0.status === 200 && cfg0.json.keepCount === 10 && typeof cfg0.json.timezone === 'string', 'the backup settings are readable');
  const badCron = await as('PUT', '/settings/backup/config', { scheduleEnabled: true, cron: '0 3 * *', keepCopies: true, sendWebhook: false, webhookUrl: '' });
  ok(badCron.status === 400 && /five cron fields/.test(badCron.json.error?.message ?? ''), 'a four-field cron is refused');
  const noUrl = await as('PUT', '/settings/backup/config', { scheduleEnabled: false, cron: '', keepCopies: true, sendWebhook: true, webhookUrl: '' });
  ok(noUrl.status === 400, 'the webhook needs a URL');
  const nowhere = await as('PUT', '/settings/backup/config', { scheduleEnabled: true, cron: '0 3 * * *', keepCopies: false, sendWebhook: false, webhookUrl: '' });
  ok(nowhere.status === 400 && /where scheduled backups go/.test(nowhere.json.error?.message ?? ''), 'a schedule needs somewhere to go');
  const HOOK_SECRET = `Bearer smoke-hook-${run}`;
  const saved = await as('PUT', '/settings/backup/config', {
    scheduleEnabled: true,
    cron: '15 2 * * *',
    keepCopies: true,
    sendWebhook: true,
    webhookUrl: hook.url(),
    webhookAuthHeader: HOOK_SECRET,
  });
  ok(saved.status === 200 && saved.json.nextRunAt && saved.json.webhookAuthConfigured, `the schedule and webhook are saved; next run ${saved.json.nextRunAt}`);
  ok(saved.json.webhookAuthMasked && saved.json.webhookAuthMasked !== HOOK_SECRET && saved.json.webhookAuthMasked.includes('*'), 'the webhook header comes back masked');
  ok((await as('PUT', '/settings/backup/encryption', { encrypt: true, password: '', hint: '' })).status === 400, 'encryption on without a password is refused');
  ok((await as('PUT', '/settings/backup/encryption', { encrypt: true, password: 'short', hint: '' })).status === 400, 'a password under 8 characters is refused');
  const SAVED_PW = `smoke-password-${run}`;
  const enc = await as('PUT', '/settings/backup/encryption', { encrypt: true, password: SAVED_PW, hint: 'the smoke password' });
  ok(enc.status === 200 && enc.json.encryptionConfigured && enc.json.hint === 'the smoke password', 'the backup password is saved');
  const [setting] = await q(`select value::text as v from mailcrm_setting where key = 'backup'`);
  ok(setting && !setting.v.includes(SAVED_PW) && !setting.v.includes(`smoke-hook-${run}`), 'the password and the webhook header are stored sealed');

  console.log('\nRUN, COPIES, WEBHOOK');
  // Ten older copies are already in the bucket, so the run makes eleven and the oldest must go.
  const OLD_COPIES = Array.from({ length: 10 }, (_, i) => `mailcrm-backup-20200101T0000${String(i).padStart(2, '0')}Z.mcbk`);
  for (const name of OLD_COPIES) {
    s3.objects.set(`smoke-bucket/mailcrm/backups/${name}`, { body: Buffer.from('an older copy'), type: 'application/octet-stream', at: new Date('2020-01-01T00:00:00Z') });
  }
  const ran = await as('POST', '/settings/backup/run');
  ok(ran.status === 200 && ran.json.ok && ran.json.copy && ran.json.webhookOk === true && ran.json.encrypted, `Run backup now: copy ${ran.json.copy}, webhook ${ran.json.webhookOk}`);
  const object = s3.objects.get(`smoke-bucket/mailcrm/backups/${ran.json.copy}`);
  ok(object && isBackup(object.body) && object.body[10] === 1, 'the copy is in the bucket, encrypted');
  const post = hook.received.at(-1);
  const part = post ? parseMultipart(post.body, post.headers['content-type']).find((p) => p.name === 'file') : null;
  ok(post?.headers.authorization === HOOK_SECRET, 'the webhook got the Authorization header');
  ok(part && part.filename?.endsWith('.mcbk') && object && part.data.equals(object.body), 'the webhook got the same file as multipart field "file"');
  const copies = await as('GET', '/settings/backup/copies');
  ok(copies.status === 200 && copies.json[0]?.name === ran.json.copy, 'the copy is listed, newest first');
  ok(
    copies.json.length === 10 && !copies.json.some((c) => c.name === OLD_COPIES[0]) && !s3.objects.has(`smoke-bucket/mailcrm/backups/${OLD_COPIES[0]}`),
    `only the newest 10 copies are kept: the oldest of 11 is deleted (${copies.json.length} listed)`,
  );
  const copyBytes = await file('GET', `/settings/backup/copies/${ran.json.copy}`, token);
  ok(copyBytes.status === 200 && object && copyBytes.bytes.equals(object.body), 'the copy downloads as stored');
  ok((await file('GET', '/settings/backup/copies/..%2Fsecret.mcbk', token)).status !== 200, 'a copy name outside the folder is refused');
  const cfg1 = await as('GET', '/settings/backup/config');
  ok(cfg1.json.lastRun?.ok === true && cfg1.json.lastRun.trigger === 'manual', 'the last run is recorded');

  console.log('\nDOWNLOADS');
  const plain = await file('POST', '/settings/backup/download', token, { encrypt: false });
  ok(plain.status === 200 && isBackup(plain.bytes) && plain.bytes[10] === 0, 'a plain download');
  ok(/attachment; filename="mailcrm-backup-\d{8}T\d{6}Z\.mcbk"/.test(plain.headers.get('content-disposition') ?? ''), 'it downloads as mailcrm-backup-<time>.mcbk');
  const oneOff = await file('POST', '/settings/backup/download', token, { encrypt: true, password: 'one-off-password', hint: 'one off' });
  ok(oneOff.status === 200 && oneOff.bytes[10] === 1 && oneOff.bytes.includes(Buffer.from('one off')), 'a download with a one-off password and hint');
  const withSaved = await file('POST', '/settings/backup/download', token, { useSavedEncryption: true });
  ok(withSaved.status === 200 && withSaved.bytes[10] === 1 && withSaved.bytes.includes(Buffer.from('the smoke password')), 'a download with the saved password');
  ok((await as('POST', '/settings/backup/download', { encrypt: true, password: '' })).status === 400, 'an encrypted download needs a password');
  const byKey = await api('POST', '/settings/backup/download', { key, body: { encrypt: false }, raw: true });
  ok(byKey.status === 200 && isBackup(byKey.bytes), 'an API key with backup:read downloads one');

  console.log('\nRESTORE');
  // Change things after the backup: one lead gone, one new, the campaign renamed.
  const leadRows = await q(`select id, email from mailcrm_lead where email in ($1, $2)`, [`bk1-${run}@fake.test`, `bk2-${run}@fake.test`]);
  const bk2 = leadRows.find((r) => r.email.startsWith('bk2-'));
  ok((await as('DELETE', `/leads/${bk2.id}`)).status === 200, 'a lead is deleted after the backup');
  await as('POST', `/campaigns/${campaignId}/leads`, [{ email: `bk3-${run}@fake.test`, name: 'After Three' }]);
  ok((await as('PATCH', `/campaigns/${campaignId}`, { name: `Renamed ${run}` })).status === 200, 'the campaign is renamed after the backup');

  ok((await upload(token, Buffer.from('not a backup at all, just some bytes padding padding'))).json.error?.message === 'This is not a MailCRM backup file', 'a file that is not a backup is refused');
  const meta = await upload(token, oneOff.bytes);
  ok(meta.status === 200 && meta.json.uploadToken && meta.json.passwordRequired === true && meta.json.hint === 'one off', 'step 1: the summary, with the hint, before any password');
  ok(meta.json.backup?.counts?.leads >= 2 && meta.json.backup.mailboxEmails.every((e) => e.includes('***')), 'the summary counts the data and masks the mailboxes');
  ok(typeof meta.json.current?.counts?.leads === 'number', 'beside what MailCRM holds now');
  const wrong = await as('POST', '/settings/backup/restore/preview', { uploadToken: meta.json.uploadToken, password: 'wrong-password' });
  ok(wrong.status === 400 && /Wrong password/.test(wrong.json.error?.message ?? ''), 'step 2: a wrong password is refused');
  const checked = await as('POST', '/settings/backup/restore/preview', { uploadToken: meta.json.uploadToken, password: 'one-off-password' });
  ok(checked.status === 200 && checked.json.restoreToken && checked.json.tables?.length > 10, `step 2: the right one reads every table (${checked.json.tables?.length})`);
  ok(checked.json.backup?.mailboxEmails?.includes('smoke@fake.test'), 'after the password the addresses show in full');
  ok((await as('POST', '/settings/backup/restore/execute', { restoreToken: 'not-a-real-token-at-all' })).status === 400, 'step 3 refuses a token it never gave');
  const restored = await as('POST', '/settings/backup/restore/execute', { restoreToken: checked.json.restoreToken });
  ok(restored.status === 200 && restored.json.ok && restored.json.rows > 0, `step 3: restored ${restored.json.rows} rows`);
  const again = await as('POST', '/settings/backup/restore/execute', { restoreToken: checked.json.restoreToken });
  ok(again.status === 400, 'the confirmation works once');

  const after = (await q(`select email from mailcrm_lead where email like $1 order by email`, [`bk_-${run}@fake.test`])).map((r) => r.email);
  ok(JSON.stringify(after) === JSON.stringify([`bk1-${run}@fake.test`, `bk2-${run}@fake.test`]), `the leads are as they were (${after.join(', ')})`);
  const [campRow] = await q(`select name from mailcrm_campaign where id = $1`, [campaignId]);
  ok(campRow?.name === `Backup smoke ${run}`, 'the campaign has its old name');
  const batchesAfter = await batchState();
  ok(batchesAfter === batchesBefore, `its batches are as they were, each lead in its batch in its old order (${batchesAfter === batchesBefore ? 'same' : batchesAfter})`);
  const [seqRow] = await q(
    `select s.last_value::text as next, s.is_called, (select max(seq) from mailcrm_campaign_lead)::text as top
       from mailcrm_campaign_lead_seq_seq s`,
  );
  ok(
    seqRow && seqRow.is_called === false && BigInt(seqRow.next) === BigInt(seqRow.top ?? 0) + 1n,
    `the lead-order sequence goes on after the restored rows (next ${seqRow?.next}, highest ${seqRow?.top})`,
  );
  const cfg2 = await as('GET', '/settings/backup/config');
  ok(cfg2.json.sendWebhook === true && cfg2.json.encryptionConfigured === true && cfg2.json.cron === '15 2 * * *', 'the backup settings were kept');
  const boxes = await as('GET', '/mailboxes');
  ok(boxes.status === 200 && boxes.json.some((m) => m.email === 'smoke@fake.test'), 'the env mailbox is still there');
  const [rebuild] = await q(`select count(*)::int as n from mailcrm_job where kind = 'recalculate_global' and created_at > now() - interval '2 minutes'`);
  ok(rebuild.n >= 1, 'a queue rebuild was requested');

  const plainMeta = await upload(token, plain.bytes);
  ok(plainMeta.status === 200 && plainMeta.json.passwordRequired === false, 'a plain file needs no password');
  const plainCheck = await as('POST', '/settings/backup/restore/preview', { uploadToken: plainMeta.json.uploadToken, password: '' });
  const plainDone = plainCheck.json.restoreToken
    ? await as('POST', '/settings/backup/restore/execute', { restoreToken: plainCheck.json.restoreToken })
    : { status: 0, json: {} };
  ok(plainDone.status === 200 && plainDone.json.ok, 'and restores');

  const staged = await as('POST', `/settings/backup/copies/${ran.json.copy}/stage`);
  ok(staged.status === 200 && staged.json.passwordRequired === true, 'a stored copy can be restored from too');
  const stagedCheck = await as('POST', '/settings/backup/restore/preview', { uploadToken: staged.json.uploadToken, password: SAVED_PW });
  ok(stagedCheck.status === 200 && stagedCheck.json.restoreToken, 'with the saved password');

  console.log('\nCLEAN UP');
  ok((await as('DELETE', `/settings/backup/copies/${ran.json.copy}`)).status === 204, 'the copy is deleted');
  ok((await as('DELETE', `/settings/backup/copies/${ran.json.copy}`)).status === 404, 'and is gone');
  await as('PUT', '/settings/backup/config', { scheduleEnabled: false, cron: '0 3 * * *', keepCopies: true, sendWebhook: false, webhookUrl: '' });
  ok((await as('DELETE', `/settings/api-keys/${created.json.id}`)).status === 200, 'the key is revoked');
  ok((await api('GET', '/leads', { key })).status === 401, 'and no longer works');
  await as('DELETE', `/campaigns/${campaignId}`);
}

main()
  .catch((err) => {
    console.error(err);
    t.fail++;
  })
  .finally(async () => {
    await s3.close();
    await hook.close();
    await db.end();
    console.log(`\n${t.pass} passed, ${t.fail} failed`);
    process.exit(t.fail ? 1 : 0);
  });
