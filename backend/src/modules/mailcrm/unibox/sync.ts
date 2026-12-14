import type { ImapFlow } from 'imapflow';
import { simpleParser, type AddressObject } from 'mailparser';
import { logger } from '../../../config/logger';
import { exec, many, one } from '../../../db/pool';
import { imapClient } from '../../../integrations/mail/smtp';
import { mailServers } from '../config';
import { imapCredentials } from '../credentials';
import { emitMailcrmEvent } from '../events';
import { onMailcrmLifecycle } from '../lifecycle';
import { getSettingObject, SETTING } from '../settings.service';
import { publishUnibox } from './broker';
import { processInbound, type ParsedMail } from './inbound';
import { normaliseMessageId, referenceIds } from './parse';

/**
 * Reading the mailboxes (docs/mailcrm.md §5B.1). Zoho over IMAP: Quickly's _sync_inbox_smtp,
 * with these rules:
 *
 *  - INBOX only, opened read-only (nothing is marked seen on Zoho). A mailbox without IMAP
 *    (MAILCRM_IMAP_HOST blank) or no longer in MAILCRM_MAILBOXES is send-only and skipped. Paused
 *    mailboxes keep syncing: their replies still matter.
 *  - The first sync reads the last 7 days; after that, every UID above the cursor. At most 200
 *    messages a run, OLDEST first, so the cursor moves forward and the next run carries on (Quickly
 *    kept the newest 200 and moved the cursor past the rest, losing them).
 *  - A changed UIDVALIDITY resets the cursor. A message's key is `INBOX:{uidvalidity}:{uid}`.
 *  - Mail from the mailbox itself is skipped (MailCRM mirrors its own sends when it sends them).
 *  - One sync per mailbox at a time, four mailboxes at once.
 *  - A failure fires `token_expired` (`imap_auth_failed` or `imap_sync_failed`) only when the
 *    mailbox's state changes, not every 5 minutes while it stays broken (fix). A failure to reach
 *    the server fires only once nothing has synced for 30 minutes or three runs (fix, see
 *    shouldNotifySyncFailure).
 *  - "Show older" reads the days before the oldest synced message (7 by default, up to 60).
 *  - Every N minutes (Settings → Unibox, 1–60, default 5), picked up without a restart (fix).
 */

const FOLDER = 'INBOX';
const MAX_PER_RUN = 200;
const INITIAL_DAYS = 7;
const CONCURRENCY = 4;
const IMAP_TIMEOUT_MS = 15_000;
const MAX_SOURCE_BYTES = 10_000_000;
const DAY_MS = 86_400_000;

export interface UniboxSettings {
  syncIntervalMinutes: number;
}
const UNIBOX_DEFAULTS: UniboxSettings = { syncIntervalMinutes: 5 };

export async function uniboxSettings(): Promise<UniboxSettings> {
  const s = await getSettingObject(SETTING.unibox, UNIBOX_DEFAULTS);
  const n = Math.round(Number(s.syncIntervalMinutes));
  return { syncIntervalMinutes: Number.isFinite(n) ? Math.min(60, Math.max(1, n)) : 5 };
}

interface MailboxRow {
  id: string;
  email: string;
}

interface StateRow {
  uidvalidity: string | null;
  last_uid: string | null;
  oldest_internal_date: Date | null;
  initial_sync_done: boolean;
  last_error: string | null;
  last_error_at: Date | null;
  /** The last run that worked: only a successful sync sets it. */
  last_sync_at: Date | null;
}

const inflight = new Set<string>();

export function inflightMailboxIds(): string[] {
  return [...inflight];
}

function addresses(a: AddressObject | AddressObject[] | undefined): string[] {
  const list = Array.isArray(a) ? a : a ? [a] : [];
  return [...new Set(list.flatMap((x) => x.value.map((v) => (v.address ?? '').toLowerCase()).filter(Boolean)))];
}

