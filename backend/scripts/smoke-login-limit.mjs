// The login limiters count WRONG PASSWORDS ONLY, end to end: a running API over real HTTP, against
// a seeded THROWAWAY database. Client decision 2026-12-04; docs/12-rate-limiting.md.
//
// RUNNING IT — against a FRESHLY STARTED API (the limiter store is in memory):
//   cd backend && DATABASE_URL=<throwaway> npm run migrate && npm run seed && npm run dev
//   node scripts/smoke-login-limit.mjs
//
// What it proves, through the same endpoints owner-web, the app and the admin panel call:
//   - signing in successfully never uses up an attempt: 12 owner and 12 admin sign-ins in a row
//     all work (before 2026-12-04 the 11th was "Too many requests");
//   - a wrong password is a 401 that DOES count: 10 refusals on one number, then that number gets
//     429 RATE_LIMITED, with Retry-After;
//   - ADMIN numbers each have their own 10: one admin number locked out leaves another admin's
//     sign-in working from the same IP (before, admin login's `mobile` was never read, so every
//     admin shared one bucket — and the admin panel sends every admin's login from its server IP).
//
// The locked numbers are run-unique and match no account, so nothing real is locked. The seeded
// owner takes 2 wrong passwords per run (proving the real bcrypt refusal is a 401 that is counted
// without blocking), and the demo admin 1, so up to 5 runs fit in 5 minutes; restart the API to
// start over. Each run spends 12 of the 60-per-5-minutes refusals for the whole IP (`loginIp`,
// which only owner login has), so the 5th run inside 5 minutes may hit that ceiling instead.
//
// Credentials: the seeded owner (919399385943 / password123) and the demo admin `npm run migrate`
// gives a throwaway database (SMOKE_ADMIN_MOBILE / SMOKE_ADMIN_PASSWORD, default
// 919399385943 / admin456). SMOKE_BASE_URL points the run at a non-default port.
const BASE = process.env.SMOKE_BASE_URL ?? 'http://localhost:8080/api/v1';
const OWNER_PHONE = process.env.SMOKE_OWNER_PHONE ?? '919399385943';
const OWNER_PASSWORD = process.env.SMOKE_OWNER_PASSWORD ?? 'password123';
const ADMIN_MOBILE = process.env.SMOKE_ADMIN_MOBILE ?? '919399385943';
const ADMIN_PASSWORD = process.env.SMOKE_ADMIN_PASSWORD ?? 'admin456';
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log('  ✓', m); } else { fail++; console.log('  ✗ FAIL:', m); } };

async function call(method, path, body) {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json, headers: res.headers };
}
const ownerLogin = (phone, password) => call('POST', '/auth/login', { phone, password });
const adminLogin = (mobile, password) => call('POST', '/admin/auth/login', { mobile, password });

/** `n` attempts one after another; their statuses. */
async function statuses(n, attempt) {
  const out = [];
  for (let i = 0; i < n; i++) out.push((await attempt(i)).status);
  return out;
}
const all = (list, status) => list.length > 0 && list.every((s) => s === status);

async function main() {
  // Run-unique numbers that match no owner and no admin: locking them out harms nobody.
  const tail = String(Date.now()).slice(-8);
  const strangerOwner = `9170${tail}`;
  const strangerAdmin = `9171${tail}`;

  console.log('OWNER LOGIN: SIGNING IN SUCCESSFULLY NEVER USES UP AN ATTEMPT');
  const owner12 = await statuses(12, () => ownerLogin(OWNER_PHONE, OWNER_PASSWORD));
  ok(all(owner12, 200), `12 successful owner sign-ins in a row all work (got ${owner12.join(',')})`);

  console.log('OWNER LOGIN: A WRONG PASSWORD IS A COUNTED 401');
  const wrong2 = await statuses(2, () => ownerLogin(OWNER_PHONE, 'not-the-password'));
  ok(all(wrong2, 401), `a wrong password on the real account → 401 (got ${wrong2.join(',')})`);
  const after = await ownerLogin(OWNER_PHONE, OWNER_PASSWORD);
  ok(after.status === 200 && after.json.accessToken, 'two refusals do not block the right password');

  console.log('OWNER LOGIN: 10 REFUSALS LOCK THAT NUMBER, AND ONLY THAT NUMBER');
  const ten = await statuses(10, () => ownerLogin(strangerOwner, 'guess'));
  ok(all(ten, 401), `10 guesses on an unknown number → 401 each (got ${ten.join(',')})`);
  const locked = await ownerLogin(strangerOwner, 'guess');
  ok(locked.status === 429 && locked.json.error?.code === 'RATE_LIMITED', `the 11th → 429 RATE_LIMITED (got ${locked.status})`);
  ok(Number(locked.headers.get('retry-after')) > 0, `with Retry-After (got ${locked.headers.get('retry-after')})`);
  const stillFine = await ownerLogin(OWNER_PHONE, OWNER_PASSWORD);
  ok(stillFine.status === 200, 'the seeded owner, same IP, still signs in');

  console.log('ADMIN LOGIN: SIGNING IN SUCCESSFULLY NEVER USES UP AN ATTEMPT');
  const admin12 = await statuses(12, () => adminLogin(ADMIN_MOBILE, ADMIN_PASSWORD));
  if (admin12[0] === 401) {
    fail++;
    console.log(`  ✗ FAIL: the admin login ${ADMIN_MOBILE} was refused — set SMOKE_ADMIN_MOBILE / SMOKE_ADMIN_PASSWORD`);
  } else {
    ok(all(admin12, 200), `12 successful admin sign-ins in a row all work (got ${admin12.join(',')})`);
  }

  console.log('ADMIN LOGIN: EACH MOBILE NUMBER HAS ITS OWN 10');
  const adminTen = await statuses(10, () => adminLogin(strangerAdmin, 'guess'));
  ok(all(adminTen, 401), `10 guesses on an unknown admin number → 401 each (got ${adminTen.join(',')})`);
  const adminLocked = await adminLogin(strangerAdmin, 'guess');
  ok(adminLocked.status === 429, `the 11th → 429 (got ${adminLocked.status})`);
  const realAdmin = await adminLogin(ADMIN_MOBILE, ADMIN_PASSWORD);
  ok(
    realAdmin.status === 200 && typeof realAdmin.json.token === 'string',
    `the real admin, same IP, still signs in (got ${realAdmin.status}; before 2026-12-04 every admin shared one bucket)`,
  );
  const wrongAdmin = await adminLogin(ADMIN_MOBILE, 'not-the-password');
  ok(wrongAdmin.status === 401, `a wrong admin password → 401 (got ${wrongAdmin.status})`);

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
