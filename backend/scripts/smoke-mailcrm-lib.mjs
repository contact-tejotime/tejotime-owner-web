// Shared parts of the MailCRM smoke tests (smoke-mailcrm.mjs, smoke-mailcrm-send.mjs,
// smoke-mailcrm-ops.mjs, smoke-mailcrm-tracking.mjs): the guard that keeps them off the live
// database, the HTTP and SQL helpers, pass/fail counting, and the stand-ins on 127.0.0.1 so nothing
// leaves the machine: a plain SMTP server for Zoho, an S3 bucket for backup copies, a webhook
// receiver and a Beacon tracking relay.
import { createHmac } from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

export const BASE = process.env.SMOKE_BASE_URL ?? 'http://localhost:8080/api/v1';
export const SMTP_PORT = Number(process.env.SMOKE_SMTP_PORT ?? 2526);
export const ADMIN_MOBILE = process.env.SMOKE_ADMIN_MOBILE ?? '919399385943';
export const ADMIN_PASSWORD = process.env.SMOKE_ADMIN_PASSWORD ?? 'admin456';
/** The env mailbox the stand-in server accepts (password "secret"), and one whose password is wrong. */
export const MAILBOX = 'smoke@fake.test';
export const BAD_MAILBOX = 'wrongpw@fake.test';

/**
 * The throwaway database the API under test uses. Exits when SMOKE_DATABASE_URL is missing or is
 * the database backend/.env points at (the live preprod DB).
 */
