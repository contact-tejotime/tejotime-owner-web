import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { exec, many, one } from '../../db/pool';
import { AppError, Errors } from '../../domain/errors';
import { seal, unseal } from '../../domain/customer-data';
import { env } from '../../config/env';
import { logger } from '../../config/logger';
import { isSafeFetchError, safeGet, safePost, type SafePostResult } from '../../lib/safe-fetch';
import { publicBaseUrl, PUBLIC_PREFIX } from './config';
import { emitMailcrmEvent } from './events';
import { checkTargetAtSave, normalizeIp } from './outbound';
import { recordClick, recordOpen, unsubscribe } from './tracking-events';

/**
 * Beacon (docs/mailcrm.md §Tracking domains and Beacon): a small tracking relay the owner runs on
 * the hostname they want in tracking links (track.yourbrand.com), so that name never has to point
 * at this API. It serves the pixel, the link redirects and the unsubscribe page itself, and posts
 * each open, click and unsubscribe back here, signed. One relay can serve every mailbox.
 *
 * The protocol is the one the open-source Quickly Beacon speaks, so that relay works unchanged:
 *   POST {beacon}/api/v1/connect      Bearer <setup token>  {quickly_base_url, webhook_secret, inbox_id}
 *   GET  {beacon}/api/tracking-probe  {"ok": true}
 *   POST {beacon}/api/v1/register     Bearer  {items: [{kind, token, original_url?, inbox_id}]}, 250 a request
 *   POST {beacon}/api/v1/disconnect   Bearer  {inbox_id}
 *   GET  {beacon}/api/v1/health       Bearer  {ok, connected, inbox_ids, registration_counts}
 *   and the relay posts every event to {quickly_base_url}/api/beacon/ingest with
 *   `X-Beacon-Signature: sha256=<HMAC-SHA256 of the body, keyed with webhook_secret>`.
 * `inbox_id` is the mailbox's `beacon_inbox_id` (the relay numbers its mailboxes; ours are uuids).
 *
 * The setup token and the webhook secret are sealed in the database (Quickly kept both in plain
 * text), every call goes through the address-checked request (no redirects, private addresses
 * refused; loopback only in development mode, for a relay on this machine), and an event is
 * recorded only for a link that belongs to the mailbox the relay signed for (Quickly accepted any
 * token from any connected relay).
 */

export const BEACON_REGISTER_BATCH = 250;
const CONNECT_TIMEOUT_MS = 30_000;
const REGISTER_TIMEOUT_MS = 45_000;
const DISCONNECT_TIMEOUT_MS = 15_000;
const HEALTH_TIMEOUT_MS = 15_000;
/** Pages of the send history read at a time when every link is sent to the relay again. */
const SYNC_PAGE = 1000;
/** A relay that keeps refusing sends says so at most this often per mailbox (feature.error). */
const ALERT_EVERY_MS = 60 * 60_000;

const devMode = () => env.MAILCRM_MODE === 'development';

export type BeaconItemKind = 'open' | 'click' | 'unsubscribe';

export interface BeaconItem {
  kind: BeaconItemKind;
  token: string;
  original_url?: string;
  inbox_id: number;
}

/** What a request to the relay needs: where it is, how to authenticate, and which mailbox. */
export interface BeaconCreds {
  base: string;
  token: string;
  inboxId: number;
}

/** The mailbox columns Beacon reads; `select *` on mailcrm_mailbox has them all. */
export interface BeaconColumns {
  id: string;
  beacon_inbox_id: string | number;
  beacon_connected: boolean;
  beacon_base_url: string | null;
  beacon_setup_token_sealed: string | null;
  beacon_webhook_secret_sealed?: string | null;
}

const trimBase = (s: string | null | undefined) => (s ?? '').trim().replace(/\/+$/, '');

function opened(v: string | null | undefined): string {
  if (!v) return '';
  try {
    return unseal(v) ?? '';
  } catch {
    logger.warn('A MailCRM Beacon secret could not be unsealed (ENCRYPTION_DATA_KEY changed?); connect the Beacon again');
    return '';
  }
}