/** mailparser → what the Unibox stores. */
export async function parseRaw(source: Buffer, messageKey: string, uid: number | null, internalDate: Date | null): Promise<ParsedMail> {
  // The text is only a real text/plain part (as Quickly's parser): mailparser would otherwise make
  // one out of the HTML, hidden preheader and all, and the snippet would show it.
  const m = await simpleParser(source, { skipImageLinks: true, skipTextToHtml: true, skipHtmlToText: true });
  const from = m.from?.value[0];
  return {
    messageKey,
    uid,
    folder: FOLDER,
    rfcMessageId: normaliseMessageId(m.messageId),
    inReplyTo: m.inReplyTo ? normaliseMessageId(referenceIds(m.inReplyTo)[0] ?? m.inReplyTo) : null,
    references: referenceIds(m.references),
    from: (from?.address ?? '').toLowerCase(),
    fromName: from?.name ?? '',
    to: addresses(m.to),
    cc: addresses(m.cc),
    subject: m.subject ?? '',
    date: m.date ?? internalDate ?? new Date(),
    text: m.text ?? '',
    html: typeof m.html === 'string' ? m.html : null,
    attachments: m.attachments.map((a) => ({
      filename: a.filename ?? '',
      contentType: a.contentType ?? 'application/octet-stream',
      size: a.size ?? 0,
      partId: (a as { partId?: string }).partId ?? null,
    })),
  };
}

async function readState(mailboxId: string): Promise<StateRow | null> {
  return one<StateRow>(
    `select uidvalidity::text, last_uid::text, oldest_internal_date, initial_sync_done, last_error, last_error_at, last_sync_at
       from mailcrm_sync_state where mailbox_id = $1 and folder = $2`,
    [mailboxId, FOLDER],
  );
}

async function fetchSources(client: ImapFlow, uids: number[]): Promise<{ uid: number; source: Buffer; internalDate: Date | null }[]> {
  if (!uids.length) return [];
  const out: { uid: number; source: Buffer; internalDate: Date | null }[] = [];
  for await (const msg of client.fetch(uids.join(','), { uid: true, source: { maxLength: MAX_SOURCE_BYTES }, internalDate: true }, { uid: true })) {
    if (msg.source) out.push({ uid: msg.uid, source: msg.source, internalDate: msg.internalDate ? new Date(msg.internalDate) : null });
  }
  return out.sort((a, b) => a.uid - b.uid);
}

export function looksLikeAuth(err: unknown): boolean {
  const e = err as { authenticationFailed?: boolean; message?: string; responseText?: string };
  if (e?.authenticationFailed) return true;
  const text = `${e?.message ?? ''} ${e?.responseText ?? ''}`.toLowerCase();
  // 535 (SMTP's "authentication failed") only as a code of its own: as a bare substring it matched
  // the digits of an address in a connection error ("connect ECONNREFUSED 127.0.0.1:53512").
  return /\b535\b/.test(text) || ['auth', 'login', 'credential', 'invalid user'].some((h) => text.includes(h));
}

export type SyncFailureKind = 'imap_auth_failed' | 'imap_sync_failed';

/**
 * How long the server may be out of reach before the owner is told (fix, 2026-12-14). Zoho's IMAP
 * server, or the way to it, drops out for a few minutes now and then. On 2026-12-13 production and
 * preprod both timed out connecting ("Failed to establish connection in required time"), on and off
 * for about an hour, with good runs in between. Each good run cleared the error, so every failed one
 * after it looked like a new outage and posted "Mailbox sync failed": three notices on production
 * for a blip that lost nothing, because the next good run reads every UID above the cursor.
 * So a failure to reach the server is reported once nothing has synced for 30 minutes or three runs,
 * whichever is longer (an hourly sync would otherwise report its first miss).
 */
const UNREACHABLE_GRACE_MS = 30 * 60_000;
const UNREACHABLE_GRACE_RUNS = 3;

export function unreachableGraceMs(syncIntervalMinutes: number): number {
  return Math.max(UNREACHABLE_GRACE_MS, UNREACHABLE_GRACE_RUNS * syncIntervalMinutes * 60_000);
}

/**
 * Whether this failed run tells the owner. A refused login, or a mailbox that has never synced (a
 * wrong host or port), is told at once, on a change of state as before: neither fixes itself. A
 * server out of reach is told once per outage, on the first failed run at least `graceMs` after the
 * last good one.
 */
