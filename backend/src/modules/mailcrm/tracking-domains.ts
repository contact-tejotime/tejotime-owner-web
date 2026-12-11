import net from 'node:net';
import type { RequestHandler } from 'express';
import { exec, many, one } from '../../db/pool';
import { Errors } from '../../domain/errors';
import { env } from '../../config/env';
import { safeGet } from '../../lib/safe-fetch';
import { cnameTarget, PUBLIC_PREFIX, publicBaseUrl } from './config';
import { describeNetworkError } from './beacon';
import { checkTargetAtSave, hostOf, LOOPBACK_HOSTS } from './outbound';

/**
 * A mailbox's own tracking hostname, the "DNS setup" option (docs/mailcrm.md §Tracking domains and
 * Beacon): a CNAME from track.yourbrand.com to this API's host, which then serves the tracking
 * routes on that name. The panel's Verify button:
 *  1. registers the hostname as pending for 24 hours, so a reverse proxy issuing certificates on
 *     demand (Caddy's on_demand_tls, asking `/public/mailcrm/tls-ask`) gets a yes before the mailbox
 *     is even saved;
 *  2. fetches `https://<hostname>/api/v1/public/mailcrm/tracking-probe` from here, five times eight
 *     seconds apart while the certificate is issued.
 * Quickly kept the pending list in memory (lost on a restart, one process only); it is a table here.
 * Quickly's probe also retried with certificate checks off; this one does not, since a link a
 * browser would refuse is not a working tracking domain.
 */

const PENDING_HOURS = 24;

/** Quickly's _normalise_tracking_domain, plus a trailing dot; the panel sends what the owner typed. */
function cleanDomain(raw: string): string {
  let d = raw.trim().toLowerCase();
  for (const p of ['https://', 'http://']) if (d.startsWith(p)) d = d.slice(p.length);
  d = d.split('/')[0]!.split('?')[0]!.split('#')[0]!;
  return d.replace(/\.+$/, '');
}

/** Hostname rules shared by the pending list, the verify check and the mailbox save. Returns the problem, or null. */
export function domainProblem(domain: string): string | null {
  if (!domain) return 'Enter a hostname such as track.yourdomain.com';
  if (net.isIP(domain) || /^\[.*\]$/.test(domain)) return 'IP addresses are not allowed: use a hostname';
  if (domain.includes(':')) return 'Leave out the port: tracking links always use HTTPS on port 443';
  if (!domain.includes('.')) return 'Enter a hostname such as track.yourdomain.com';
  if (domain.length > 253 || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(domain)) {
    return 'That is not a valid hostname';
  }
  return null;
}

/** POST settings/register-tracking-domain-pending: allowed a certificate for 24 h. */
export async function registerPendingDomain(raw: string): Promise<{ ok: true; domain: string }> {
  const domain = cleanDomain(raw);
  const problem = domainProblem(domain);
  if (problem) throw Errors.validation(problem);
  await exec(
    `insert into mailcrm_tracking_domain_pending (domain, expires_at) values ($1, now() + make_interval(hours => $2))
     on conflict (domain) do update set expires_at = excluded.expires_at`,
    [domain, PENDING_HOURS],
  );
  await exec('delete from mailcrm_tracking_domain_pending where expires_at <= now()');
  return { ok: true, domain };
}

/** For `tls-ask`: a saved tracking domain, or one being verified. */
export async function isTrackingHostname(domain: string): Promise<boolean> {
  const saved = await one('select 1 from mailcrm_mailbox where lower(tracking_domain) = $1 limit 1', [domain]);
  if (saved) return true;
  const pending = await one('select 1 from mailcrm_tracking_domain_pending where domain = $1 and expires_at > now()', [domain]);
  return !!pending;
}

export type VerifyResult = { ok: true } | { ok: false; error: string };

/**
 * GET settings/verify-tracking-domain?domain= (Quickly's verify_tracking_domain): is the hostname
 * this API, over HTTPS? Answers `{ok: false, error}` for every failure rather than an HTTP error, so
 * the panel's retry loop can show the reason of the last try.
 */