/** The relay's address and token, or null when either is missing (or no longer readable). */
export function beaconCredsOf(m: BeaconColumns): BeaconCreds | null {
  const base = trimBase(m.beacon_base_url);
  const token = opened(m.beacon_setup_token_sealed).trim();
  if (!base || !token) return null;
  return { base, token, inboxId: Number(m.beacon_inbox_id) };
}

/** Where the relay posts its events: `{this}/api/beacon/ingest` is the public ingest route. */
export function ingestBase(): string {
  return `${publicBaseUrl()}${PUBLIC_PREFIX}`;
}

/**
 * The link a relay shows on its front page until a mailbox connects: its origin (scheme, host and
 * port; any path is dropped, as in Quickly) and the `?token=` it carries.
 */
export function parseSetupUrl(raw: string): { base: string; token: string } {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    throw Errors.validation('That is not a valid setup URL');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw Errors.validation('The setup URL must start with http:// or https://');
  if (!u.host) throw Errors.validation('That is not a valid setup URL');
  const token = (u.searchParams.get('token') ?? '').trim();
  if (!token) throw Errors.validation('The setup URL has no token: copy the whole link, including ?token=…');
  return { base: `${u.protocol}//${u.host}`, token };
}

// ---- Requests to the relay ----

function call(method: 'GET' | 'POST', url: string, token: string | null, body: unknown, timeoutMs: number): Promise<SafePostResult> {
  const headers: Record<string, string> = { accept: 'application/json', 'user-agent': 'TejoTime-MailCRM-Beacon/1' };
  if (token) headers.authorization = `Bearer ${token}`;
  const opts = { headers, timeoutMs, allowLoopback: devMode(), maxBytes: 1_000_000 };
  if (method === 'GET') return safeGet(url, opts);
  headers['content-type'] = 'application/json';
  return safePost(url, JSON.stringify(body ?? {}), opts);
}

function jsonOf(res: SafePostResult): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(res.body.toString('utf8'));
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const snippet = (res: SafePostResult) => res.body.toString('utf8').replace(/\s+/g, ' ').trim().slice(0, 200);

/** Why a request to an address the owner typed failed, in words they can act on. */
export function describeNetworkError(err: unknown): string {
  if (isSafeFetchError(err)) {
    if (err.code === 'TIMEOUT') return 'it did not answer in time';
    if (err.code === 'BLOCKED') return 'that address is private or not allowed';
    if (err.code === 'BAD_URL') return err.message;
    const r = err.reason ?? '';
    if (r === 'ENOTFOUND' || r === 'EAI_AGAIN') return 'the name does not resolve (check its DNS record)';
    if (r === 'ECONNREFUSED') return 'the connection was refused';
    if (r === 'ECONNRESET' || r === 'EPIPE') return 'the connection was dropped';
    if (r === 'ETIMEDOUT') return 'it did not answer in time';
    if (/CERT|SELF_SIGNED|ALTNAME|UNABLE_TO_VERIFY|ERR_TLS|SSL/i.test(r)) return 'its HTTPS certificate is not valid (yet)';
    return err.message;
  }
  return (err as Error)?.message || 'unknown error';
}

/** Send links to the relay, 250 a request (Quickly's batch size). Throws when it refuses. */
export async function registerBeaconItems(creds: BeaconCreds, items: BeaconItem[]): Promise<void> {
  for (let i = 0; i < items.length; i += BEACON_REGISTER_BATCH) {
    const res = await call('POST', `${creds.base}/api/v1/register`, creds.token, { items: items.slice(i, i + BEACON_REGISTER_BATCH) }, REGISTER_TIMEOUT_MS);
    if (res.status >= 400) throw new Error(`The Beacon refused the links: HTTP ${res.status} ${snippet(res)}`.trim());
  }
}

// ---- Connect, reuse, disconnect ----

async function beaconRow(id: string, missing = 'Mailbox not found'): Promise<BeaconColumns & { email: string; detached: boolean }> {
  const m = await one<BeaconColumns & { email: string; detached: boolean }>(
    `select id, email, detached, beacon_inbox_id, beacon_connected, beacon_base_url, beacon_setup_token_sealed
       from mailcrm_mailbox where id = $1`,
    [id],
  );
  if (!m) throw Errors.notFound(missing);
  return m;
}

