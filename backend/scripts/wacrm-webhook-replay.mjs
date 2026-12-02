// Dev tool: post signed sample WhatsApp webhook deliveries to a LOCAL API, to watch WACRM (and
// WhatsApp Messaging) react in the admin panel by hand. docs/wacrm.md "Trying it by hand".
//
//   node scripts/wacrm-webhook-replay.mjs <what> [options]
//
//   text      --from <store number>  [--text "Hello"] [--name "Profile name"]   an inbound message
//   reply     --from <number> --context <wamid> [--text "…"]                 a reply to a message we sent
//   image     --from <number> [--media <meta media id>]                       an inbound photo
//   reaction  --from <number> --context <wamid> [--emoji 👍]                   a reaction ('' removes it)
//   stop      --from <number>                                                  the Stop button (opts the store out)
//   status    --wamid <wamid> --status delivered|read|failed [--to <number>]   a status for a message we sent
//   template  --name <template> --status APPROVED|REJECTED|PAUSED [--reason …] a template review event
//
// Options: --sender <phone_number_id> (default: WHATSAPP_MARKETING_PHONE_NUMBER_ID, else
// WHATSAPP_PHONE_NUMBER_ID, from the environment or backend/.env) — a message to the customer
// sender is NOT filed in WACRM, which is worth seeing too.
//
// It signs with WHATSAPP_APP_SECRET exactly as Meta does. It refuses any API that is not on
// localhost unless --allow-remote is given: a signed delivery to a shared server writes real rows.
// SMOKE_BASE_URL (default http://localhost:8080/api/v1) picks the API.
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const what = args[0];
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : fallback;
};

/** process.env, else backend/.env (read, never written). */
function setting(key) {
  if (process.env[key] !== undefined) return process.env[key];
  try {
    const line = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', '.env'), 'utf8')
      .split(/\r?\n/)
      .find((l) => l.startsWith(`${key}=`));
    return line?.slice(key.length + 1).trim().replace(/^["']|["']$/g, '');
  } catch {
    return undefined;
  }
}

const BASE = process.env.SMOKE_BASE_URL ?? 'http://localhost:8080/api/v1';
if (!/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//.test(BASE) && !args.includes('--allow-remote')) {
  console.error(`Refusing ${BASE}: not a local API. Pass --allow-remote if you really mean it.`);
  process.exit(2);
}
const SECRET = setting('WHATSAPP_APP_SECRET');
if (!SECRET) {
  console.error('WHATSAPP_APP_SECRET is not set (environment or backend/.env): the API would refuse an unsigned delivery.');
  process.exit(2);
}
const SENDER = opt('sender', setting('WHATSAPP_MARKETING_PHONE_NUMBER_ID') || setting('WHATSAPP_PHONE_NUMBER_ID') || 'local');
const digits = (v) => String(v ?? '').replace(/\D/g, '');
const now = () => String(Math.floor(Date.now() / 1000));
const id = (p) => `wamid.replay-${p}-${Date.now()}`;
const metadata = { display_phone_number: '15550000000', phone_number_id: SENDER };

function need(name) {
  const v = opt(name);
  if (!v) {
    console.error(`--${name} is required for "${what}".`);
    process.exit(2);
  }
  return v;
}

function inbound(message) {
  const from = digits(need('from'));
  return {
    field: 'messages',
    value: {
      messaging_product: 'whatsapp',
      metadata,
      contacts: [{ profile: { name: opt('name', 'Replay') }, wa_id: from }],
      messages: [{ from, timestamp: now(), ...message }],
    },
  };
}

function build() {
  switch (what) {
    case 'text':
      return inbound({ id: id('text'), type: 'text', text: { body: opt('text', 'Hello from the replay tool') } });
    case 'reply':
      return inbound({ id: id('reply'), type: 'text', context: { id: need('context') }, text: { body: opt('text', 'Yes, interested') } });
    case 'image':
      return inbound({ id: id('image'), type: 'image', image: { id: opt('media', `replay-media-${Date.now()}`), mime_type: 'image/jpeg', caption: 'Replay photo' } });
    case 'reaction':
      return inbound({ id: id('reaction'), type: 'reaction', reaction: { message_id: need('context'), emoji: opt('emoji', '👍') } });
    case 'stop':
      return inbound({ id: id('stop'), type: 'button', button: { text: 'Stop', payload: 'Stop' } });
    case 'status': {
      const status = need('status');
      return {
        field: 'messages',
        value: {
          messaging_product: 'whatsapp',
          metadata,
          statuses: [
            {
              id: need('wamid'),
              status,
              timestamp: now(),
              recipient_id: digits(opt('to', '0')),
              ...(status === 'failed'
                ? { errors: [{ code: 131026, title: 'Message undeliverable', message: 'Message undeliverable', error_data: { details: 'Replay: not a WhatsApp user' } }] }
                : {}),
            },
          ],
        },
      };
    }
    case 'template':
      return {
        field: 'message_template_status_update',
        value: {
          event: need('status'),
          message_template_id: opt('meta-id', '0'),
          message_template_name: need('name'),
          message_template_language: opt('language', 'en'),
          reason: opt('reason', 'NONE'),
        },
      };
    default:
      console.error('What to replay: text | reply | image | reaction | stop | status | template (see the header of this file).');
      process.exit(2);
  }
}

const change = build();
const raw = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ id: 'WABA', changes: [change] }] });
const res = await fetch(`${BASE}/webhooks/whatsapp`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-hub-signature-256': `sha256=${createHmac('sha256', SECRET).update(raw).digest('hex')}` },
  body: raw,
});
const sentId = change.value.messages?.[0]?.id;
console.log(`${what}: ${res.status}${sentId ? ` (id ${sentId})` : ''}`);
process.exit(res.ok ? 0 : 1);
