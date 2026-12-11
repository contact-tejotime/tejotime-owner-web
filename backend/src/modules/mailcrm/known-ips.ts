import type { Request } from 'express';
import { Errors } from '../../domain/errors';
import { exec, many, one } from '../../db/pool';
import { mailcrmClientIp } from './client-ip';
import { normalizeIp } from './outbound';

/**
 * Known IPs (Quickly's /api/settings/known-ips; docs/mailcrm.md §Tracking): opens and clicks from
 * the owner's own addresses are not counted. The panel registers the owner's address as they use
 * it (the heartbeat), for 7 days from the last visit; addresses added by hand are permanent.
 *
 * The API sits behind the admin panel's server, which calls it on the owner's behalf, so the
 * socket address is the panel's. The panel passes the owner's browser address in
 * `X-MailCRM-Client-IP`. It is taken as given: it only decides which address the owner's own list
 * shows as "you" or registers, which the owner can set by hand anyway. Without it (a script with an
 * API key), the caller's address as client-ip.ts works it out.
 */

export const CLIENT_IP_HEADER = 'x-mailcrm-client-ip';
const EXPIRY_DAYS = 7;

export function clientIp(req: Request): string | null {
  return normalizeIp(req.get(CLIENT_IP_HEADER)) ?? mailcrmClientIp(req);
}

interface KnownIpRow {
  id: string;
  ip_address: string;
  permanent: boolean;
  last_seen_at: Date | null;
  expires_at: Date | null;
}

const iso = (d: Date | null) => (d ? new Date(d).toISOString() : null);

/** The list (expired automatic entries left out) and the caller's address. */
export async function listKnownIps(current: string | null) {
  const rows = await many<KnownIpRow>(
    `select id, ip_address, permanent, last_seen_at, expires_at from mailcrm_known_ip
      where permanent or expires_at is null or expires_at >= now()
      order by last_seen_at desc nulls last`,
  );
  return {
    knownIps: rows.map((r) => ({
      id: r.id,
      ipAddress: r.ip_address,
      permanent: r.permanent,
      isCurrent: r.ip_address === current,
      lastSeenAt: iso(r.last_seen_at),
      expiresAt: iso(r.expires_at),
    })),
    currentIp: current,
  };
}

/** Add, or change an address already on the list (Quickly's upsert). */
export async function addKnownIp(raw: string, permanent: boolean) {
  const ip = normalizeIp(raw);
  if (!ip) throw Errors.validation('Enter a valid IPv4 or IPv6 address', [{ field: 'ipAddress', message: 'not an IP address' }]);
  const row = await one<{ id: string }>(
    `insert into mailcrm_known_ip (ip_address, permanent, expires_at, last_seen_at)
     values ($1, $2, case when $2 then null else now() + make_interval(days => $3) end, now())
     on conflict (ip_address) do update set permanent = excluded.permanent, expires_at = excluded.expires_at, last_seen_at = now()
     returning id`,
    [ip, permanent, EXPIRY_DAYS],
  );
  return { ok: true, id: row!.id };
}

export async function deleteKnownIp(id: string) {
  if (!(await exec('delete from mailcrm_known_ip where id = $1', [id]))) throw Errors.notFound('Known IP not found');
  return { ok: true };
}

/** The caller's address, for another 7 days (a permanent entry stays permanent). */
export async function knownIpHeartbeat(ip: string | null) {
  if (!ip) return { ok: false, error: 'Could not determine IP' };
  const row = await one<{ id: string }>(
    `insert into mailcrm_known_ip (ip_address, permanent, expires_at, last_seen_at)
     values ($1, false, now() + make_interval(days => $2), now())
     on conflict (ip_address) do update set last_seen_at = now(),
       expires_at = case when mailcrm_known_ip.permanent then mailcrm_known_ip.expires_at else excluded.expires_at end
     returning id`,
    [ip, EXPIRY_DAYS],
  );
  return { ok: true, ip, knownIpId: row!.id };
}