/**
 * Quickly's _apply_beacon_connection: tell the relay about this mailbox (with a fresh signing
 * secret), check the relay serves tracking, then save it — which clears the mailbox's tracking
 * domain, since links now go through the relay. Every link the mailbox already sent is then pushed
 * to the relay in the background; a failure there leaves the mailbox connected (health repairs it).
 */
async function applyConnection(m: BeaconColumns, rawBase: string, token: string): Promise<void> {
  const base = trimBase(rawBase);
  if (!/^https?:\/\/[^/]/i.test(base)) throw Errors.validation('That is not a valid Beacon address');
  if (!token) throw Errors.validation('The Beacon setup token is missing');
  const problem = await checkTargetAtSave(`${base}/api/v1/connect`, { allowLoopback: devMode() });
  if (problem) throw Errors.validation(`That Beacon address is not allowed: ${problem}`);

  const secret = randomBytes(32).toString('base64url');
  try {
    const res = await call(
      'POST',
      `${base}/api/v1/connect`,
      token,
      { quickly_base_url: ingestBase(), webhook_secret: secret, inbox_id: Number(m.beacon_inbox_id) },
      CONNECT_TIMEOUT_MS,
    );
    if (res.status >= 400) {
      throw new AppError(502, 'BEACON_CONNECT_FAILED', `The Beacon refused to connect: HTTP ${res.status} ${snippet(res)}`.trim());
    }
    const probe = await call('GET', `${base}/api/tracking-probe`, null, null, CONNECT_TIMEOUT_MS);
    if (probe.status !== 200 || jsonOf(probe)?.ok !== true) {
      throw new AppError(502, 'BEACON_PROBE_FAILED', 'The Beacon answered, but its tracking check failed');
    }
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw new AppError(502, 'BEACON_UNREACHABLE', `Could not reach the Beacon: ${describeNetworkError(err)}`);
  }

  await exec(
    `update mailcrm_mailbox
        set beacon_base_url = $2, beacon_setup_token_sealed = $3, beacon_webhook_secret_sealed = $4,
            beacon_connected = true, tracking_domain = null, updated_at = now()
      where id = $1`,
    [m.id, base, seal(token), seal(secret)],
  );
  void syncMailboxToBeacon(m.id)
    .then((n) => n && logger.info({ mailboxId: m.id, links: n }, 'MailCRM sent earlier tracking links to the Beacon'))
    .catch((err) => logger.warn({ err, mailboxId: m.id }, 'MailCRM could not send earlier tracking links to the Beacon (Health retries)'));
}

/** POST mailboxes/:id/beacon/connect: the relay's setup URL, pasted. */
export async function connectBeacon(mailboxId: string, setupUrl: string): Promise<void> {
  const m = await beaconRow(mailboxId);
  const { base, token } = parseSetupUrl(setupUrl);
  await applyConnection(m, base, token);
}

/** POST mailboxes/:id/beacon/connect-from: the relay another mailbox already uses, without pasting its URL. */
export async function connectBeaconFrom(mailboxId: string, sourceMailboxId: string): Promise<void> {
  if (mailboxId === sourceMailboxId) throw Errors.validation('Choose a different mailbox to take the Beacon from');
  const m = await beaconRow(mailboxId);
  const source = await beaconRow(sourceMailboxId, 'That mailbox does not exist');
  if (!source.beacon_connected) throw Errors.validation('That mailbox is not connected to a Beacon');
  const creds = beaconCredsOf(source);
  if (!creds) throw Errors.validation("That mailbox's Beacon details are incomplete: connect it again with the setup URL");
  await applyConnection(m, creds.base, creds.token);
}

/**
 * Quickly's beacon_disconnect: ask the relay to forget this mailbox (a failure is only logged —
 * the local settings are cleared either way), then clear them. Links in emails already sent through
 * the relay stop being counted.
 */
