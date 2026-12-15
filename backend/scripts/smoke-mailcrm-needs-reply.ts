// MailCRM Inbox "Needs reply" (TSB-24, migration 0063, docs/mailcrm.md §5B.3), end to end.
//
// WHY: opening a lead's reply clears its unread dot, so a reply nobody answered used to vanish among
// the read threads. `mailcrm_thread.needs_reply` stays on from a lead's reply until someone answers it
// from the Inbox or says "No reply needed", and the Inbox has a "Needs reply · N" pill.
//
// HOW: mail arrives through the REAL `processInbound` (the code the IMAP sync calls for every message),
// run in this process against the same throwaway database as the API, and everything else goes over
// real HTTP: the list, the count, the thread, the "No reply needed" button and its Undo, and a reply
// sent from the Inbox through the SMTP stand-in.
//
// RUNNING IT
//   1. A migrated throwaway database and an API on it with MailCRM's smoke mailbox, as in
//      smoke-mailcrm.mjs's header (MAILCRM_MAILBOXES with smoke@fake.test / "secret",
//      MAILCRM_SMTP_HOST=127.0.0.1, MAILCRM_SMTP_PORT=2526, MAILCRM_SMTP_ALLOW_PLAIN=true, no IMAP).
//   2. DATABASE_URL=<the same throwaway> SMOKE_BASE_URL=http://localhost:8081/api/v1 \
//        npx tsx scripts/smoke-mailcrm-needs-reply.ts
//   It starts the SMTP stand-in on 2526 itself. DATABASE_URL must be exported, and it refuses the
//   database backend/.env points at. Seconds; one admin login; re-runnable: its lead and addresses are
//   run-unique and it deletes its threads, messages and lead at the end.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const url = process.env.DATABASE_URL;
if (!url) {
  console.error('DATABASE_URL is required (export the throwaway database the API under test uses).');
  process.exit(2);
}
try {
  const dotenvUrl = readFileSync(join(__dirname, '..', '.env'), 'utf8')
    .split(/\r?\n/)
    .find((l) => l.startsWith('DATABASE_URL='))
    ?.slice('DATABASE_URL='.length)
    .trim()
    .replace(/^["']|["']$/g, '');
  if (dotenvUrl && dotenvUrl === url) {
    console.error('Refusing: DATABASE_URL is the database backend/.env points at. Use a throwaway one.');
    process.exit(2);
  }
} catch {
  // No backend/.env: nothing to compare against.
}

// Set before the app's env module loads (dotenv never overrides a variable that is already set).
Object.assign(process.env, {
  MAILCRM_MODE: 'production',
  MAILCRM_PANEL_URL: '',
  MAILCRM_IMAP_HOST: '',
  LOG_LEVEL: process.env.LOG_LEVEL ?? 'warn',
});
const placeholders: Record<string, string> = {
  S3_ENDPOINT: 'https://example.invalid',
  S3_ACCESS_KEY_ID: 'smoke',
  S3_SECRET_ACCESS_KEY: 'smoke',
  S3_BUCKET: 'smoke',
  JWT_ACCESS_SECRET: 'smoke-access-secret-xxxx',
  JWT_REFRESH_SECRET: 'smoke-refresh-secret-xxxx',
  CUSTOMER_TOKEN_SECRET: 'smoke-customer-secret-xxxx',
  TICKET_URL_HMAC_SECRET: 'smoke-ticket-secret-xxxxx',
  ENCRYPTION_DATA_KEY: Buffer.alloc(32, 'smoke').toString('base64'),
};
for (const [k, v] of Object.entries(placeholders)) process.env[k] = process.env[k] ?? v;

const BASE = process.env.SMOKE_BASE_URL ?? 'http://localhost:8080/api/v1';
const ADMIN_MOBILE = process.env.SMOKE_ADMIN_MOBILE ?? '919399385943';
const ADMIN_PASSWORD = process.env.SMOKE_ADMIN_PASSWORD ?? 'admin456';
const MAILBOX = 'smoke@fake.test';

let pass = 0;
let fail = 0;
const ok = (c: unknown, m: string) => {
  if (c) {
    pass++;
    console.log('  ✓', m);
  } else {
    fail++;
    console.log('  ✗ FAIL:', m);
  }
};

async function call(method: string, path: string, opts: { token?: string; body?: unknown } = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'content-type': 'application/json', ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}) },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const json: any = await res.json().catch(() => ({}));
  return { status: res.status, json };
}

