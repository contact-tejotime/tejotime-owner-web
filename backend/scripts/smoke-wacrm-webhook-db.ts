// WACRM's half of the WhatsApp webhook against a REAL migrated Postgres. See docs/wacrm.md.
//
// WHY THIS IS NOT AN HTTP SMOKE
//   It calls the real combined handler (handleWhatsAppWebhook, the code behind the signed POST) with
//   payloads shaped like Meta's, so it proves the real SQL of all three consumers together: which
//   store a message is filed under (a reply's context, test mode, the store's number), that nothing
//   is created for anyone else, that a replay changes nothing, reactions, forward-only statuses with
//   their failure details, the early-status buffer, a closed conversation reopening, template review
//   events, and that WhatsApp Messaging still records the same reply. smoke-wacrm.mjs then drives the
//   same through the signed HTTP endpoint.
//
// RUNNING IT
//   cd backend && DATABASE_URL=<throwaway> npm run migrate
//   DATABASE_URL=<throwaway> npx tsx scripts/smoke-wacrm-webhook-db.ts
//
//   It needs a MIGRATED database (not seeded). It creates its own stores, batch and templates with
//   run-unique numbers and names, and deletes them at the end, so runs are independent. DATABASE_URL
//   must be exported explicitly, and it refuses the database backend/.env points at (the live
//   preprod database). Nothing is sent: the access token is blank.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const url = process.env.DATABASE_URL;
if (!url) {
  console.error('DATABASE_URL is required (export a throwaway database; backend/.env is not used for this).');
  process.exit(2);
}
try {
  const dotenvUrl = readFileSync(join(__dirname, '..', '.env'), 'utf8')
    .split(/\r?\n/)
    .find((l) => l.startsWith('DATABASE_URL='))
    ?.slice('DATABASE_URL='.length)
    .replace(/^["']|["']$/g, '');
  if (dotenvUrl && dotenvUrl === url) {
    console.error('Refusing: DATABASE_URL is the database backend/.env points at. Use a throwaway one.');
    process.exit(2);
  }
} catch {
  // No backend/.env — nothing to compare against.
}

const rand = () => String(Math.floor(100_000_000 + Math.random() * 899_999_999));
const TEST_TO = `917${rand()}`;

// Set before the app's env module loads (dotenv never overrides a variable that is already set).
Object.assign(process.env, {
  SMS_ENABLED: 'false',
  WHATSAPP_ENABLED: 'false',
  WHATSAPP_ACCESS_TOKEN: '',
  WHATSAPP_PHONE_NUMBER_ID: 'smoke-customer-sender',
  WHATSAPP_MARKETING_PHONE_NUMBER_ID: 'smoke-marketing-sender',
  WHATSAPP_TEST_TO: TEST_TO,
  WHATSAPP_COUNTRY_CODES: '91',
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

async function main() {
  const { pool } = await import('../src/db/pool');
  const { handleWhatsAppWebhook } = await import('../src/modules/webhooks/whatsapp.service');
  const { applyPendingStatuses } = await import('../src/modules/wacrm/wacrm-webhook');
  const q = async <T = any>(sql: string, params: unknown[] = []) => (await pool.query(sql, params)).rows as T[];

  const run = Date.now();
  const MKT = 'smoke-marketing-sender';
  const CUST = 'smoke-customer-sender';
  let seq = 0;
  const wamid = (tag: string) => `wamid.smoke.${run}.${tag}.${++seq}`;
  const ts = () => String(Math.floor(Date.now() / 1000));

  /** One webhook delivery with a single change. */
  const deliver = (value: Record<string, unknown>, phoneNumberId = MKT, field = 'messages') =>
    handleWhatsAppWebhook({
      object: 'whatsapp_business_account',
      entry: [{ id: 'WABA', changes: [{ field, value: { messaging_product: 'whatsapp', metadata: { phone_number_id: phoneNumberId }, ...value } }] }],
    });
  const text = (from: string, body: string, extra: Record<string, unknown> = {}, id = wamid('in')) => ({
    contacts: [{ wa_id: from, profile: { name: `WA ${from.slice(-4)}` } }],
    messages: [{ id, from, timestamp: ts(), type: 'text', text: { body }, ...extra }],
  });

  // ---- fixtures: run-unique numbers -------------------------------------------------------------
  const created: string[] = [];
  const store = async (name: string, digits: string, slug = `smoke-wacrm-${run}-${created.length}`, createdAt = 'now()') => {
    const [{ id }] = await q<{ id: string }>(
      `insert into business (slug, name, category, country_code, phone_number, created_at)
       values ($1, $2, 'Salon & Barber', '91', $3, ${createdAt}) returning id`,
      [slug, name, digits.slice(2)],
    );
    created.push(id);
    return id;
  };
  const pa = `91${rand().slice(0, 1)}${rand()}`.slice(0, 12);
  const pb = `918${rand()}`;
  const pc = `916${rand()}`;
  const pd = `915${rand()}`;
  const A = await store('Smoke A', pa);
  // B and B2 share the owner's number (two stores, one phone); B is the older.
  const B = await store('Smoke B', pb, undefined, `now() - interval '2 days'`);
  const B2 = await store('Smoke B2', `919${rand()}`);
  await q(`update business set whatsapp_phone = $2 where id = $1`, [B2, pb]);
  const C = await store('Smoke C', pc);
  const existingDemo = (await q<{ id: string }>(`select id from business where slug = 'demo-store'`))[0];
  const D = existingDemo ? null : await store('Smoke Demo', pd, 'demo-store');
  const demoPhone = existingDemo
    ? (await q<{ p: string }>(`select coalesce(nullif(whatsapp_phone, ''), phone_full) as p from business where slug = 'demo-store'`))[0].p
    : pd;

  const conv = async (biz: string) => (await q(`select * from wacrm_conversation where business_id = $1`, [biz]))[0];
  const msgs = async (biz: string) =>
    q(`select m.* from wacrm_message m join wacrm_conversation c on c.id = m.conversation_id where c.business_id = $1 order by m.created_at, m.id`, [biz]);

  try {
    console.log('Inbound text from a store');
    const first = wamid('a1');
    await deliver(text(pa, 'Hello from A', {}, first));
    let cA = await conv(A);
    ok(cA, 'a conversation was opened for the store');
    ok(cA?.unread_count === 1 && cA.last_message_text === 'Hello from A', 'unread 1 and the preview set');
    ok(cA?.wa_profile_name === `WA ${pa.slice(-4)}`, "the sender's WhatsApp profile name is kept");
    ok(cA?.first_inbound_at && cA?.last_inbound_at, 'first/last inbound stamped');
    const [m1] = await msgs(A);
    ok(m1?.sender_type === 'customer' && m1.status === 'delivered' && m1.wamid === first, 'stored as a delivered customer message');

    console.log('A replayed delivery changes nothing');
    await deliver(text(pa, 'Hello from A', {}, first));
    cA = await conv(A);
    ok((await msgs(A)).length === 1 && cA.unread_count === 1, 'still one message, unread still 1');

    console.log('Nothing is created for anyone else');
    await deliver(text(pa, 'To the customer number', {}, wamid('cust')), CUST);
    ok((await msgs(A)).length === 1, 'a message to the CUSTOMER sender is not filed in WACRM');
    const stranger = `914${rand()}`;
    await deliver(text(stranger, 'Who is this?'));
    ok((await q(`select 1 from wacrm_message where content_text = 'Who is this?'`)).length === 0, 'a number that is no store: nothing stored');
    await deliver(text(demoPhone, 'Demo says hi'));
    ok((await q(`select 1 from wacrm_message where content_text = 'Demo says hi'`)).length === 0, 'a demo store is never a contact');

    console.log('Two stores on one number');
    await deliver(text(pb, 'Owner of B and B2'));
    ok((await msgs(B)).length === 1 && !(await conv(B2)), 'with no conversation yet, the OLDEST store gets it');

    console.log("A reply's context wins over the number");
    await q(`insert into wacrm_conversation (business_id, last_message_at) values ($1, now() - interval '3 days')`, [B2]);
    const cB2 = await conv(B2);
    const outB2 = wamid('out');
    await q(
      `insert into wacrm_message (conversation_id, sender_type, content_type, content_text, wamid, status)
       values ($1, 'agent', 'text', 'Hi B2', $2, 'sending')`,
      [cB2.id, outB2],
    );
    await deliver(text(pb, 'Replying to the B2 message', { context: { from: '15550000000', id: outB2 } }));
    const b2msgs = await msgs(B2);
    const reply = b2msgs.find((m: any) => m.content_text === 'Replying to the B2 message');
    ok(reply, 'filed under B2, the store the quoted message went to');
    ok(reply?.reply_to_message_id === b2msgs.find((m: any) => m.wamid === outB2)?.id, 'linked to the quoted message');
    await deliver(text(pb, 'No context now'));
    ok((await msgs(B2)).some((m: any) => m.content_text === 'No context now'), 'without context: the store talked to most recently (B2 now, after that reply)');

    console.log('A reply to a WhatsApp Messaging template names its store');
    const [{ id: batchId }] = await q<{ id: string }>(
      `insert into whatsapp_batch (template_name, total, status) values ('smoke_intro', 1, 'completed') returning id`,
    );
    const tpl = wamid('tpl');
    await q(
      `insert into whatsapp_message (batch_id, business_id, phone, template_name, language, wamid, status, sent_at)
       values ($1, $2, $3, 'smoke_intro', 'en', $4, 'delivered', now())`,
      [batchId, C, pc, tpl],
    );
    const otherPhone = `913${rand()}`;
    await deliver(text(otherPhone, 'Interested', { context: { id: tpl } }));
    ok((await msgs(C)).some((m: any) => m.content_text === 'Interested'), "filed under C even from another phone (the template's context)");
    const wm = (await q(`select status, reply_text from whatsapp_message where wamid = $1`, [tpl]))[0];
    ok(wm?.status === 'replied' && wm.reply_text === 'Interested', 'WhatsApp Messaging still recorded the same reply');

    console.log('Test mode: a message from WHATSAPP_TEST_TO answers the last store messaged');
    await deliver(text(TEST_TO, 'From the test phone'));
    ok((await msgs(B2)).some((m: any) => m.content_text === 'From the test phone'), "filed under B2 (the last agent message, today)");

    console.log('Reactions are state on a message, not messages');
    const beforeUnread = (await conv(B2)).unread_count;
    await deliver({ messages: [{ id: wamid('react'), from: pb, timestamp: ts(), type: 'reaction', reaction: { message_id: outB2, emoji: '👍' } }] });
    let react = (await q(`select r.* from wacrm_reaction r join wacrm_message m on m.id = r.message_id where m.wamid = $1`, [outB2]))[0];
    ok(react?.emoji === '👍' && react.actor_type === 'customer' && !react.deleted_at, 'a reaction is stored');
    await deliver({ messages: [{ id: wamid('react'), from: pb, timestamp: ts(), type: 'reaction', reaction: { message_id: outB2, emoji: '' } }] });
    react = (await q(`select r.* from wacrm_reaction r join wacrm_message m on m.id = r.message_id where m.wamid = $1`, [outB2]))[0];
    ok(react?.deleted_at, 'an empty emoji removes it (kept, stamped, so the poll sees the removal)');
    ok((await conv(B2)).unread_count === beforeUnread, 'reactions do not count as unread');

    console.log('Statuses move forward only');
    const statusOf = async (w: string) => (await q(`select status, error_code, error_title, error_details from wacrm_message where wamid = $1`, [w]))[0];
    await deliver({ statuses: [{ id: outB2, status: 'delivered', timestamp: ts() }] });
    ok((await statusOf(outB2)).status === 'delivered', 'sending → delivered');
    await deliver({ statuses: [{ id: outB2, status: 'sent', timestamp: ts() }] });
    ok((await statusOf(outB2)).status === 'delivered', 'a late "sent" does not move it back');
    await deliver({ statuses: [{ id: outB2, status: 'read', timestamp: ts() }] });
    await deliver({ statuses: [{ id: outB2, status: 'failed', timestamp: ts(), errors: [{ code: 131026 }] }] });
    ok((await statusOf(outB2)).status === 'read', 'read; a failure after delivery is ignored');
    const outF = wamid('outf');
    await q(`insert into wacrm_message (conversation_id, sender_type, content_type, content_text, wamid, status) values ($1, 'agent', 'text', 'x', $2, 'sent')`, [
      cB2.id,
      outF,
    ]);
    await deliver({
      statuses: [
        {
          id: outF,
          status: 'failed',
          timestamp: ts(),
          errors: [{ code: 131047, title: 'Re-engagement message', error_data: { details: 'More than 24 hours have passed' } }],
        },
      ],
    });
    const f = await statusOf(outF);
    ok(f.status === 'failed' && f.error_code === 131047 && f.error_title === 'Re-engagement message' && f.error_details === 'More than 24 hours have passed', "a failure keeps Meta's code, title and details");

    console.log('A status that beats our insert is buffered, then applied');
    const early = wamid('early');
    await deliver({ statuses: [{ id: early, status: 'delivered', timestamp: ts() }] });
    ok((await q(`select 1 from wacrm_pending_status where wamid = $1`, [early])).length === 1, 'buffered (marketing sender, matches nothing yet)');
    const earlyCust = wamid('earlyc');
    await deliver({ statuses: [{ id: earlyCust, status: 'delivered', timestamp: ts() }] }, CUST);
    ok((await q(`select 1 from wacrm_pending_status where wamid = $1`, [earlyCust])).length === 0, 'not for the customer sender');
    await q(`insert into wacrm_message (conversation_id, sender_type, content_type, content_text, wamid, status) values ($1, 'agent', 'text', 'y', $2, 'sending')`, [
      cB2.id,
      early,
    ]);
    await applyPendingStatuses(early);
    ok((await statusOf(early)).status === 'delivered', 'applied once the row exists');
    ok((await q(`select 1 from wacrm_pending_status where wamid = $1`, [early])).length === 0, 'and removed from the buffer');

    console.log('A closed conversation the store writes to opens again');
    await q(`update wacrm_conversation set status = 'closed', closed_at = now(), unread_count = 0 where business_id = $1`, [A]);
    await deliver(text(pa, 'Back again'));
    cA = await conv(A);
    ok(cA.status === 'open' && cA.closed_at === null && cA.unread_count === 1, 'reopened, unread 1');

    console.log('Media, stickers, buttons and the unsupported');
    await deliver({
      messages: [
        { id: wamid('img'), from: pa, timestamp: ts(), type: 'image', image: { id: 'MEDIA-IMG-1', mime_type: 'image/jpeg', caption: 'Our menu' } },
        { id: wamid('doc'), from: pa, timestamp: ts(), type: 'document', document: { id: 'MEDIA-DOC-1', mime_type: 'application/pdf', filename: 'rates.pdf' } },
        { id: wamid('stk'), from: pa, timestamp: ts(), type: 'sticker', sticker: { id: 'MEDIA-STK-1', mime_type: 'image/webp' } },
        { id: wamid('btn'), from: pa, timestamp: ts(), type: 'button', button: { text: 'Stop', payload: 'WA_STOP' } },
        { id: wamid('uns'), from: pa, timestamp: ts(), type: 'unsupported', errors: [{ code: 131051, title: 'Message type unknown' }] },
      ],
    });
    const all = await msgs(A);
    const img = all.find((m: any) => m.media_id === 'MEDIA-IMG-1');
    ok(img?.content_type === 'image' && img.content_text === 'Our menu' && img.media_type === 'image/jpeg' && img.media_key === null, "an image: Meta's id noted, no S3 copy yet");
    ok(all.find((m: any) => m.media_id === 'MEDIA-DOC-1')?.media_filename === 'rates.pdf', "a document keeps its filename");
    ok(all.find((m: any) => m.media_id === 'MEDIA-STK-1')?.content_type === 'image', 'a sticker shows as an image');
    const btn = all.find((m: any) => m.interactive_reply_id === 'WA_STOP');
    ok(btn?.content_type === 'interactive' && btn.content_text === 'Stop', 'a template button tap is an interactive reply');
    ok(all.find((m: any) => m.error_code === 131051)?.content_text?.startsWith('[Unsupported message type: unsupported'), "an unsupported message keeps Meta's reason");
    const optedOut = (await q(`select whatsapp_opted_out from business where id = $1`, [A]))[0];
    ok(optedOut.whatsapp_opted_out === true, 'the Stop tap still opted the store out of marketing (WhatsApp Messaging)');

    console.log('Template review events');
    const tname = `smoke_tpl_${run}`;
    await q(`insert into wacrm_template (name, language, body_text, status, meta_template_id) values ($1, 'en', 'Hi', 'PENDING', $2)`, [tname, `T${run}`]);
    const tplRow = async (n = tname) => (await q(`select * from wacrm_template where name = $1`, [n]))[0];
    const tEvent = (field: string, value: Record<string, unknown>) =>
      handleWhatsAppWebhook({ object: 'whatsapp_business_account', entry: [{ id: 'WABA', changes: [{ field, value }] }] });
    await tEvent('message_template_status_update', { event: 'REJECTED', message_template_id: `T${run}`, message_template_name: tname, message_template_language: 'en', reason: 'INVALID_FORMAT' });
    ok((await tplRow()).status === 'REJECTED' && (await tplRow()).rejection_reason === 'INVALID_FORMAT', 'rejected, with the reason');
    await tEvent('message_template_status_update', { event: 'APPROVED', message_template_id: `T${run}`, message_template_name: tname, message_template_language: 'en' });
    ok((await tplRow()).status === 'APPROVED' && (await tplRow()).rejection_reason === null, 'approved clears the reason');
    await tEvent('message_template_quality_update', { message_template_id: `T${run}`, new_quality_score: 'RED' });
    ok((await tplRow()).quality_score === 'RED', 'quality score');
    const stub = `smoke_manager_${run}`;
    await tEvent('message_template_status_update', { event: 'APPROVED', message_template_id: `S${run}`, message_template_name: stub, message_template_language: 'en_US' });
    ok((await tplRow(stub))?.meta_template_id === `S${run}`, "a template made in WhatsApp Manager gets a row, filled by the next sync");
    await q(`delete from wacrm_template where name = any($1)`, [[tname, stub]]);
    await q(`delete from whatsapp_batch where id = $1`, [batchId]);
  } finally {
    await q(`delete from business where id = any($1)`, [created]);
    await q(`delete from wacrm_pending_status where wamid like $1`, [`wamid.smoke.${run}.%`]);
    // The media copy runs after commit and fails (no token); let it settle before closing the pool.
    await new Promise((r) => setTimeout(r, 300));
    await pool.end();
  }
  void D;
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
