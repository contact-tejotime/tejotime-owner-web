import net from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// vi.mock is hoisted above the imports: the sync job runs against this stand-in pool, and the event
// it fires is caught here instead of reaching the notification and webhook listeners.
vi.mock('../../src/db/pool', () => ({
  exec: vi.fn(),
  many: vi.fn(),
  one: vi.fn(),
  transaction: vi.fn(),
  pool: { on: vi.fn(), query: vi.fn() },
}));
vi.mock('../../src/modules/mailcrm/events', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/modules/mailcrm/events')>()),
  emitMailcrmEvent: vi.fn(),
}));

/**
 * When a reply-sync failure tells the owner (docs/mailcrm.md §5B.1). On 2026-12-13 Zoho's IMAP
 * server timed out on and off for about an hour; every failed run after a good one posted "Mailbox
 * sync failed", three times on production, for a blip that lost no mail. A server out of reach is
 * now told once nothing has synced for 30 minutes (or three runs); a refused login still at once.
 */

const MIN = 60_000;
const MAILBOX = '44444444-4444-4444-8444-444444444444';
const EMAIL = 'support@x.io';

// A stand-in for Zoho out of reach: it takes the connection and closes it before the TLS greeting,
// so imapflow fails as it did on 2026-12-13, with no auth in its error, in milliseconds. Started, and
// the env pointed at it, before anything here imports config/env (every import below is dynamic).
let server: net.Server;
beforeAll(async () => {
  server = net.createServer((s) => s.destroy());
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  process.env.MAILCRM_IMAP_HOST = '127.0.0.1';
  process.env.MAILCRM_IMAP_PORT = String((server.address() as net.AddressInfo).port);
  process.env.MAILCRM_MAILBOXES = JSON.stringify([{ email: EMAIL, name: 'Support', password: 'not-a-real-password' }]);
});

afterAll(async () => {
  await new Promise<void>((ok) => server.close(() => ok()));
});

describe('the rule', () => {
  it('waits 30 minutes, or three runs when the sync is slower than every 10 minutes', async () => {
    const { unreachableGraceMs } = await import('../../src/modules/mailcrm/unibox/sync');
    expect(unreachableGraceMs(5)).toBe(30 * MIN);
    expect(unreachableGraceMs(10)).toBe(30 * MIN);
    expect(unreachableGraceMs(60)).toBe(180 * MIN);
  });

  it('tells a server out of reach once per outage, on the first failure past the line', async () => {
    const { shouldNotifySyncFailure } = await import('../../src/modules/mailcrm/unibox/sync');
    const now = new Date('2026-12-13T16:00:00Z');
    const ago = (m: number) => new Date(now.getTime() - m * MIN);
    const base = { kind: 'imap_sync_failed' as const, now, graceMs: 30 * MIN };
    // A blip between good runs (the 2026-12-13 case): nothing.
    expect(shouldNotifySyncFailure({ ...base, prevError: null, prevErrorAt: null, lastSyncAt: ago(5) })).toBe(false);
    expect(shouldNotifySyncFailure({ ...base, prevError: 'imap_sync_failed: x', prevErrorAt: ago(5), lastSyncAt: ago(25) })).toBe(false);
    // The first failure 30 minutes after the last good run: told.
    expect(shouldNotifySyncFailure({ ...base, prevError: 'imap_sync_failed: x', prevErrorAt: ago(5), lastSyncAt: ago(30) })).toBe(true);
    // And not again while it stays down, restarts included (the state is in the database).
    expect(shouldNotifySyncFailure({ ...base, prevError: 'imap_sync_failed: x', prevErrorAt: ago(5), lastSyncAt: ago(36) })).toBe(false);
    expect(shouldNotifySyncFailure({ ...base, prevError: 'imap_sync_failed: x', prevErrorAt: ago(600), lastSyncAt: ago(2000) })).toBe(false);
    // A login refused before it, then the server out of reach: a new state, told.
    expect(shouldNotifySyncFailure({ ...base, prevError: 'imap_auth_failed: x', prevErrorAt: ago(5), lastSyncAt: ago(40) })).toBe(true);
  });

  it('tells a mailbox that never synced, and a refused login, at once (neither fixes itself)', async () => {
    const { shouldNotifySyncFailure } = await import('../../src/modules/mailcrm/unibox/sync');
    const now = new Date('2026-12-13T16:00:00Z');
    const ago = (m: number) => new Date(now.getTime() - m * MIN);
    const graceMs = 30 * MIN;
    expect(shouldNotifySyncFailure({ kind: 'imap_sync_failed', prevError: null, prevErrorAt: null, lastSyncAt: null, now, graceMs })).toBe(true);
    expect(shouldNotifySyncFailure({ kind: 'imap_sync_failed', prevError: 'imap_sync_failed: x', prevErrorAt: ago(5), lastSyncAt: null, now, graceMs })).toBe(false);
    expect(shouldNotifySyncFailure({ kind: 'imap_auth_failed', prevError: null, prevErrorAt: null, lastSyncAt: ago(1), now, graceMs })).toBe(true);
    expect(shouldNotifySyncFailure({ kind: 'imap_auth_failed', prevError: 'imap_auth_failed: x', prevErrorAt: ago(5), lastSyncAt: ago(10), now, graceMs })).toBe(false);
  });

  it('reads 535 as a refused login only as a code of its own, never in an address', async () => {
    const { looksLikeAuth } = await import('../../src/modules/mailcrm/unibox/sync');
    expect(looksLikeAuth(new Error('connect ECONNREFUSED 127.0.0.1:53512'))).toBe(false);
    expect(looksLikeAuth(new Error('Failed to establish connection in required time'))).toBe(false);
    expect(looksLikeAuth(new Error('535 5.7.8 Authentication credentials invalid'))).toBe(true);
    expect(looksLikeAuth({ authenticationFailed: true, message: 'Command failed' })).toBe(true);
    expect(looksLikeAuth({ message: 'Command failed', responseText: 'Invalid user name or password' })).toBe(true);
  });
});