async function main() {
  const { pool } = await import('../src/db/pool');
  const { processInbound } = await import('../src/modules/mailcrm/unibox/inbound');
  // @ts-expect-error plain .mjs helper without types
  const { standInSmtp } = await import('./smoke-mailcrm-lib.mjs');
  const q = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => (await pool.query(sql, params)).rows as T[];

  const run = String(Date.now()).slice(-8);
  const LEAD = `nr${run}@lead.test`;
  const STRANGER = `stranger${run}@other.test`;
  const threadIds = new Set<string>();
  let leadId: string | null = null;
  const smtp = standInSmtp();
  await smtp.listen();

  let seq = 0;
  const mail = (from: string, subject: string, text: string, inReplyTo: string | null = null) => {
    seq++;
    const id = `<nr${run}-${seq}@smoke.test>`;
    return {
      id,
      parsed: {
        messageKey: `nr-${run}-${seq}`,
        uid: null,
        folder: 'INBOX',
        rfcMessageId: id,
        inReplyTo,
        references: inReplyTo ? [inReplyTo] : [],
        from,
        fromName: '',
        to: [MAILBOX],
        cc: [],
        subject,
        date: new Date(Date.now() + seq * 1000),
        text,
        html: null,
        attachments: [],
      },
    };
  };

  try {
    console.log('\nSETUP');
    const login = await call('POST', '/admin/auth/login', { body: { mobile: ADMIN_MOBILE, password: ADMIN_PASSWORD } });
    ok(login.status === 200 && login.json.token, `the owner signs in (${login.status})`);
    const token: string = login.json.token;
    if (!token) return;
    const [mb] = await q<{ id: string; email: string }>('select id, email from mailcrm_mailbox where lower(email) = $1', [MAILBOX]);
    ok(!!mb, `the API's env mailbox ${MAILBOX} is in mailcrm_mailbox`);
    if (!mb) return;
    [{ id: leadId }] = await q<{ id: string }>(`insert into mailcrm_lead (email, name) values ($1, 'Needs Reply Smoke') returning id`, [LEAD]);

    const list = (qs = '') => call('GET', `/admin/mailcrm/unibox?${qs}`, { token });
    const thread = (id: string) => call('GET', `/admin/mailcrm/unibox/threads/${id}`, { token });
    const setNeeds = (id: string, needsReply: boolean) =>
      call('POST', `/admin/mailcrm/unibox/threads/${id}/needs-reply`, { token, body: { needsReply } });
    const waiting = async () => {
      const r = await list('needsReply=true&pageSize=200');
      return { status: r.status, count: r.json.needsReplyCount as number, ids: (r.json.items ?? []).map((i: { threadId: string }) => i.threadId) as string[] };
    };

    const before = await waiting();
    ok(before.status === 200 && typeof before.count === 'number', `GET /unibox?needsReply=true answers with needsReplyCount (${before.status}, ${before.count})`);

    console.log("\nA LEAD'S REPLY NEEDS A REPLY");
    const r1 = mail(LEAD, 'Re: TejoTime for your salon', 'Sounds good, how does it work?');
    const in1 = await processInbound(mb, r1.parsed);
    ok(in1.kind === 'lead_reply' && in1.threadId, `the real processInbound files it as a lead's reply (${in1.kind})`);
    const tLead = in1.threadId!;
    threadIds.add(tLead);
    let w = await waiting();
    ok(w.ids.includes(tLead), 'it is on the "Needs reply" list');
    ok(w.count === before.count + 1, `needsReplyCount went up by one (${before.count} → ${w.count})`);
    const all = await list('pageSize=200');
    const row = (all.json.items ?? []).find((i: { threadId: string }) => i.threadId === tLead);
    ok(row?.needsReply === true, 'the Leads list marks the row needsReply');
    let th = await thread(tLead);
    ok(th.status === 200 && th.json.needsReply === true, 'the thread says needsReply');

    const read = await call('POST', `/admin/mailcrm/unibox/threads/${tLead}/mark-read`, { token });
    w = await waiting();
    ok(read.status === 200 && w.ids.includes(tLead), 'reading it (mark-read) clears the unread dot but it still needs a reply');

    console.log('\nNOT FOR A BOUNCE OR OTHER MAIL');
    const bounce = mail(
      `mailer-daemon@${run}.smoke.test`,
      'Undelivered Mail Returned to Sender',
      `Final-Recipient: rfc822; nobody${run}@nowhere.test\nStatus: 5.1.1\n550 5.1.1 User unknown`,
    );
    const inB = await processInbound(mb, bounce.parsed);
    ok(inB.kind === 'bounce', `a bounce report is a bounce (${inB.kind})`);
    if (inB.threadId) threadIds.add(inB.threadId);
    const other = mail(STRANGER, 'A newsletter', 'Not a lead.');
    const inO = await processInbound(mb, other.parsed);
    ok(inO.kind === 'message', `mail from someone who is not a lead is just a message (${inO.kind})`);
    if (inO.threadId) threadIds.add(inO.threadId);
    w = await waiting();
    ok(!w.ids.includes(inB.threadId!) && !w.ids.includes(inO.threadId!), 'neither is on the "Needs reply" list');
    ok(w.count === before.count + 1, `the count did not move (${w.count})`);
    const bad = await setNeeds(inO.threadId!, true);
    ok(bad.status === 400, `"Needs a reply" on a thread that is not a lead's is 400 (${bad.status})`);
    const [{ n: strangerFlag }] = await q<{ n: boolean }>('select needs_reply as n from mailcrm_thread where id = $1', [inO.threadId]);
    ok(strangerFlag === false, 'and the flag stayed off in the database');

    console.log('\n"NO REPLY NEEDED" AND UNDO');
    const off = await setNeeds(tLead, false);
    ok(off.status === 200 && off.json.needsReply === false && off.json.needsReplyCount === before.count, `"No reply needed" → 200, needsReply false, count back (${off.status}, ${off.json.needsReplyCount})`);
    w = await waiting();
    ok(!w.ids.includes(tLead), 'off the list');
    th = await thread(tLead);
    ok(th.json.needsReply === false, 'the thread says needsReply false');
    const undo = await setNeeds(tLead, true);
    w = await waiting();
    ok(undo.status === 200 && undo.json.needsReply === true && w.ids.includes(tLead), `Undo puts it back (${undo.status})`);
    const again = await setNeeds(tLead, true);
    ok(again.status === 200 && again.json.needsReplyCount === w.count, 'setting the same value twice changes nothing');
    await setNeeds(tLead, false);

    console.log('\nA NEWER REPLY ASKS AGAIN');
    const r2 = mail(LEAD, 'Re: TejoTime for your salon', 'Also, can you call me tomorrow?', r1.id);
    const in2 = await processInbound(mb, r2.parsed);
    ok(in2.kind === 'lead_reply' && in2.threadId === tLead, `the second reply lands in the same thread (${in2.kind})`);
    w = await waiting();
    ok(w.ids.includes(tLead), 'and it is back on the "Needs reply" list after "No reply needed"');

    console.log('\nANSWERED FROM THE INBOX');
    const sentBefore = smtp.received.length;
    const send = await call('POST', '/admin/mailcrm/unibox/send', {
      token,
      body: { mailboxId: mb.id, toEmail: LEAD, subject: 'Re: TejoTime for your salon', body: 'Sure, I will call you at 11.', threadId: tLead },
    });
    ok(send.status === 200 && send.json.threadId === tLead, `POST /unibox/send in the thread → 200 (${send.status} ${send.json?.error?.message ?? ''})`);
    ok(smtp.received.length === sentBefore + 1, 'the SMTP stand-in received the answer');
    w = await waiting();
    ok(!w.ids.includes(tLead), 'answered: off the "Needs reply" list');
    th = await thread(tLead);
    ok(th.json.needsReply === false, 'the thread says needsReply false');
    ok(w.count === before.count, `the count is back where it started (${w.count})`);

    console.log('\nGUARDS');
    const anon = await call('GET', '/admin/mailcrm/unibox?needsReply=true');
    ok(anon.status === 401, `no token → 401 on the list (${anon.status})`);
    const anonSet = await call('POST', `/admin/mailcrm/unibox/threads/${tLead}/needs-reply`, { body: { needsReply: true } });
    ok(anonSet.status === 401, `no token → 401 on "No reply needed" (${anonSet.status})`);
    const strict = await call('POST', `/admin/mailcrm/unibox/threads/${tLead}/needs-reply`, { token, body: { needsReply: true, extra: 1 } });
    ok(strict.status === 400, `an unknown body field → 400 (${strict.status})`);
    const missing = await setNeeds('00000000-0000-4000-8000-000000000000', true);
    ok(missing.status === 404, `an unknown thread → 404 (${missing.status})`);
  } finally {
    const ids = [...threadIds];
    if (ids.length) {
      await q('delete from mailcrm_message where thread_id = any($1::uuid[])', [ids]);
      await q('delete from mailcrm_thread where id = any($1::uuid[])', [ids]);
    }
    if (leadId) await q('delete from mailcrm_lead where id = $1', [leadId]);
    smtp.close();
    await pool.end();
  }
}

main()
  .catch((e) => {
    fail++;
    console.error(e);
  })
  .finally(() => {
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
  });