export function shouldNotifySyncFailure(a: {
  kind: SyncFailureKind;
  prevError: string | null;
  prevErrorAt: Date | null;
  lastSyncAt: Date | null;
  now: Date;
  graceMs: number;
}): boolean {
  const sameKind = !!a.prevError?.startsWith(a.kind);
  if (a.kind === 'imap_auth_failed' || !a.lastSyncAt) return !sameKind;
  const since = a.lastSyncAt.getTime();
  if (a.now.getTime() - since < a.graceMs) return false;
  // Told already: the run before this one failed the same way and was past the line too.
  const toldAlready = sameKind && !!a.prevErrorAt && a.prevErrorAt.getTime() - since >= a.graceMs;
  return !toldAlready;
}

async function recordFailure(m: MailboxRow, prev: StateRow | null, err: unknown): Promise<void> {
  const auth = looksLikeAuth(err);
  const kind: SyncFailureKind = auth ? 'imap_auth_failed' : 'imap_sync_failed';
  const message = ((err as Error)?.message ?? 'IMAP sync failed').slice(0, 300);
  const now = new Date();
  await exec(
    `insert into mailcrm_sync_state (mailbox_id, folder, last_error, last_error_at, initial_list_sync_in_progress, updated_at)
     values ($1, $2, $3, now(), false, now())
     on conflict (mailbox_id, folder) do update
       set last_error = excluded.last_error, last_error_at = now(), initial_list_sync_in_progress = false, updated_at = now()`,
    [m.id, FOLDER, `${kind}: ${message}`],
  );
  logger.warn({ mailboxId: m.id, kind, err: message }, 'MailCRM IMAP sync failed');
  const { syncIntervalMinutes } = await uniboxSettings().catch(() => UNIBOX_DEFAULTS);
  const lastSyncAt = prev?.last_sync_at ? new Date(prev.last_sync_at) : null;
  const notify = shouldNotifySyncFailure({
    kind,
    prevError: prev?.last_error ?? null,
    prevErrorAt: prev?.last_error_at ? new Date(prev.last_error_at) : null,
    lastSyncAt,
    now,
    graceMs: unreachableGraceMs(syncIntervalMinutes),
  });
  if (notify) {
    await emitMailcrmEvent('token_expired', {
      inbox_id: m.id,
      inbox_email: m.email,
      provider: 'smtp',
      error_type: kind,
      error: message,
      // How long replies have gone unread, for the notice; null = it has never synced.
      down_minutes: lastSyncAt ? Math.round((now.getTime() - lastSyncAt.getTime()) / 60_000) : null,
      at: now.toISOString(),
    });
  }
}

export interface SyncResult {
  mailboxId: string;
  fetched: number;
  created: number;
  replies: number;
  bounces: number;
  skipped?: 'send_only' | 'busy' | 'not_found';
  error?: string;
}