export async function disconnectBeacon(mailboxId: string): Promise<void> {
  const m = await beaconRow(mailboxId);
  const creds = beaconCredsOf(m);
  if (m.beacon_connected && creds) {
    const problem = await checkTargetAtSave(`${creds.base}/api/v1/disconnect`, { allowLoopback: devMode() });
    if (problem) {
      logger.warn({ mailboxId, problem }, 'MailCRM: the Beacon address is no longer allowed; clearing the local settings only');
    } else {
      try {
        const res = await call('POST', `${creds.base}/api/v1/disconnect`, creds.token, { inbox_id: creds.inboxId }, DISCONNECT_TIMEOUT_MS);
        if (res.status >= 400) logger.warn({ mailboxId, status: res.status }, 'MailCRM: the Beacon refused the disconnect');
      } catch (err) {
        logger.warn({ mailboxId, reason: describeNetworkError(err) }, 'MailCRM: the Beacon was unreachable for the disconnect');
      }
    }
  }
  await exec(
    `update mailcrm_mailbox
        set beacon_base_url = null, beacon_setup_token_sealed = null, beacon_webhook_secret_sealed = null,
            beacon_connected = false, updated_at = now()
      where id = $1`,
    [mailboxId],
  );
}

// ---- Every link a mailbox sent (Quickly's beacon_sync) ----

/**
 * Pages of every link the mailbox ever sent: each email's open pixel and tracked links, then the
 * unsubscribe link of every lead and campaign it wrote to (one per pair, however many emails).
 */
async function* mailboxItems(mailboxId: string, inboxId: number): AsyncGenerator<BeaconItem[]> {
  let after = '00000000-0000-0000-0000-000000000000';
  for (;;) {
    const logs = await many<{ id: string; open_token: string }>(
      'select id, open_token from mailcrm_email_log where mailbox_id = $1 and id > $2 order by id limit $3',
      [mailboxId, after, SYNC_PAGE],
    );
    if (!logs.length) break;
    const links = await many<{ token: string; original_url: string }>(
      'select token, original_url from mailcrm_tracked_link where email_log_id = any($1::uuid[]) order by token',
      [logs.map((l) => l.id)],
    );
    yield [
      ...logs.map((l): BeaconItem => ({ kind: 'open', token: l.open_token, inbox_id: inboxId })),
      ...links.map((l): BeaconItem => ({ kind: 'click', token: l.token, original_url: l.original_url, inbox_id: inboxId })),
    ];
    after = logs[logs.length - 1]!.id;
  }
  let afterToken = '';
  for (;;) {
    const rows = await many<{ token: string }>(
      `select u.token from mailcrm_unsub_token u
        where u.token > $2
          and exists (select 1 from mailcrm_email_log l where l.mailbox_id = $1 and l.lead_id = u.lead_id and l.campaign_id = u.campaign_id)
        order by u.token limit $3`,
      [mailboxId, afterToken, SYNC_PAGE],
    );
    if (!rows.length) break;
    yield rows.map((r): BeaconItem => ({ kind: 'unsubscribe', token: r.token, inbox_id: inboxId }));
    afterToken = rows[rows.length - 1]!.token;
  }
}

/** How many links the relay should know for this mailbox (the dev-only count, and Health's expected number). */
export async function countMailboxItems(mailboxId: string): Promise<number> {
  const r = await one<{ n: string }>(
    `select (select count(*) from mailcrm_email_log where mailbox_id = $1)
          + (select count(*) from mailcrm_tracked_link t join mailcrm_email_log l on l.id = t.email_log_id where l.mailbox_id = $1)
          + (select count(*) from mailcrm_unsub_token u
              where exists (select 1 from mailcrm_email_log l where l.mailbox_id = $1 and l.lead_id = u.lead_id and l.campaign_id = u.campaign_id)) as n`,
    [mailboxId],
  );
  return Number(r?.n ?? 0);
}

/**
 * Push every link the mailbox sent to its relay (after a connect, or when Health finds the relay
 * short of some — e.g. its database was reset). Reads the settings fresh. Returns how many it sent.
 */
