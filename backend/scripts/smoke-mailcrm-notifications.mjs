// End-to-end smoke test for MailCRM's notifications split by type (owner, 2026-12-15; docs/mailcrm.md
// §5C.2): a campaign of 1,000 emails made hundreds of "Email opened" notifications and the replies were
// lost among them, so the page has one pill per type with its count, and a picked type can be marked
// read or deleted in one go. Real HTTP against a running API and a migrated throwaway database, which
// this script also reads and writes.
//
// RUNNING IT: start the API as for smoke-mailcrm.mjs (see its header; no SMTP stand-in is needed),
// then
//   SMOKE_BASE_URL=http://localhost:8081/api/v1 SMOKE_DATABASE_URL=<the same throwaway> node scripts/smoke-mailcrm-notifications.mjs
// Seconds; one admin login; re-runnable. Its notifications carry a run-unique word in the title, and
// it deletes them and its second admin at the end. Its last check marks every notification of the
// signed-in owner read (the bodiless "Mark all as read"), which on a throwaway database is harmless.
//
// What it proves:
//   - `?event=` lists one type only, and `byEvent` gives every type's count and unread count under the
//     tab and the search but not the picked type (so the other pills keep their numbers);
//   - an unknown type is 400, and the old `category` filter still works (API keys, n8n);
//   - "Mark these as read" (`read-all` with a type and a search) marks only that type within the
//     search: other types, an untagged notification of the same type and another admin's stay unread;
//   - "Delete these" (`bulk-delete`) needs a type (400 without one, and nothing is deleted), deletes
//     only that type within the search, and on the Unread tab only the unread ones;
//   - `read-all` with no body still marks everything read (n8n's "Mark All Read"), and only the caller's.
import { ADMIN_MOBILE, checks, mc, openSmokeDb, ownerLogin } from './smoke-mailcrm-lib.mjs';

const { db, q } = openSmokeDb();
const t = checks();
const ok = t.ok;
const run = String(Date.now()).slice(-7);
const TAG = `nt${run}`;
const OTHER = `other${run}`;
let otherAdmin = null;
let token;

/** Writes one notification `ageMin` minutes old; title carries the tag the search narrows to. */
async function note(adminId, event, tag, { read = false, ageMin = 0 } = {}) {
  await q(
    `insert into mailcrm_notification (admin_id, event, title, message, read_at, created_at)
     values ($1, $2, $3, 'smoke', case when $4 then now() end, now() - make_interval(mins => $5))`,
    [adminId, event, `${event} ${tag}`, read, ageMin],
  );
}

const list = (qs) => mc('GET', `/notifications?${qs}`, { token });
const countsOf = (byEvent) => Object.fromEntries((byEvent ?? []).map((x) => [x.event, `${x.count}/${x.unread}`]));
const dbCount = async (adminId, where = 'true', params = []) =>
  (await q(`select count(*)::int as n from mailcrm_notification where admin_id = $1 and ${where}`, [adminId, ...params]))[0].n;