describe('a real sync against a server that drops the connection', () => {
  let sync: typeof import('../../src/modules/mailcrm/unibox/sync');
  let pool: typeof import('../../src/db/pool');
  let events: typeof import('../../src/modules/mailcrm/events');
  let state: Record<string, unknown> | null = null;

  beforeAll(async () => {
    sync = await import('../../src/modules/mailcrm/unibox/sync');
    pool = await import('../../src/db/pool');
    events = await import('../../src/modules/mailcrm/events');
    vi.mocked(pool.one).mockImplementation((async (sql: string) => {
      if (sql.includes('from mailcrm_mailbox')) return { id: MAILBOX, email: EMAIL, detached: false };
      if (sql.includes('from mailcrm_sync_state')) return state;
      return null; // mailcrm_setting: the default 5-minute sync
    }) as typeof pool.one);
    vi.mocked(pool.exec).mockResolvedValue(undefined as never);
  });

  beforeEach(() => {
    vi.mocked(events.emitMailcrmEvent).mockClear();
    vi.mocked(pool.exec).mockClear();
  });

  const ago = (m: number) => new Date(Date.now() - m * MIN);
  const synced = (lastSyncMinutesAgo: number, prevError: string | null = null, prevErrorMinutesAgo: number | null = null) => ({
    uidvalidity: '1',
    last_uid: '10',
    oldest_internal_date: ago(60 * 24),
    initial_sync_done: true,
    last_error: prevError,
    last_error_at: prevErrorMinutesAgo === null ? null : ago(prevErrorMinutesAgo),
    last_sync_at: ago(lastSyncMinutesAgo),
  });
  const recordedError = () =>
    vi.mocked(pool.exec).mock.calls.map((c) => (c[1] as unknown[] | undefined)?.[2]).find((v) => typeof v === 'string' && v.startsWith('imap_'));

  it('records a failed run 5 minutes after a good one, and tells nobody (the 2026-12-13 blip)', async () => {
    state = synced(5);
    const r = await sync.syncMailbox(MAILBOX, { reason: 'test' });
    expect(r.error).toBeTruthy();
    expect(recordedError()).toMatch(/^imap_sync_failed: /);
    expect(events.emitMailcrmEvent).not.toHaveBeenCalled();
  });

  it('tells the owner once nothing has synced for 30 minutes, with how long and the error', async () => {
    state = synced(31, 'imap_sync_failed: Failed to establish connection in required time', 5);
    await sync.syncMailbox(MAILBOX, { reason: 'test' });
    expect(events.emitMailcrmEvent).toHaveBeenCalledTimes(1);
    const [event, data] = vi.mocked(events.emitMailcrmEvent).mock.calls[0]!;
    expect(event).toBe('token_expired');
    expect(data).toMatchObject({ inbox_id: MAILBOX, inbox_email: EMAIL, error_type: 'imap_sync_failed', down_minutes: 31 });
    expect(String(data.error)).not.toBe('');
  });

  it('does not tell again while it stays down', async () => {
    state = synced(40, 'imap_sync_failed: Failed to establish connection in required time', 5);
    await sync.syncMailbox(MAILBOX, { reason: 'test' });
    expect(events.emitMailcrmEvent).not.toHaveBeenCalled();
  });

  it('tells at once when the mailbox has never synced (a wrong host or port)', async () => {
    state = null;
    await sync.syncMailbox(MAILBOX, { reason: 'test' });
    expect(events.emitMailcrmEvent).toHaveBeenCalledTimes(1);
    expect(vi.mocked(events.emitMailcrmEvent).mock.calls[0]![1]).toMatchObject({ error_type: 'imap_sync_failed', down_minutes: null });
  });
});

describe('the notice', () => {
  it('says how long replies have gone unread and what failed, and no longer blames the host/port first', async () => {
    const { buildNotification } = await import('../../src/modules/mailcrm/notifications.service');
    const n = buildNotification('token_expired', {
      inbox_email: EMAIL,
      error_type: 'imap_sync_failed',
      error: 'Failed to establish connection in required time',
      down_minutes: 31,
    });
    expect(n.title).toBe(`Mailbox sync failed — ${EMAIL}`);
    expect(n.message).toBe(
      `**${EMAIL}** has not synced over IMAP for 31 minutes, so new replies and bounces are not being read. ` +
        `Last error: *Failed to establish connection in required time*. Reply sync keeps retrying and catches up by ` +
        `itself once Zoho's IMAP server answers; if it never does, check MAILCRM_IMAP_HOST and MAILCRM_IMAP_PORT.`,
    );
    // A mailbox that never synced (down_minutes null), and old rows with no error, still read.
    const first = buildNotification('token_expired', { inbox_email: EMAIL, error_type: 'imap_sync_failed', down_minutes: null });
    expect(first.message.startsWith(`**${EMAIL}** could not be synced over IMAP. Reply sync keeps retrying`)).toBe(true);
  });
});