export async function syncMailboxToBeacon(mailboxId: string): Promise<number> {
  const m = await one<BeaconColumns>(
    'select id, beacon_inbox_id, beacon_connected, beacon_base_url, beacon_setup_token_sealed from mailcrm_mailbox where id = $1',
    [mailboxId],
  );
  if (!m?.beacon_connected) return 0;
  const creds = beaconCredsOf(m);
  if (!creds) {
    logger.warn({ mailboxId }, 'MailCRM: the mailbox is connected to a Beacon but its address or token is missing');
    return 0;
  }
  let sent = 0;
  for await (const page of mailboxItems(m.id, creds.inboxId)) {
    await registerBeaconItems(creds, page);
    sent += page.length;
  }
  return sent;
}

// ---- Send time ----

/**
 * The links of one email, registered before it goes out (Quickly's send step): without them the
 * relay would answer its pixel and links with nothing. The open pixel is registered even when
 * tracking is off — the full sync above always sends it, and Quickly's mismatch made Health find the
 * relay "short" after every untracked email and resync it again and again.
 */
export function sendItems(inboxId: number, openToken: string, links: { token: string; url: string }[], unsubscribeToken: string): BeaconItem[] {
  return [
    { kind: 'open', token: openToken, inbox_id: inboxId },
    ...links.map((l): BeaconItem => ({ kind: 'click', token: l.token, original_url: l.url, inbox_id: inboxId })),
    { kind: 'unsubscribe', token: unsubscribeToken, inbox_id: inboxId },
  ];
}

const lastAlert = new Map<string, number>();

/** A relay that refused an email's links: logged always, an in-app `feature.error` at most hourly per mailbox. */
export async function reportSendRegistrationFailure(mailbox: { id: string; email: string }, err: unknown): Promise<void> {
  const reason = describeNetworkError(err);
  logger.warn({ mailboxId: mailbox.id, reason }, 'MailCRM: the Beacon did not take an email’s links; the email waits for the next scan');
  const last = lastAlert.get(mailbox.id) ?? 0;
  if (Date.now() - last < ALERT_EVERY_MS) return;
  lastAlert.set(mailbox.id, Date.now());
  await emitMailcrmEvent('feature.error', {
    feature: 'beacon',
    label: 'Beacon tracking',
    error: `Emails from ${mailbox.email} are on hold: the Beacon did not take their tracking links (${reason}).`,
    inbox_id: mailbox.id,
    inbox_email: mailbox.email,
  });
}

// ---- Health (Quickly's Beacon reconciliation) ----

export type BeaconProbe = 'ok' | 'error';

export interface BeaconHealthFields {
  beaconStatus: BeaconProbe | null;
  beaconRegistrationExpected: number | null;
  beaconRegistrationActual: number | null;
  beaconRegistrationOk: boolean | null;
  beaconRegistrationNote: string | null;
  beaconRegistrationRepaired: boolean;
}

interface RelayHealth {
  inboxIds: Set<number>;
  counts: Record<string, unknown> | null;
}

async function relayHealth(creds: BeaconCreds): Promise<RelayHealth | null> {
  try {
    const res = await call('GET', `${creds.base}/api/v1/health`, creds.token, null, HEALTH_TIMEOUT_MS);
    if (res.status !== 200) return null;
    const data = jsonOf(res);
    if (!data || data.ok !== true || data.connected !== true) return null;
    const ids = Array.isArray(data.inbox_ids) ? data.inbox_ids.map((x) => Number(x)).filter((x) => Number.isFinite(x)) : [];
    const counts = data.registration_counts && typeof data.registration_counts === 'object' ? (data.registration_counts as Record<string, unknown>) : null;
    return { inboxIds: new Set(ids), counts: 'registration_counts' in data ? (counts ?? {}) : null };
  } catch {
    return null;
  }
}

const countFor = (h: RelayHealth | null | undefined, inboxId: number) => {
  const v = h?.counts?.[String(inboxId)];
  return v === undefined || v === null ? 0 : Number(v) || 0;
};

