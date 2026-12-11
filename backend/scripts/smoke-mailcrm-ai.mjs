// Smoke test for MailCRM's AI settings coming from env (docs/mailcrm.md §5D.1, owner 2026-12-11): the
// provider, model and key are the backend's AUTOFILL_API_KEY / AUTOFILL_MODEL (Groq), Settings keeps
// only the on switch, and Quickly's provider and model lists are gone. Real HTTP against a running
// API and SQL against its migrated throwaway database.
//
// Nothing leaves the machine: the API under test runs with AUTOFILL_API_KEY blank, so every answer
// here comes before any call to Groq. Switching on with a real key, the test call and classifying
// with the env settings are proved by the unit tests (tests/unit/mailcrm-extras.test.ts), against a
// stubbed provider.
//
// RUNNING IT
//   cd backend
//   DATABASE_URL=<throwaway> npm run migrate
//   DATABASE_URL=<throwaway> PORT=8081 SMS_ENABLED=false WHATSAPP_ENABLED=false AUTOFILL_API_KEY= \
//     MAILCRM_SMTP_HOST=127.0.0.1 MAILCRM_SMTP_PORT=2526 MAILCRM_IMAP_HOST= MAILCRM_SMTP_ALLOW_PLAIN=true MAILCRM_TEST_TO= \
//     MAILCRM_MAILBOXES='[{"email":"smoke@fake.test","name":"Smoke Sender","password":"secret"}]' \
//     npx tsx src/server.ts
//   SMOKE_BASE_URL=http://localhost:8081/api/v1 SMOKE_DATABASE_URL=<the same throwaway> node scripts/smoke-mailcrm-ai.mjs
//
// AUTOFILL_API_KEY= on the command line matters: backend/.env may hold a real Groq key, and dotenv
// never overrides a variable that is already set. The script refuses to run when the API reports a
// key. About 15 seconds (it waits out the API's 5-second settings cache once). The feature is left
// switched off, its stored row trimmed to the four fields this version keeps.
import { checks, mc, openSmokeDb, ownerLogin, sleep } from './smoke-mailcrm-lib.mjs';

const { db, q } = openSmokeDb();
const t = checks();
const { ok } = t;
const FEATURE = 'reply_classifier';
const ROW = `ai:${FEATURE}`;

async function main() {
  console.log('\n— Owner-only');
  ok((await mc('GET', '/settings/ai')).status === 401, 'no token → 401');
  const login = await ownerLogin();
  if (login.status !== 200) throw new Error(`owner login failed: ${login.status}`);
  const token = login.token;
  const as = (method, path, body) => mc(method, path, { token, body });

  console.log('\n— The provider, model and key come from env');
  const list = await as('GET', '/settings/ai');
  ok(list.status === 200 && Array.isArray(list.json.features), 'GET /settings/ai → 200 with the features');
  const f = list.json.features?.find((x) => x.id === FEATURE);
  if (f?.apiKeySet) {
    console.error('\nThe API under test has AUTOFILL_API_KEY set. Restart it with AUTOFILL_API_KEY= (see the header), so nothing reaches Groq.');
    process.exit(1);
  }
  ok(f?.provider === 'groq' && f?.providerLabel === 'Groq', 'the provider is Groq');
  ok(typeof f?.model === 'string' && f.model.length > 0, `the model is AUTOFILL_MODEL's value (${f?.model})`);
  ok(f?.keyVar === 'AUTOFILL_API_KEY' && f?.modelVar === 'AUTOFILL_MODEL', 'the view names the two env variables');
  ok(f?.apiKeySet === false && f?.connectionTested === false, 'no key in env: apiKeySet false, not tested');
  ok(!('apiKeyMasked' in (f ?? {})) && !('endpoint' in (f ?? {})), 'no masked key or endpoint any more');

  console.log('\n— Nothing to type in: the old inputs are refused');
  for (const extra of [{ provider: 'openai' }, { model: 'gpt-4o' }, { apiKey: 'sk-typed-key' }, { endpoint: 'https://x.openai.azure.com' }]) {
    const r = await as('POST', `/settings/ai/${FEATURE}`, { enabled: false, ...extra });
    ok(r.status === 400, `save with ${Object.keys(extra)[0]} → 400`);
  }
  ok((await as('POST', `/settings/ai/${FEATURE}/verify`, { apiKey: 'sk-typed-key' })).status === 400, 'test with a typed key → 400');
  ok((await as('GET', '/settings/ai/providers')).status === 404, 'GET /settings/ai/providers → 404 (the provider list is gone)');
  ok((await as('POST', '/settings/ai/providers/groq/models', {})).status === 404, 'POST …/providers/groq/models → 404 (the model list is gone)');

  console.log('\n— Without AUTOFILL_API_KEY the feature cannot be switched on');
  const on = await as('POST', `/settings/ai/${FEATURE}`, { enabled: true });
  ok(on.status === 400 && /AUTOFILL_API_KEY/.test(on.json?.error?.message ?? ''), `switch on → 400 naming AUTOFILL_API_KEY (${on.json?.error?.message ?? on.status})`);
  ok((await as('GET', `/settings/ai/${FEATURE}`)).json?.enabled === false, 'still off');
  const test = await as('POST', `/settings/ai/${FEATURE}/verify`, {});
  ok(test.status === 200 && test.json.ok === false && /AUTOFILL_API_KEY/.test(test.json.error ?? ''), 'Test connection → not ok, naming AUTOFILL_API_KEY');
  const health = await as('GET', '/health');
  const hf = health.json?.aiFeatures?.find((x) => x.id === FEATURE);
  ok(health.status === 200 && hf?.apiKeySet === false && hf?.enabled === false, 'Health reads the env: no key, off');

  console.log('\n— A provider and key saved before the change are ignored, then dropped');
  await q(
    `insert into mailcrm_setting (key, value) values ($1, $2::jsonb)
     on conflict (key) do update set value = excluded.value`,
    [ROW, JSON.stringify({ enabled: false, provider: 'openai', model: 'gpt-4o', apiKey: 'enc1:legacy-sealed-key', endpoint: '', tested: true })],
  );
  await sleep(5_500); // the API's settings cache
  const legacy = (await as('GET', `/settings/ai/${FEATURE}`)).json;
  ok(legacy?.provider === 'groq' && legacy?.connectionTested === false, 'the old provider and its test are not read');
  ok((await as('POST', `/settings/ai/${FEATURE}`, { enabled: false })).status === 200, 'switch off → 200');
  const row = (await q('select value from mailcrm_setting where key = $1', [ROW]))[0]?.value;
  ok(
    row && Object.keys(row).sort().join(',') === 'enabled,lastError,lastErrorAt,testedFp' && row.enabled === false,
    `the saved row keeps only enabled, testedFp, lastError, lastErrorAt (${JSON.stringify(row)})`,
  );
}

try {
  await main();
} catch (err) {
  t.fail++;
  console.log('  ✗ FAIL: the script stopped:', err?.message ?? err);
} finally {
  await db.end();
}
console.log(`\n${t.pass} passed, ${t.fail} failed`);
process.exit(t.fail ? 1 : 0);
