import fs from 'fs';
import path from 'path';
import { env } from '../../config/env';
import { logger } from '../../config/logger';
import { many, pool } from '../../db/pool';
import { safeFetchText } from '../../lib/safe-fetch';
import { PUBLIC_PREFIX, mailServers } from './config';
import { jobBacklog, type JobBacklog } from './jobs';
import { listMailboxes } from './mailboxes.service';
import { queueHealth } from './queue/audit';
import { getSetting, SETTING } from './settings.service';
import { listSmtpAccounts } from './smtp.service';
import { aiHealth } from './ai/classifier';
import { verificationHealth } from './verification';
import { uniboxSyncStatus, type UniboxSyncStatus } from './unibox/sync';
import { reconcileBeacons, type BeaconHealthFields } from './beacon';

/**
 * Quickly's GET /api/system-health: one snapshot of everything that can stop MailCRM from sending or
 * reading mail. The server returns raw facts; the panel turns them into the check cards (as Quickly
 * does), so a wording change never needs a deploy of the API.
 *
 * Differences from Quickly:
 * - No Google or Microsoft OAuth sections: MailCRM sends through the Zoho mailboxes in
 *   MAILCRM_MAILBOXES only.
 * - Unibox reports IMAP polling (there is no push) and each mailbox's last sync error.
 * - The tracking-domain probe keeps TLS verification on. A domain whose certificate is broken also
 *   breaks the pixel in mail clients, so it is reported as an error, not passed on a second
 *   unverified try.
 */

export const HEALTH_CACHE_SECONDS = 15;

export type ProbeStatus = 'ok' | 'error';

export interface HealthMailbox {
  id: string;
  email: string;
  displayName: string;
  paused: boolean;
  detached: boolean;
  /** In MAILCRM_MAILBOXES, so it has a password to send with. */
  connected: boolean;
  health: 'ok' | 'failing' | 'unknown';
  lastSendError: string;
  lastSendAt: string | null;
  lastTestOk: boolean | null;
  lastTestAt: string | null;
  lastTestError: string;
  effectiveMaxPerDay: number;
  trackingDomain: string | null;
  trackingDomainStatus: ProbeStatus | null;
  beaconConnected: boolean;
  beaconBaseUrl: string | null;
  beaconStatus: ProbeStatus | null;
  beaconRegistrationExpected: number | null;
  beaconRegistrationActual: number | null;
  beaconRegistrationOk: boolean | null;
  beaconRegistrationNote: string | null;
  beaconRegistrationRepaired: boolean;
}

export interface AiFeatureHealth {
  id: string;
  label: string;
  enabled: boolean;
  apiKeySet: boolean;
  connectionTested: boolean;
  lastError: string;
  lastErrorAt: string | null;
}

export interface VerificationHealth {
  enabled: boolean;
  provider: string;
  apiKeySet: boolean;
  connectionTested: boolean;
  lastError: string;
  lastErrorAt: string | null;
}

export interface HealthPayload {
  version: string;
  checkedAt: string;
  queue: Awaited<ReturnType<typeof queueHealth>>;
  durableJobs: JobBacklog & { activeByKind: Record<string, number> };
  dbPool: { total: number; idle: number; waiting: number };
  smtp: {
    host: string;
    port: number;
    ssl: boolean;
    startTls: boolean;
    imapHost: string;
    accounts: {
      mailboxId: string;
      email: string;
      displayName: string;
      inEnv: boolean;
      imapConfigured: boolean;
      health: 'ok' | 'failing' | 'unknown';
      lastTestAt: string | null;
      lastTestOk: boolean | null;
      lastTestError: string;
      lastSendAt: string | null;
      lastSendError: string;
    }[];
  };
  mailboxes: HealthMailbox[];
  uniboxSync: UniboxSyncStatus;
  aiFeatures: AiFeatureHealth[];
  emailVerification: VerificationHealth;
  flags: {
    testMode: boolean;
    mode: 'production' | 'development';
    /** MAILCRM_TEST_TO: every send goes to this address instead. Blank = off. */
    testTo: string;
  };
  beaconReconciliation: { repairedMailboxIds: string[] };
}

// ---- Version ----

let version: string | null = null;

/** package.json's version: `src/modules/mailcrm` and `dist/modules/mailcrm` both sit three folders below it. */
export function appVersion(): string {
  if (version === null) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../../package.json'), 'utf8')) as { version?: string };
      version = typeof pkg.version === 'string' ? pkg.version : 'unknown';
    } catch {
      version = 'unknown';
    }
  }
  return version;
}

// ---- Probes ----

/**
 * Quickly's tracking-domain probe: the custom domain must answer our probe route over HTTPS with
 * `{"ok": true}`. Goes through the SSRF-guarded fetch, so a domain pointed at a private address is
 * an error, never a request. A redirect to another host is an error too (Quickly followed none).
 */
export async function probeTrackingDomain(domain: string): Promise<ProbeStatus> {
  const host = domain.trim().toLowerCase();
  if (!host) return 'error';
  try {
    const res = await safeFetchText(`https://${host}${PUBLIC_PREFIX}/tracking-probe`, {
      timeoutMs: 15_000,
      maxBytes: 4096,
      accept: ['application/json'],
    });
    if (new URL(res.finalUrl).hostname.toLowerCase() !== host) return 'error';
    const data = JSON.parse(res.body) as { ok?: unknown };
    return data?.ok === true ? 'ok' : 'error';
  } catch {
    return 'error';
  }
}