const blank = (note: string | null = null, status: BeaconProbe | null = 'error'): BeaconHealthFields => ({
  beaconStatus: status,
  beaconRegistrationExpected: null,
  beaconRegistrationActual: null,
  beaconRegistrationOk: null,
  beaconRegistrationNote: note,
  beaconRegistrationRepaired: false,
});

/**
 * Health's Beacon check: each relay is asked once (mailboxes sharing a relay and token share the
 * answer); a mailbox is ok when the relay lists it; its registration count is compared with the
 * links it sent, and a relay short of some gets them all again, then is asked once more.
 */
export async function reconcileBeacons(
  mailboxIds: string[],
): Promise<{ fields: Map<string, BeaconHealthFields>; repaired: string[] }> {
  const fields = new Map<string, BeaconHealthFields>();
  const repaired: string[] = [];
  if (!mailboxIds.length) return { fields, repaired };
  const rows = await many<BeaconColumns>(
    `select id, beacon_inbox_id, beacon_connected, beacon_base_url, beacon_setup_token_sealed
       from mailcrm_mailbox where id = any($1::uuid[]) and beacon_connected`,
    [mailboxIds],
  );
  const byKey = new Map<string, { creds: BeaconCreds; ids: string[] }>();
  const credsById = new Map<string, BeaconCreds>();
  for (const r of rows) {
    const creds = beaconCredsOf(r);
    if (!creds) {
      fields.set(r.id, blank('The Beacon address or setup token is missing or no longer readable: connect the Beacon again.'));
      continue;
    }
    credsById.set(r.id, creds);
    const key = `${creds.base}\n${creds.token}`;
    const entry = byKey.get(key) ?? { creds, ids: [] };
    entry.ids.push(r.id);
    byKey.set(key, entry);
  }
  const keyOf = (id: string) => {
    const c = credsById.get(id)!;
    return `${c.base}\n${c.token}`;
  };
  const answers = new Map<string, RelayHealth | null>();
  await Promise.all([...byKey].map(async ([key, e]) => answers.set(key, await relayHealth(e.creds))));

  const drift: string[] = [];
  for (const [id, creds] of credsById) {
    const h = answers.get(keyOf(id));
    if (!h) {
      fields.set(id, blank());
      continue;
    }
    if (!h.inboxIds.has(creds.inboxId)) {
      fields.set(id, blank('This mailbox is not listed as connected on the Beacon.'));
      continue;
    }
    if (h.counts === null) {
      fields.set(id, blank('The Beacon does not report registration counts (update it).', 'ok'));
      continue;
    }
    const expected = await countMailboxItems(id);
    const actual = countFor(h, creds.inboxId);
    fields.set(id, {
      beaconStatus: 'ok',
      beaconRegistrationExpected: expected,
      beaconRegistrationActual: actual,
      beaconRegistrationOk: expected === actual,
      beaconRegistrationNote: null,
      beaconRegistrationRepaired: false,
    });
    if (expected !== actual) drift.push(id);
  }

  for (const id of drift) {
    try {
      await syncMailboxToBeacon(id);
      fields.get(id)!.beaconRegistrationRepaired = true;
      repaired.push(id);
    } catch (err) {
      logger.warn({ err, mailboxId: id }, 'MailCRM Health could not resend the links to the Beacon');
    }
  }
  const again = [...new Set(drift.map(keyOf))];
  await Promise.all(
    again.map(async (key) => {
      const h = await relayHealth(byKey.get(key)!.creds);
      if (h) answers.set(key, h);
    }),
  );
  for (const id of drift) {
    const f = fields.get(id)!;
    const actual = countFor(answers.get(keyOf(id)), credsById.get(id)!.inboxId);
    const expected = f.beaconRegistrationExpected ?? 0;
    f.beaconRegistrationActual = actual;
    f.beaconRegistrationOk = actual >= expected;
    f.beaconRegistrationNote =
      actual < expected
        ? "Still fewer links on the Beacon than were sent, after sending them again: check the Beacon's logs and network."
        : actual > expected
          ? 'The Beacon knows some links MailCRM no longer has (harmless).'
          : null;
  }
  return { fields, repaired };
}

// ---- Ingest: the relay's signed events ----