export async function verifyTrackingDomain(raw: string): Promise<VerifyResult> {
  const domain = cleanDomain(raw);
  const problem = domainProblem(domain);
  if (problem) return { ok: false, error: problem };
  const target = `https://${domain}${PUBLIC_PREFIX}/tracking-probe`;
  // The owner typed this name: a CNAME aimed at a private address must not become a probe of it.
  const blocked = await checkTargetAtSave(target, { allowLoopback: false });
  if (blocked) return { ok: false, error: `That domain is not allowed: ${blocked}` };
  try {
    const res = await safeGet(target, { timeoutMs: 30_000, maxBytes: 4096, headers: { accept: 'application/json' } });
    if (res.status !== 200) {
      return {
        ok: false,
        error:
          res.status >= 300 && res.status < 400
            ? `The domain redirects (HTTP ${res.status}) instead of reaching this server: point its CNAME at ${cnameTarget()}`
            : `The probe answered HTTP ${res.status}: the domain reaches a server, but not this one`,
      };
    }
    try {
      const data = JSON.parse(res.body.toString('utf8')) as { ok?: unknown };
      if (data?.ok === true) return { ok: true };
    } catch {
      /* fall through */
    }
    return { ok: false, error: 'The domain answered, but not with this server’s tracking check' };
  } catch (err) {
    return { ok: false, error: `Could not reach https://${domain}: ${describeNetworkError(err)}` };
  }
}

export interface ServerInfo {
  version: string;
  /** This API's public address (MAILCRM_PUBLIC_BASE_URL, else APP_BASE_URL). */
  baseUrl: string;
  /** Where links go for a mailbox with no tracking domain or Beacon. */
  trackingBaseUrl: string;
  /** The hostname a tracking domain's CNAME points at. */
  cnameTarget: string;
  /** Whether "DNS setup" is offered (MAILCRM_TRACKING_CNAME_UI). */
  customTrackingCnameUiEnabled: boolean;
  /** Where a reverse proxy issuing certificates on demand asks about a hostname. */
  tlsAskUrl: string;
  /** MAILCRM_MODE: the panel shows the development-only Beacon link count. */
  mode: 'production' | 'development';
}

/** GET settings/server-info (Quickly's server-info); the caller supplies the version. */
export function serverInfo(version: string): ServerInfo {
  const base = publicBaseUrl();
  return {
    version,
    mode: env.MAILCRM_MODE,
    baseUrl: base,
    trackingBaseUrl: `${base}${PUBLIC_PREFIX}`,
    cnameTarget: cnameTarget(),
    customTrackingCnameUiEnabled: env.MAILCRM_TRACKING_CNAME_UI,
    tlsAskUrl: `${base}${PUBLIC_PREFIX}/tls-ask`,
  };
}

/** The hostnames saved as tracking domains (the tracking-host guard's list). */
export async function savedTrackingDomains(): Promise<string[]> {
  const rows = await many<{ d: string }>(
    `select distinct lower(tracking_domain) as d from mailcrm_mailbox where tracking_domain is not null and tracking_domain <> ''`,
  );
  return rows.map((r) => r.d);
}

// ---- Tracking hostnames answer tracking links only ----

const escapeRe = (s: string) => s.replace(/[.*+?^$()|[\]\\{}]/g, '\\$&');
const TRACKING_PATH = new RegExp('^' + escapeRe(PUBLIC_PREFIX) + '/(?:[ocu]/[^/]+|tracking-probe)/?$');
const HOSTS_TTL_MS = 60_000;
let hostsCache: { hosts: Set<string>; expires: number } | null = null;

async function trackingHosts(): Promise<Set<string>> {
  if (hostsCache && Date.now() < hostsCache.expires) return hostsCache.hosts;
  const hosts = new Set(await savedTrackingDomains());
  hostsCache = { hosts, expires: Date.now() + HOSTS_TTL_MS };
  return hosts;
}

/** After a mailbox's tracking domain changes (or a Beacon connect clears it). */
export function clearTrackingHostCache(): void {
  hostsCache = null;
}

/**
 * Quickly's custom-domain guard: a request on a mailbox's tracking hostname (a CNAME to this API)
 * that is not a tracking link gets a deliberately vague answer, so a lead who opens
 * https://track.yourbrand.com/ cannot tell what is behind it. The API's own hostnames are never
 * guarded, so a tracking domain typed as the API's own name cannot lock the API out.
 */
export const trackingHostGuard: RequestHandler = (req, res, next) => {
  const host = (req.hostname ?? '').toLowerCase();
  if (!host || LOOPBACK_HOSTS.has(host) || net.isIP(host) || host === hostOf(env.APP_BASE_URL) || host === hostOf(publicBaseUrl())) {
    return next();
  }
  trackingHosts().then(
    (hosts) => {
      if (!hosts.has(host) || TRACKING_PATH.test(req.path)) return next();
      res.status(200).json({ ts: null, ref: 0 });
    },
    () => next(),
  );
};