export function openSmokeDb() {
  const dbUrl = process.env.SMOKE_DATABASE_URL;
  if (!dbUrl) {
    console.error('SMOKE_DATABASE_URL is required: the throwaway database the API under test is using.');
    process.exit(1);
  }
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const dotenvUrl = readFileSync(join(here, '..', '.env'), 'utf8')
      .split(/\r?\n/)
      .find((l) => l.startsWith('DATABASE_URL='))
      ?.slice('DATABASE_URL='.length)
      .trim()
      .replace(/^["']|["']$/g, '');
    if (dotenvUrl && dotenvUrl === dbUrl) {
      console.error('Refusing: SMOKE_DATABASE_URL is the database backend/.env points at. Use a throwaway one.');
      process.exit(1);
    }
  } catch {
    // No backend/.env: nothing to compare against.
  }
  const db = new pg.Pool({ connectionString: dbUrl, max: 2 });
  const q = async (sql, params) => (await db.query(sql, params)).rows;
  return { db, q };
}

export function checks() {
  const t = { pass: 0, fail: 0 };
  t.ok = (c, m) => {
    if (c) {
      t.pass++;
      console.log('  ✓', m);
    } else {
      t.fail++;
      console.log('  ✗ FAIL:', m);
    }
  };
  return t;
}

export async function call(method, path, { token, body, raw } = {}) {
  const res = await fetch(BASE + path, {
    method,
    redirect: 'manual',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (raw) return { status: res.status, text: await res.text(), headers: res.headers };
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}

export const mc = (method, path, opts) => call(method, `/admin/mailcrm${path}`, opts);

export async function ownerLogin() {
  const login = await call('POST', '/admin/auth/login', { body: { mobile: ADMIN_MOBILE, password: ADMIN_PASSWORD } });
  return { status: login.status, token: login.json.token };
}

/**
 * The stand-in for Zoho's SMTP: AUTH PLAIN as smoke@fake.test / secret, no TLS. `received` collects
 * { from, to: [], data } per accepted message. A recipient whose address starts with "bounce-" is
 * refused at RCPT TO with a 550, the way a real server refuses an address that does not exist.
 */
export function standInSmtp(port = SMTP_PORT) {
  const received = [];
  const server = net.createServer((sock) => {
    let buf = '';
    let inData = false;
    let msg = { from: '', to: [], data: '' };
    sock.write('220 fake.test ESMTP smoke\r\n');
    sock.on('data', (chunk) => {
      buf += chunk.toString();
      let i;
      while ((i = buf.indexOf('\r\n')) !== -1) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (inData) {
          if (line === '.') {
            inData = false;
            received.push(msg);
            msg = { from: '', to: [], data: '' };
            sock.write('250 2.0.0 queued as SMOKE1\r\n');
          } else msg.data += `${line.startsWith('..') ? line.slice(1) : line}\n`;
          continue;
        }
        const up = line.toUpperCase();
        if (up.startsWith('EHLO') || up.startsWith('HELO')) sock.write('250-fake.test\r\n250-AUTH PLAIN LOGIN\r\n250 SIZE 10000000\r\n');
        else if (up.startsWith('AUTH PLAIN')) {
          const decoded = Buffer.from(line.split(' ')[2] ?? '', 'base64').toString();
          sock.write(decoded === `\0${MAILBOX}\0secret` ? '235 2.7.0 ok\r\n' : '535 5.7.8 Authentication credentials invalid\r\n');
        } else if (up.startsWith('MAIL FROM')) {
          msg.from = line.slice(10).trim();
          sock.write('250 ok\r\n');
        } else if (up.startsWith('RCPT TO')) {
          const rcpt = line.slice(8).trim();
          if (/^<?bounce-/i.test(rcpt)) sock.write('550 5.1.1 <' + rcpt.replace(/[<>]/g, '') + '>: Recipient address rejected: User unknown\r\n');
          else {
            msg.to.push(rcpt);
            sock.write('250 ok\r\n');
          }
        } else if (up === 'DATA') {
          inData = true;
          sock.write('354 go ahead\r\n');
        } else if (up === 'RSET' || up === 'NOOP') {
          msg = { from: '', to: [], data: '' };
          sock.write('250 ok\r\n');
        } else if (up === 'QUIT') {
          sock.write('221 bye\r\n');
          sock.end();
        } else sock.write('502 unknown\r\n');
      }
    });
    sock.on('error', () => undefined);
  });
  return {
    received,
    listen: () => new Promise((r) => server.listen(port, '127.0.0.1', r)),
    close: () => server.close(),
  };
}

/**
 * A received message as headers (lower-cased names, folded lines joined) and a body with
 * quoted-printable undone, good enough to find links, subjects and quoted text in.
 */
export function parseMail(data) {
  const split = data.indexOf('\n\n');
  const head = (split === -1 ? data : data.slice(0, split)).replace(/\n[ \t]+/g, ' ');
  const headers = {};
  for (const line of head.split('\n')) {
    const c = line.indexOf(':');
    if (c > 0) {
      const k = line.slice(0, c).trim().toLowerCase();
      if (!(k in headers)) headers[k] = line.slice(c + 1).trim();
    }
  }
  const rawBody = split === -1 ? '' : data.slice(split + 2);
  const body = rawBody.replace(/=\n/g, '').replace(/=([0-9A-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
  return { headers, body };
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Polls `fn` every `everyMs` until it returns something truthy or `timeoutMs` passes (then null). */
export async function waitFor(fn, timeoutMs, everyMs = 2000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) return null;
    await sleep(everyMs);
  }
}

/**
 * A stand-in for the S3 bucket (path-style: /<bucket>/<key>), so a backup copy never leaves the
 * machine: PUT, GET, DELETE and ListObjectsV2, objects kept in memory. Signatures are not checked.
 * A streamed upload in aws-chunked encoding is decoded.
 */
export function standInS3(port = Number(process.env.SMOKE_S3_PORT ?? 9199)) {
  const objects = new Map(); // "bucket/key" → { body, type, at }
  const xml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const unchunk = (buf) => {
    const parts = [];
    let i = 0;
    while (i < buf.length) {
      const eol = buf.indexOf('\r\n', i);
      if (eol < 0) break;
      const size = parseInt(buf.subarray(i, eol).toString().split(';')[0], 16);
      if (!size) break;
      parts.push(buf.subarray(eol + 2, eol + 2 + size));
      i = eol + 2 + size + 2;
    }
    return Buffer.concat(parts);
  };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://s3.local');
    const [, bucket, ...rest] = url.pathname.split('/');
    const key = decodeURIComponent(rest.join('/'));
    const id = `${bucket}/${key}`;
    const chunks = [];
    for await (const c of req) chunks.push(c);
    let body = Buffer.concat(chunks);
    const notFound = () => {
      res.writeHead(404, { 'content-type': 'application/xml' });
      res.end(`<?xml version="1.0" encoding="UTF-8"?><Error><Code>NoSuchKey</Code><Message>The specified key does not exist.</Message><Key>${xml(key)}</Key></Error>`);
    };
    if (req.method === 'PUT' && key) {
      const sha = String(req.headers['x-amz-content-sha256'] ?? '');
      if (sha.startsWith('STREAMING-') || String(req.headers['content-encoding'] ?? '').includes('aws-chunked')) body = unchunk(body);
      objects.set(id, { body, type: req.headers['content-type'] ?? 'application/octet-stream', at: new Date() });
      res.writeHead(200, { etag: `"${body.length}"` });
      return res.end();
    }
    if (req.method === 'GET' && !key && url.searchParams.get('list-type') === '2') {
      const prefix = url.searchParams.get('prefix') ?? '';
      const items = [...objects.entries()].filter(([k]) => k.startsWith(`${bucket}/${prefix}`)).sort(([a], [b]) => a.localeCompare(b));
      const contents = items
        .map(([k, o]) => `<Contents><Key>${xml(k.slice(bucket.length + 1))}</Key><LastModified>${o.at.toISOString()}</LastModified><ETag>"${o.body.length}"</ETag><Size>${o.body.length}</Size><StorageClass>STANDARD</StorageClass></Contents>`)
        .join('');
      res.writeHead(200, { 'content-type': 'application/xml' });
      return res.end(
        `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>${xml(bucket)}</Name><Prefix>${xml(prefix)}</Prefix><KeyCount>${items.length}</KeyCount><MaxKeys>1000</MaxKeys><IsTruncated>false</IsTruncated>${contents}</ListBucketResult>`,
      );
    }
    if (req.method === 'GET' && key) {
      const o = objects.get(id);
      if (!o) return notFound();
      res.writeHead(200, { 'content-type': o.type, 'content-length': o.body.length, etag: `"${o.body.length}"`, 'last-modified': o.at.toUTCString() });
      return res.end(o.body);
    }
    if (req.method === 'DELETE' && key) {
      objects.delete(id);
      res.writeHead(204);
      return res.end();
    }
    res.writeHead(400, { 'content-type': 'application/xml' });
    res.end('<?xml version="1.0" encoding="UTF-8"?><Error><Code>InvalidRequest</Code><Message>Not supported by the stand-in</Message></Error>');
  });
  return {
    objects,
    listen: () => new Promise((r) => server.listen(port, '127.0.0.1', r)),
    close: () => new Promise((r) => server.close(r)),
  };
}

/** A stand-in webhook receiver: records { method, path, headers, body } and answers `status` (200). */
export function standInWebhook(port = Number(process.env.SMOKE_HOOK_PORT ?? 9198)) {
  const received = [];
  const state = { status: 200 };
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    received.push({ method: req.method, path: req.url, headers: req.headers, body: Buffer.concat(chunks) });
    res.writeHead(state.status, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: state.status < 300 }));
  });
  return {
    received,
    state,
    url: (path = '/backup') => `http://localhost:${port}${path}`,
    listen: () => new Promise((r) => server.listen(port, '127.0.0.1', r)),
    close: () => new Promise((r) => server.close(r)),
  };
}