function signatureOk(body: Buffer, secret: string, header: string): boolean {
  if (!header.startsWith('sha256=')) return false;
  const want = header.slice(7).trim().toLowerCase();
  const got = createHmac('sha256', secret).update(body).digest('hex');
  return want.length === got.length && timingSafeEqual(Buffer.from(want, 'utf8'), Buffer.from(got, 'utf8'));
}

export interface IngestAnswer {
  status: number;
  body: Record<string, unknown>;
}

const refuse = (status: number, error: string): IngestAnswer => ({ status, body: { ok: false, error } });
const SKIPPED: IngestAnswer = { status: 200, body: { ok: true, skipped: true } };

/**
 * POST /public/mailcrm/api/beacon/ingest (Quickly's beacon_ingest). The body is checked against the
 * signature of the mailbox it names, byte for byte, before anything in it is trusted.
 */
export async function ingestBeaconEvent(raw: Buffer | null, signature: string): Promise<IngestAnswer> {
  const body = raw ?? Buffer.alloc(0);
  let data: Record<string, unknown>;
  try {
    const v: unknown = JSON.parse(body.toString('utf8'));
    if (!v || typeof v !== 'object' || Array.isArray(v)) return refuse(400, 'invalid JSON body');
    data = v as Record<string, unknown>;
  } catch {
    return refuse(400, 'invalid JSON body');
  }
  const inboxId = data.inbox_id;
  const kind = data.kind;
  if (typeof inboxId !== 'number' || !Number.isSafeInteger(inboxId) || (kind !== 'open' && kind !== 'click' && kind !== 'unsubscribe')) {
    return refuse(422, 'invalid payload');
  }
  const m = await one<{ id: string; beacon_webhook_secret_sealed: string | null }>(
    'select id, beacon_webhook_secret_sealed from mailcrm_mailbox where beacon_inbox_id = $1',
    [inboxId],
  );
  const secret = m ? opened(m.beacon_webhook_secret_sealed) : '';
  if (!m || !secret) return refuse(401, 'unknown mailbox or Beacon not configured');
  if (!signatureOk(body, secret, signature)) return refuse(401, 'invalid signature');

  const token = data.path_token;
  if (typeof token !== 'string' || !token) return refuse(422, 'missing path_token');
  if (data.ip_address !== undefined && data.ip_address !== null && typeof data.ip_address !== 'string') return refuse(422, 'invalid ip_address');
  const ip = normalizeIp(typeof data.ip_address === 'string' ? data.ip_address : null);
  const agent = typeof data.user_agent === 'string' ? data.user_agent.slice(0, 500) || null : null;

  if (kind === 'open') {
    const own = await one('select 1 from mailcrm_email_log where open_token = $1 and mailbox_id = $2', [token, m.id]);
    if (!own) return SKIPPED;
    await recordOpen(token, ip, agent);
    return { status: 200, body: { ok: true } };
  }
  if (kind === 'click') {
    const url = data.original_url;
    if (typeof url !== 'string' || !url) return refuse(422, 'click requires original_url');
    const link = await one<{ original_url: string }>(
      `select t.original_url from mailcrm_tracked_link t join mailcrm_email_log l on l.id = t.email_log_id
        where t.token = $1 and l.mailbox_id = $2`,
      [token, m.id],
    );
    if (!link || link.original_url !== url) {
      logger.warn({ mailboxId: m.id, token: token.slice(0, 8) }, 'MailCRM: a Beacon click did not match a link of that mailbox');
      return SKIPPED;
    }
    await recordClick(token, ip, agent);
    return { status: 200, body: { ok: true } };
  }
  const own = await one(
    `select 1 from mailcrm_unsub_token u
      where u.token = $1
        and exists (select 1 from mailcrm_email_log l where l.mailbox_id = $2 and l.lead_id = u.lead_id and l.campaign_id = u.campaign_id)`,
    [token, m.id],
  );
  if (!own) return SKIPPED;
  await unsubscribe(token);
  return { status: 200, body: { ok: true } };
}

/** Tests. */
export function resetBeaconState(): void {
  lastAlert.clear();
}