/** Read new mail for one mailbox (or, with `backfillDays`, the days before the oldest synced). */
export async function syncMailbox(mailboxId: string, opts: { reason?: string; backfillDays?: number } = {}): Promise<SyncResult> {
  const base: SyncResult = { mailboxId, fetched: 0, created: 0, replies: 0, bounces: 0 };
  const m = await one<MailboxRow & { detached: boolean }>('select id, email, detached from mailcrm_mailbox where id = $1', [mailboxId]);
  if (!m) return { ...base, skipped: 'not_found' };
  const creds = imapCredentials(m);
  if (!creds) return { ...base, skipped: 'send_only' };
  if (inflight.has(mailboxId)) return { ...base, skipped: 'busy' };
  inflight.add(mailboxId);
  publishUnibox({ type: 'unibox.sync', mailboxId, state: 'started' });
  const prev = await readState(mailboxId);
  const initial = !prev || !prev.initial_sync_done;
  if (initial) {
    await exec(
      `insert into mailcrm_sync_state (mailbox_id, folder, initial_list_sync_in_progress, updated_at) values ($1, $2, true, now())
       on conflict (mailbox_id, folder) do update set initial_list_sync_in_progress = true, updated_at = now()`,
      [mailboxId, FOLDER],
    );
  }
  let client: ImapFlow | null = null;
  try {
    client = imapClient(creds, null, IMAP_TIMEOUT_MS);
    await client.connect();
    const lock = await client.getMailboxLock(FOLDER, { readOnly: true });
    let fetched: { uid: number; source: Buffer; internalDate: Date | null }[] = [];
    let validity = '';
    try {
      const box = client.mailbox;
      validity = box ? String(box.uidValidity) : '';
      const reset = !!prev?.uidvalidity && prev.uidvalidity !== validity;
      const lastUid = reset || !prev?.last_uid ? 0 : Number(prev.last_uid);
      let uids: number[];
      if (opts.backfillDays) {
        const before = prev?.oldest_internal_date ? new Date(prev.oldest_internal_date) : new Date();
        const since = new Date(before.getTime() - opts.backfillDays * DAY_MS);
        const found = (await client.search({ since, before: new Date(before.getTime() + DAY_MS) }, { uid: true })) || [];
        // Newest first going backwards, so repeated "Show older" keeps reaching further back.
        uids = found.sort((a, b) => b - a).slice(0, MAX_PER_RUN);
      } else if (initial || lastUid === 0) {
        const found = (await client.search({ since: new Date(Date.now() - INITIAL_DAYS * DAY_MS) }, { uid: true })) || [];
        uids = found.sort((a, b) => a - b).slice(0, MAX_PER_RUN);
      } else {
        const found = (await client.search({ uid: `${lastUid + 1}:*` }, { uid: true })) || [];
        uids = found.filter((u) => u > lastUid).sort((a, b) => a - b).slice(0, MAX_PER_RUN);
      }
      fetched = await fetchSources(client, uids);
    } finally {
      lock.release();
    }
    await client.logout().catch(() => undefined);
    client = null;

    const own = m.email.toLowerCase();
    let maxUid = prev?.last_uid && prev.uidvalidity === validity ? Number(prev.last_uid) : 0;
    let oldest = prev?.oldest_internal_date ? new Date(prev.oldest_internal_date).getTime() : Infinity;
    const result = { ...base, fetched: fetched.length };
    for (const f of fetched) {
      if (!opts.backfillDays) maxUid = Math.max(maxUid, f.uid);
      let parsed: ParsedMail;
      try {
        parsed = await parseRaw(f.source, `${FOLDER}:${validity}:${f.uid}`, f.uid, f.internalDate);
      } catch (err) {
        logger.warn({ err, mailboxId, uid: f.uid }, 'MailCRM could not parse a synced message');
        continue;
      }
      oldest = Math.min(oldest, parsed.date.getTime());
      if (parsed.from === own) continue;
      const r = await processInbound(m, parsed);
      if (r.created) result.created++;
      if (r.kind === 'lead_reply') result.replies++;
      if (r.kind === 'bounce') result.bounces++;
    }
    await exec(
      `insert into mailcrm_sync_state
         (mailbox_id, folder, uidvalidity, last_uid, oldest_internal_date, initial_sync_done, initial_list_sync_in_progress, last_sync_at, last_error, updated_at)
       values ($1, $2, $3, $4, $5, true, false, now(), null, now())
       on conflict (mailbox_id, folder) do update set
         uidvalidity = excluded.uidvalidity,
         last_uid = case when $6 then mailcrm_sync_state.last_uid else excluded.last_uid end,
         oldest_internal_date = least(coalesce(mailcrm_sync_state.oldest_internal_date, excluded.oldest_internal_date), excluded.oldest_internal_date),
         initial_sync_done = true, initial_list_sync_in_progress = false, last_sync_at = now(), last_error = null, updated_at = now()`,
      [
        mailboxId,
        FOLDER,
        validity || null,
        maxUid,
        Number.isFinite(oldest) ? new Date(oldest) : new Date(),
        !!opts.backfillDays,
      ],
    );
    if (result.fetched) logger.info({ ...result, reason: opts.reason }, 'MailCRM mailbox synced');
    return result;
  } catch (err) {
    await recordFailure(m, prev, err).catch(() => undefined);
    return { ...base, error: (err as Error)?.message ?? 'IMAP sync failed' };
  } finally {
    if (client) await client.logout().catch(() => client?.close());
    inflight.delete(mailboxId);
    publishUnibox({ type: 'unibox.sync', mailboxId, state: 'finished' });
  }
}

