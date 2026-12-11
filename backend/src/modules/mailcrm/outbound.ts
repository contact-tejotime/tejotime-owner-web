import dns from 'node:dns';
import net from 'node:net';
import { isBlockedIp, isSafeFetchError, parseTarget } from '../../lib/safe-fetch';

/**
 * URLs the owner types in for MailCRM to call: the pre-send hook, webhooks and a custom email
 * verification API. The request itself goes through `safePost` / `safeGet`, which check every
 * address they connect to; this is the check when the URL is SAVED.
 */

export const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);

export function hostOf(url: string): string {
  try {
    const h = new URL(url).hostname.toLowerCase();
    return h.startsWith('[') ? h.slice(1, -1) : h;
  } catch {
    return '';
  }
}

export const isLoopbackUrl = (url: string): boolean => LOOPBACK_HOSTS.has(hostOf(url));

/**
 * The address check at save time. Lenient about DNS, as Quickly: a name that does not resolve yet
 * is accepted (the strict check runs on every request); one that resolves somewhere private is not.
 * Loopback passes only when the caller allows it (the hook always; webhooks and verification in
 * development mode). Returns the problem, or null.
 */
export async function checkTargetAtSave(url: string, opts: { allowLoopback: boolean }): Promise<string | null> {
  const host = hostOf(url);
  if (LOOPBACK_HOSTS.has(host)) return opts.allowLoopback ? null : 'that address is private or not allowed';
  try {
    const u = new URL(url);
    parseTarget(url, { allowedPorts: [Number(u.port || (u.protocol === 'https:' ? 443 : 80))] });
  } catch (err) {
    return isSafeFetchError(err) ? 'that address is private or not allowed' : 'that does not look like a valid link';
  }
  try {
    const addrs = await dns.promises.lookup(host, { all: true, verbatim: true });
    if (addrs.some((a) => isBlockedIp(a.address))) return 'that address is private or not allowed';
  } catch {
    // Not resolvable yet: allowed now, refused per request until it resolves somewhere public.
  }
  return null;
}

/**
 * One spelling per address, so a known IP matches its opens: IPv4 written as IPv6
 * (`::ffff:203.0.113.5`, how a dual-stack socket reports it) becomes plain IPv4, and IPv6 is
 * lower-cased. Anything that is not an address is null.
 */
export function normalizeIp(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let ip = raw.trim();
  if (ip.startsWith('[') && ip.includes(']')) ip = ip.slice(1, ip.indexOf(']'));
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  if (mapped) ip = mapped[1]!;
  const kind = net.isIP(ip);
  if (kind === 4) return ip;
  if (kind !== 6) return null;
  // One spelling per address (2001:DB8:0:0::1 is 2001:db8::1), so known IPs, dedupe and rate
  // limits see the same address however a proxy wrote it. A zone id (fe80::1%eth0) stays as written.
  try {
    return new URL(`http://[${ip}]/`).hostname.slice(1, -1);
  } catch {
    return ip.toLowerCase();
  }
}