/** The parts of a multipart/form-data body: [{ name, filename, type, data }]. */
export function parseMultipart(body, contentType) {
  const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType ?? '');
  if (!m) return [];
  const boundary = Buffer.from(`--${m[1] ?? m[2]}`);
  const parts = [];
  let i = body.indexOf(boundary);
  while (i >= 0) {
    const start = i + boundary.length;
    if (body.subarray(start, start + 2).toString() === '--') break;
    const headEnd = body.indexOf('\r\n\r\n', start);
    const next = body.indexOf(boundary, headEnd);
    if (headEnd < 0 || next < 0) break;
    const head = body.subarray(start + 2, headEnd).toString();
    parts.push({
      name: /name="([^"]*)"/.exec(head)?.[1] ?? null,
      filename: /filename="([^"]*)"/.exec(head)?.[1] ?? null,
      type: /content-type:\s*([^\r\n]+)/i.exec(head)?.[1] ?? null,
      data: body.subarray(headEnd + 4, next - 2),
    });
    i = next;
  }
  return parts;
}

/**
 * A stand-in Beacon tracking relay (the protocol in src/modules/mailcrm/beacon.ts): connect with the
 * setup token, register links, disconnect, health with registration counts, the tracking probe, and
 * `fire()` to post a signed event back to MailCRM as the relay would. `state` switches failures on.
 */