async function main() {
  console.log('\nSETUP');
  const login = await ownerLogin();
  ok(login.status === 200 && !!login.token, `the owner signs in (${login.status})`);
  if (!login.token) return;
  token = login.token;
  const [me] = await q('select id from admins where mobile = $1', [ADMIN_MOBILE]);
  ok(!!me, 'the owner is in admins');
  if (!me) return;
  // A second admin, never a login (inactive employee), so its notification proves the bulk actions
  // only ever reach the caller's own.
  [otherAdmin] = await q(
    `insert into admins (mobile, name, role, is_active) values ($1, 'Smoke second admin', 'employee', false) returning id`,
    [`9100${run}`],
  );

  // 5 opens (3 unread), 2 clicks (1 unread), 1 reply (unread), 1 sync failure (read).
  let age = 30;
  for (const read of [false, false, false, true, true]) await note(me.id, 'email.opened', TAG, { read, ageMin: age-- });
  for (const read of [false, true]) await note(me.id, 'email.clicked', TAG, { read, ageMin: age-- });
  await note(me.id, 'lead.replied', TAG, { ageMin: age-- });
  await note(me.id, 'token_expired', TAG, { read: true, ageMin: age-- });
  // Outside the search: the owner's own open with another word, and the other admin's open.
  await note(me.id, 'email.opened', OTHER);
  await note(otherAdmin.id, 'email.opened', TAG);
  ok((await dbCount(me.id, 'title like $2', [`%${TAG}`])) === 9, 'nine tagged notifications written for the owner');

  console.log('\nTHE LIST SPLIT BY TYPE');
  const opened = await list(`event=email.opened&q=${TAG}&limit=200`);
  ok(opened.status === 200, `?event=email.opened answers (${opened.status})`);
  ok(opened.json.items?.length === 5 && opened.json.items.every((x) => x.event === 'email.opened'), `it lists the 5 opens only (${opened.json.items?.length})`);
  ok(opened.json.matching === 5, `matching is 5 (${opened.json.matching})`);
  const want = { 'email.opened': '5/3', 'email.clicked': '2/1', 'lead.replied': '1/1', token_expired: '1/0' };
  ok(JSON.stringify(countsOf(opened.json.byEvent)) === JSON.stringify(Object.fromEntries(Object.entries(want).sort())), `byEvent counts every type, not just the picked one (${JSON.stringify(countsOf(opened.json.byEvent))})`);
  const clicked = await list(`event=email.clicked&q=${TAG}`);
  ok(clicked.json.items?.length === 2 && JSON.stringify(countsOf(clicked.json.byEvent)) === JSON.stringify(countsOf(opened.json.byEvent)), 'picking another type keeps every pill’s count');

  const unread = await list(`unreadOnly=true&event=email.opened&q=${TAG}`);
  ok(unread.json.items?.length === 3, `on the Unread tab, 3 unread opens (${unread.json.items?.length})`);
  const unreadCounts = countsOf(unread.json.byEvent);
  ok(unreadCounts['email.opened'] === '3/3' && unreadCounts['email.clicked'] === '1/1' && unreadCounts['lead.replied'] === '1/1' && !unreadCounts.token_expired, `and the pills count unread ones; the read sync failure has none (${JSON.stringify(unreadCounts)})`);

  const bad = await list('event=email.nope');
  ok(bad.status === 400, `an unknown type is 400 (${bad.status})`);
  const group = await list(`category=email&q=${TAG}`);
  ok(group.status === 200 && group.json.matching === 7, `the old category filter still works: 5 opens + 2 clicks (${group.json.matching})`);

  console.log('\nMARK THESE AS READ');
  const marked = await mc('POST', '/notifications/read-all', { token, body: { event: 'email.opened', q: TAG } });
  ok(marked.status === 200 && marked.json.updated === 3, `the 3 unread opens are marked read (${marked.status}, ${marked.json.updated})`);
  const afterMark = countsOf((await list(`q=${TAG}`)).json.byEvent);
  ok(afterMark['email.opened'] === '5/0' && afterMark['email.clicked'] === '2/1' && afterMark['lead.replied'] === '1/1', `only the opens: clicks and the reply stay unread (${JSON.stringify(afterMark)})`);
  ok((await dbCount(me.id, `title = $2 and read_at is null`, [`email.opened ${OTHER}`])) === 1, 'the owner’s open outside the search stays unread');
  ok((await dbCount(otherAdmin.id, 'read_at is null')) === 1, 'the other admin’s open stays unread');

  console.log('\nDELETE THESE');
  for (const body of [{}, { event: 'email.nope' }, { q: TAG }, { event: 'email.clicked', category: 'email' }]) {
    const r = await mc('POST', '/notifications/bulk-delete', { token, body });
    ok(r.status === 400, `bulk-delete ${JSON.stringify(body)} is 400 (${r.status})`);
  }
  ok((await dbCount(me.id, 'title like $2', [`%${TAG}`])) === 9, 'and nothing was deleted');

  const deleted = await mc('POST', '/notifications/bulk-delete', { token, body: { event: 'email.clicked', q: TAG } });
  ok(deleted.status === 200 && deleted.json.deleted === 2, `the 2 clicks are deleted (${deleted.status}, ${deleted.json.deleted})`);
  const afterDelete = countsOf((await list(`q=${TAG}`)).json.byEvent);
  ok(!afterDelete['email.clicked'] && afterDelete['email.opened'] === '5/0' && afterDelete['lead.replied'] === '1/1' && afterDelete.token_expired === '1/0', `the other types remain (${JSON.stringify(afterDelete)})`);

  const readOnly = await mc('POST', '/notifications/bulk-delete', { token, body: { event: 'token_expired', q: TAG, unreadOnly: true } });
  ok(readOnly.status === 200 && readOnly.json.deleted === 0, `on the Unread tab a read sync failure is not deleted (${readOnly.json.deleted})`);
  ok((await dbCount(me.id, `event = 'token_expired' and title like $2`, [`%${TAG}`])) === 1, 'it is still there');
  const unreadReply = await mc('POST', '/notifications/bulk-delete', { token, body: { event: 'lead.replied', q: TAG, unreadOnly: true } });
  ok(unreadReply.json.deleted === 1, `while the unread reply is (${unreadReply.json.deleted})`);
  ok((await dbCount(me.id, `title = $2`, [`email.opened ${OTHER}`])) === 1 && (await dbCount(otherAdmin.id)) === 1, 'the open outside the search and the other admin’s are untouched');

  console.log('\nMARK ALL AS READ, NO BODY (n8n)');
  const all = await mc('POST', '/notifications/read-all', { token });
  ok(all.status === 200 && all.json.updated >= 1, `read-all with no body still works (${all.status}, ${all.json.updated})`);
  ok((await dbCount(me.id, 'read_at is null')) === 0, 'every one of the owner’s notifications is read');
  ok((await dbCount(otherAdmin.id, 'read_at is null')) === 1, 'and the other admin’s is not');
}

try {
  await main();
} catch (err) {
  t.fail++;
  console.error('  ✗ FAIL: threw', err);
} finally {
  await q(`delete from mailcrm_notification where title like $1 or title like $2`, [`% ${TAG}`, `% ${OTHER}`]).catch(() => undefined);
  if (otherAdmin) await q('delete from admins where id = $1', [otherAdmin.id]).catch(() => undefined);
  await db.end();
  console.log(`\n${t.pass} passed, ${t.fail} failed`);
  process.exit(t.fail ? 1 : 0);
}
