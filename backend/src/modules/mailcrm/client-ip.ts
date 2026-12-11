import net from 'node:net';
import type { Request } from 'express';
import { env } from '../../config/env';
import { logger } from '../../config/logger';
import { normalizeIp } from './outbound';

/**
 * The address of whoever opened a tracking link, clicked one, unsubscribed or called another public
 * MailCRM route: what opens and clicks record, what known IPs are compared with, and what the
 * per-address rate limits count (Quickly's app/client_ip.py; docs/mailcrm.md §Addresses behind proxies).
 *
 * MAILCRM_TRUSTED_PROXIES blank (the default): the address the rest of the API uses, Express's
 * `req.ip` under `trust proxy 1` (app.ts), which is what the one proxy in front of the API saw.
 *
 * MAILCRM_TRUSTED_PROXIES set (IPs and CIDRs, comma-separated): a proxy header is believed only when
 * the connection itself comes from one of those addresses. Any other caller is known by its own
 * address, so a header it makes up changes nothing. Headers are read in Quickly's order:
 * CF-Connecting-IP, True-Client-IP, X-Forwarded-For, X-Real-IP, then Forwarded (RFC 7239).
 * X-Forwarded-For and Forwarded list every hop, and their left end is whatever the client wrote, so
 * they are read from the right, past the listed proxies (Quickly took the leftmost entry). An entry
 * that is not an IP or CIDR is ignored, so a list with none trusts no proxy.
 */

/** One address as a proxy writes it: quotes, brackets and a port may surround it (`"[2001:db8::1]:443"`, `192.0.2.10:443`). */
export function headerIp(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let v = raw.trim();
  if (v.length > 1 && v.startsWith('"') && v.endsWith('"')) v = v.slice(1, -1).trim();
  const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(v);
  if (bracketed) v = bracketed[1]!;
  else {
    const withPort = /^(\d{1,3}(?:\.\d{1,3}){3}):\d+$/.exec(v);
    if (withPort) v = withPort[1]!;
  }
  return normalizeIp(v);
}

const familyOf = (ip: string): 'ipv4' | 'ipv6' => (net.isIP(ip) === 4 ? 'ipv4' : 'ipv6');

/** MAILCRM_TRUSTED_PROXIES as a lookup list, or null when it is blank (MailCRM then uses `req.ip`). */
export function parseTrustedProxies(raw: string | null | undefined): { list: net.BlockList; ignored: string[] } | null {
  if (!raw || !raw.trim()) return null;
  const list = new net.BlockList();
  const ignored: string[] = [];
  for (const part of raw.split(',')) {
    const entry = part.trim();
    if (!entry) continue;
    const [addr, bits, extra] = entry.split('/');
    const ip = normalizeIp(addr);
    const max = ip && familyOf(ip) === 'ipv4' ? 32 : 128;
    if (!ip || extra !== undefined || (bits !== undefined && (!/^\d{1,3}$/.test(bits) || Number(bits) > max))) {
      ignored.push(entry);
    } else if (bits === undefined) {
      list.addAddress(ip, familyOf(ip));
    } else {
      list.addSubnet(ip, Number(bits), familyOf(ip));
    }
  }
  return { list, ignored };
}

let cache: { raw: string | undefined; list: net.BlockList | null } | null = null;

function configured(): net.BlockList | null {
  const raw = env.MAILCRM_TRUSTED_PROXIES;
  if (cache && cache.raw === raw) return cache.list;
  const parsed = parseTrustedProxies(raw);
  if (parsed?.ignored.length) {
    logger.warn({ ignored: parsed.ignored }, 'MAILCRM_TRUSTED_PROXIES: entries that are not an IP or CIDR are ignored');
  }
  cache = { raw, list: parsed?.list ?? null };
  return cache.list;
}

const listed = (list: net.BlockList, ip: string) => list.check(ip, familyOf(ip));

/** A chain of hops read from the right: the first address that is not a listed proxy; the leftmost when all are. */
function pastTheProxies(list: net.BlockList, chain: (string | null)[]): string | null {
  const ips = chain.filter((ip): ip is string => ip !== null);
  for (let i = ips.length - 1; i >= 0; i--) if (!listed(list, ips[i]!)) return ips[i]!;
  return ips[0] ?? null;
}

const FORWARDED_FOR = /(?:^|[;,])\s*for=\s*(?:"([^"]*)"|([^;,\s]+))/gi;

/** The `for=` addresses of a Forwarded header, nearest hop last; `for=unknown` and `_hidden` names are not addresses. */
function forwardedFor(value: string | undefined): (string | null)[] {
  if (!value) return [];
  return [...value.matchAll(FORWARDED_FOR)].map((m) => headerIp(m[1] ?? m[2]));
}

/** The client address of `req`, given the trusted proxies (null: the app's `req.ip`). Exported for tests. */
export function clientIpWith(req: Request, proxies: net.BlockList | null): string | null {
  if (!proxies) return normalizeIp(req.ip);
  const peer = normalizeIp(req.socket?.remoteAddress);
  if (!peer || !listed(proxies, peer)) return peer;
  return (
    headerIp(req.get('cf-connecting-ip')) ??
    headerIp(req.get('true-client-ip')) ??
    pastTheProxies(proxies, (req.get('x-forwarded-for') ?? '').split(',').map(headerIp)) ??
    headerIp(req.get('x-real-ip')) ??
    pastTheProxies(proxies, forwardedFor(req.get('forwarded'))) ??
    peer
  );
}

export function mailcrmClientIp(req: Request): string | null {
  return clientIpWith(req, configured());
}