// ---- Snapshot ----

async function activeJobsByKind(): Promise<Record<string, number>> {
  const rows = await many<{ kind: string; n: string }>(
    `select kind, count(*) as n from mailcrm_job where status in ('queued', 'running') group by kind order by kind`,
  );
  return Object.fromEntries(rows.map((r) => [r.kind, Number(r.n)]));
}

async function buildHealth(): Promise<HealthPayload> {
  const servers = mailServers();
  const [queue, backlog, byKind, mailboxes, smtpAccounts, unibox, aiFeatures, emailVerification, testMode] = await Promise.all([
    queueHealth(),
    jobBacklog(),
    activeJobsByKind(),
    listMailboxes(),
    listSmtpAccounts(),
    uniboxSyncStatus(),
    aiHealth(),
    verificationHealth(),
    getSetting<boolean>(SETTING.testMode, false),
  ]);

  // Probe each distinct tracking domain once, in parallel, while every Beacon relay is asked about
  // its mailboxes (and given any links it is missing).
  const domains = [...new Set(mailboxes.filter((m) => !m.detached && m.trackingDomain).map((m) => m.trackingDomain!.toLowerCase()))];
  const probes = new Map<string, ProbeStatus>();
  const beaconCheck = reconcileBeacons(mailboxes.filter((m) => !m.detached && m.beaconConnected).map((m) => m.id)).catch((err) => {
    logger.warn({ err }, 'MailCRM Health could not check the Beacon relays');
    return { fields: new Map<string, BeaconHealthFields>(), repaired: [] as string[] };
  });
  const [beacons] = await Promise.all([
    beaconCheck,
    Promise.all(
      domains.map(async (d) => {
        probes.set(d, await probeTrackingDomain(d));
      }),
    ),
  ]);

  const byId = new Map(mailboxes.map((m) => [m.id, m]));
  return {
    version: appVersion(),
    checkedAt: new Date().toISOString(),
    queue,
    durableJobs: { ...backlog, activeByKind: byKind },
    dbPool: { total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount },
    smtp: {
      host: servers.smtpHost,
      port: servers.smtpPort,
      ssl: servers.smtpSecure,
      startTls: servers.smtpStartTls,
      imapHost: servers.imapHost,
      // A detached mailbox has no credentials left to check; the mailbox section reports it.
      accounts: smtpAccounts
        .filter((a) => !byId.get(a.mailboxId)?.detached)
        .map((a) => {
          const m = byId.get(a.mailboxId);
          return {
            mailboxId: a.mailboxId,
            email: m?.email ?? a.smtpUsername,
            displayName: m?.displayName ?? '',
            inEnv: a.inEnv,
            imapConfigured: a.inEnv && !!a.imapHost,
            health: a.health,
            lastTestAt: a.lastTestAt,
            lastTestOk: a.lastTestOk,
            lastTestError: a.lastTestError,
            lastSendAt: a.lastSendAt,
            lastSendError: a.lastSendError,
          };
        }),
    },
    mailboxes: mailboxes.map((m) => ({
      id: m.id,
      email: m.email,
      displayName: m.displayName,
      paused: m.paused,
      detached: m.detached,
      connected: m.connected,
      health: m.health,
      lastSendError: m.lastSendError,
      lastSendAt: m.lastSendAt,
      lastTestOk: m.lastTestOk,
      lastTestAt: m.lastTestAt,
      lastTestError: m.lastTestError,
      effectiveMaxPerDay: m.effectiveMaxPerDay,
      trackingDomain: m.trackingDomain,
      trackingDomainStatus: m.trackingDomain && !m.detached ? (probes.get(m.trackingDomain.toLowerCase()) ?? 'error') : null,
      beaconConnected: m.beaconConnected,
      beaconBaseUrl: m.beaconBaseUrl,
      ...(beacons.fields.get(m.id) ?? {
        beaconStatus: null,
        beaconRegistrationExpected: null,
        beaconRegistrationActual: null,
        beaconRegistrationOk: null,
        beaconRegistrationNote: null,
        beaconRegistrationRepaired: false,
      }),
    })),
    uniboxSync: unibox,
    aiFeatures,
    emailVerification,
    flags: { testMode: testMode === true, mode: env.MAILCRM_MODE, testTo: env.MAILCRM_TEST_TO },
    beaconReconciliation: { repairedMailboxIds: beacons.repaired },
  };
}

let cached: { payload: HealthPayload; expires: number } | null = null;
let inflight: Promise<HealthPayload> | null = null;

/** The snapshot, cached for 15 s (Quickly's TTL); `refresh` skips the cache. Concurrent callers share one build. */
export async function systemHealth(refresh = false): Promise<HealthPayload> {
  if (!refresh && cached && Date.now() < cached.expires) return cached.payload;
  if (inflight) return inflight;
  inflight = buildHealth()
    .then((payload) => {
      cached = { payload, expires: Date.now() + HEALTH_CACHE_SECONDS * 1000 };
      return payload;
    })
    .catch((err) => {
      logger.error({ err }, 'mailcrm: health snapshot failed');
      throw err;
    })
    .finally(() => {
      inflight = null;
    });
  return inflight;
}

/** After a change the Health page must show at once (Quickly cleared it on a queue-mode switch). */
export function clearHealthCache(): void {
  cached = null;
}
