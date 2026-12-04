// Proves the API's general limits count only requests that FAIL with the caller's error (client,
// 2026-12-04), and that the global ceiling (600 a minute) counts a signed-in account's failures per
// account, not per address (backend/src/middleware/rate-limit.ts countFailuresOnly, globalKey).
//
// The bug this began with: the admin panel, owner-web and the store pages run on one host, so their
// calls for every user arrive from ONE address. Counting every request per address, past 600 a minute
// the platform owner's /admin/me got a 429; the admin panel read "not the owner", WACRM answered 404,
// and the sidebar lost Team, Billing, Inquiries and WACRM. Here this machine plays that shared host.
//
// Needs a running API and a migrated throwaway DB (the demo admin comes from `npm run migrate`).
// Run it against a freshly started API: it spends this address's whole minute of failures.
//   SMOKE_BASE_URL=http://localhost:8090/api/v1 node scripts/smoke-global-limit.mjs
// Optional: SMOKE_ADMIN_MOBILE / SMOKE_ADMIN_PASSWORD (default: the migrate demo admin).

const BASE = process.env.SMOKE_BASE_URL ?? 'http://localhost:8080/api/v1';
const ROOT = BASE.replace(/\/api\/v1\/?$/, '');
const ADMIN_MOBILE = process.env.SMOKE_ADMIN_MOBILE ?? '919399385943';
const ADMIN_PASSWORD = process.env.SMOKE_ADMIN_PASSWORD ?? 'admin456';

let fail = 0;
const ok = (cond, name) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}`);
  if (!cond) fail++;
};

/** `n` requests, 50 at a time; a tally of their statuses. */
async function spend(n, url, headers = {}) {
  const tally = {};
  for (let done = 0; done < n; done += 50) {
    const batch = await Promise.all(Array.from({ length: Math.min(50, n - done) }, () => fetch(url, { headers }).then((r) => r.status)));
    for (const s of batch) tally[s] = (tally[s] ?? 0) + 1;
  }
  return tally;
}

// Sign in first: a sign-in is signed out, so it would be blocked once this address's failures run out.
const login = await fetch(`${BASE}/admin/auth/login`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ mobile: ADMIN_MOBILE, password: ADMIN_PASSWORD }),
});
const { token } = await login.json().catch(() => ({}));
ok(login.status === 200 && typeof token === 'string', 'admin signs in');
if (!token) process.exit(1);
const owner = { authorization: `Bearer ${token}` };

// Requests that work are never limited: well past the 600 a minute, signed out and signed in.
const healthy = await spend(700, `${ROOT}/healthz`);
ok(healthy[200] === 700, `700 signed-out requests that work in a minute: all answered (${JSON.stringify(healthy)})`);
const reads = await spend(700, `${BASE}/admin/me`, owner);
ok(reads[200] === 700, `700 of the owner's /admin/me in a minute: all answered (${JSON.stringify(reads)})`);

// Failures count: 600 refused tokens from this address, then it is blocked.
const refused = await spend(601, `${BASE}/admin/me`, { authorization: 'Bearer not-a-real-token' });
ok(refused[401] === 600 && refused[429] === 1, `600 refused tokens, then 429 (${JSON.stringify(refused)})`);
const blocked = await fetch(`${ROOT}/healthz`);
ok(blocked.status === 429, `the address is now blocked, even for a request that would work (got ${blocked.status})`);

// The platform owner, from the same address, is not: their failures are counted on their own.
const me = await fetch(`${BASE}/admin/me`, { headers: owner });
ok(me.status === 200 && (await me.json()).role === 'owner', `the owner's /admin/me still answers "owner" from the blocked address (got ${me.status})`);

console.log(fail ? `\n${fail} FAILED` : '\nall passed');
process.exit(fail ? 1 : 0);