/** Every mailbox that can be read, four at a time. */
export async function syncAll(opts: { reason?: string; backfillDays?: number } = {}): Promise<SyncResult[]> {
  if (!mailServers().imapHost) return [];
  const ids = (await many<{ id: string }>('select id from mailcrm_mailbox where not detached order by created_at')).map((r) => r.id);
  const out: SyncResult[] = [];
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, ids.length) }, async () => {
      while (next < ids.length) {
        const id = ids[next++]!;
        out.push(await syncMailbox(id, opts));
      }
    }),
  );
  return out;
}

export interface UniboxSyncStatus {
  imapConfigured: boolean;
  syncIntervalMinutes: number;
  initialListSyncInProgress: boolean;
  inflightMailboxIds: string[];
  lastRunAt: string | null;
  mailboxes: {
    mailboxId: string;
    email: string;
    initialSyncDone: boolean;
    lastSyncAt: string | null;
    lastError: string | null;
    lastErrorAt: string | null;
    oldestSyncedAt: string | null;
  }[];
}

export async function uniboxSyncStatus(mailboxId?: string): Promise<UniboxSyncStatus> {
  const rows = await many<{
    id: string;
    email: string;
    initial_sync_done: boolean | null;
    initial_list_sync_in_progress: boolean | null;
    last_sync_at: Date | null;
    last_error: string | null;
    last_error_at: Date | null;
    oldest_internal_date: Date | null;
  }>(
    `select m.id, m.email, s.initial_sync_done, s.initial_list_sync_in_progress, s.last_sync_at, s.last_error, s.last_error_at, s.oldest_internal_date
       from mailcrm_mailbox m left join mailcrm_sync_state s on s.mailbox_id = m.id and s.folder = $1
      where not m.detached ${mailboxId ? 'and m.id = $2' : ''}
      order by m.created_at`,
    mailboxId ? [FOLDER, mailboxId] : [FOLDER],
  );
  const iso = (d: Date | null) => (d ? new Date(d).toISOString() : null);
  return {
    imapConfigured: !!mailServers().imapHost,
    syncIntervalMinutes: (await uniboxSettings()).syncIntervalMinutes,
    initialListSyncInProgress: rows.some((r) => r.initial_list_sync_in_progress) || (inflight.size > 0 && rows.some((r) => !r.initial_sync_done)),
    inflightMailboxIds: inflightMailboxIds(),
    lastRunAt: lastRunAt ? new Date(lastRunAt).toISOString() : null,
    mailboxes: rows.map((r) => ({
      mailboxId: r.id,
      email: r.email,
      initialSyncDone: !!r.initial_sync_done,
      lastSyncAt: iso(r.last_sync_at),
      lastError: r.last_error,
      lastErrorAt: iso(r.last_error_at),
      oldestSyncedAt: iso(r.oldest_internal_date),
    })),
  };
}

// ---- Schedule ----

const TICK_MS = 30_000;
let timer: NodeJS.Timeout | null = null;
let lastRunAt = 0;
let running: Promise<unknown> | null = null;

/** Start a full sync now in the background (the panel's "Sync now", a reply sent, the schedule). */
export function kickSyncAll(reason: string): boolean {
  if (running) return false;
  lastRunAt = Date.now();
  running = syncAll({ reason })
    .catch((err) => logger.warn({ err }, 'MailCRM Unibox sync run failed'))
    .finally(() => {
      running = null;
    });
  return true;
}

async function tick(): Promise<void> {
  if (!mailServers().imapHost) return;
  const { syncIntervalMinutes } = await uniboxSettings();
  if (Date.now() - lastRunAt >= syncIntervalMinutes * 60_000) kickSyncAll('scheduled');
}

onMailcrmLifecycle({
  start: () => {
    // The first run after boot, then whenever the interval (read each tick) has passed.
    lastRunAt = 0;
    timer = setInterval(() => void tick().catch(() => undefined), TICK_MS);
    timer.unref?.();
  },
  stop: async () => {
    if (timer) clearInterval(timer);
    timer = null;
    await running?.catch(() => undefined);
  },
});