export function standInBeacon(port = Number(process.env.SMOKE_BEACON_PORT ?? 9197), setupToken = 'setup-token') {
  const state = { probeOk: true, failRegister: false, failDisconnect: false, healthOk: true, hideInbox: null };
  const calls = [];
  /** inbox_id → { quickly_base_url, webhook_secret } */
  const inboxes = new Map();
  /** inbox_id → Map(`${kind}:${token}` → item) */
  const items = new Map();
  const json = (res, status, body) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString('utf8');
    let body = null;
    try {
      body = raw ? JSON.parse(raw) : null;
    } catch {
      body = null;
    }
    const path = (req.url ?? '').split('?')[0];
    calls.push({ method: req.method, path, headers: req.headers, body });
    const authed = req.headers.authorization === `Bearer ${setupToken}`;
    if (req.method === 'GET' && path === '/api/tracking-probe') return json(res, state.probeOk ? 200 : 503, { ok: state.probeOk });
    if (path.startsWith('/api/v1/') && !authed) return json(res, 401, { detail: 'bad token' });
    if (req.method === 'POST' && path === '/api/v1/connect') {
      inboxes.set(body.inbox_id, { quickly_base_url: body.quickly_base_url, webhook_secret: body.webhook_secret });
      if (!items.has(body.inbox_id)) items.set(body.inbox_id, new Map());
      return json(res, 200, { ok: true });
    }
    if (req.method === 'POST' && path === '/api/v1/register') {
      if (state.failRegister) return json(res, 503, { detail: 'relay database is down' });
      for (const it of body.items ?? []) {
        if (!items.has(it.inbox_id)) items.set(it.inbox_id, new Map());
        items.get(it.inbox_id).set(`${it.kind}:${it.token}`, it);
      }
      return json(res, 200, { ok: true, registered: (body.items ?? []).length });
    }
    if (req.method === 'POST' && path === '/api/v1/disconnect') {
      if (state.failDisconnect) return json(res, 500, { detail: 'nope' });
      inboxes.delete(body.inbox_id);
      items.delete(body.inbox_id);
      return json(res, 200, { ok: true });
    }
    if (req.method === 'GET' && path === '/api/v1/health') {
      const ids = [...inboxes.keys()].filter((id) => id !== state.hideInbox);
      return json(res, 200, {
        ok: state.healthOk,
        connected: ids.length > 0,
        inbox_ids: ids,
        registration_counts: Object.fromEntries([...items].map(([id, m]) => [String(id), m.size])),
      });
    }
    return json(res, 404, { detail: 'not found' });
  });
  /** Post an event as the relay would: signed with the inbox's secret unless `secret` overrides it. */
  async function fire(inboxId, payload, { secret, signature, rawBody } = {}) {
    const conn = inboxes.get(inboxId);
    const base = conn?.quickly_base_url ?? `${BASE}/public/mailcrm`;
    const text = rawBody ?? JSON.stringify({ inbox_id: inboxId, ...payload });
    const key = secret ?? conn?.webhook_secret ?? 'no-secret';
    const sig = signature ?? `sha256=${createHmac('sha256', key).update(text).digest('hex')}`;
    const r = await fetch(`${base}/api/beacon/ingest`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-beacon-signature': sig },
      body: text,
    });
    let j = null;
    try {
      j = await r.json();
    } catch {
      j = null;
    }
    return { status: r.status, json: j };
  }
  return {
    state,
    calls,
    inboxes,
    items,
    fire,
    setupUrl: (token = setupToken) => `http://127.0.0.1:${port}/?token=${encodeURIComponent(token)}`,
    base: `http://127.0.0.1:${port}`,
    listen: () => new Promise((r) => server.listen(port, '127.0.0.1', r)),
    close: () => new Promise((r) => server.close(r)),
  };
}
