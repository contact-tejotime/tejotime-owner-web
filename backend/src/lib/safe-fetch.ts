import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';

/**
 * A GET for a URL an admin typed in — i.e. attacker-influenced input — so it is an SSRF surface.
 * Nothing else in the backend fetches a caller-supplied URL (every other `fetch` goes to a fixed
 * provider host), so this guard is new and is the part of "autofill from a link" that must be right.
 *
 * What it enforces, and why each one is here:
 *  - http/https only, no embedded credentials, ports 80/443 only — stops `file:`/`gopher:` and
 *    port-scanning internal services by URL.
 *  - Every resolved address is checked against private / loopback / link-local / metadata ranges.
 *    The check runs INSIDE the socket's `lookup`, so the address that was validated is the address
 *    that is connected to. Resolving first and then handing the hostname to `fetch` would let a
 *    DNS-rebinding host answer "public" to the check and "127.0.0.1" to the connection.
 *  - IP-literal hosts never reach `lookup` (Node skips DNS for them), so they are checked up front.
 *    `new URL()` has already normalised `2130706433` / `0x7f.1` style tricks to dotted form by then.
 *  - Redirects are followed by hand (max 3) and every hop goes back through all of the above, so a
 *    public page cannot 302 the server onto an internal address.
 *  - Hard caps on time (10s total) and size (1.5 MB), text-ish content types only, and
 *    `accept-encoding: identity` so a compression bomb cannot expand past the cap.
 */
export type SafeFetchErrorCode =
  | 'BAD_URL'
  | 'BLOCKED'
  | 'TIMEOUT'
  | 'TOO_LARGE'
  | 'BAD_TYPE'
  | 'HTTP_ERROR'
  | 'NETWORK'
  | 'TOO_MANY_REDIRECTS';

export class SafeFetchError extends Error {
  constructor(
    readonly code: SafeFetchErrorCode,
    message: string,
    /**
     * The system error behind a NETWORK failure of `safePost` / `safeGet` (ENOTFOUND, ECONNREFUSED,
     * CERT_HAS_EXPIRED, …), for a caller that explains it to the admin who typed the address. The
     * message itself stays generic.
     */
    readonly reason?: string,
  ) {
    super(message);
    this.name = 'SafeFetchError';
  }
}

/**
 * Duplication-proof check. A plain `instanceof SafeFetchError` can fail when this module is realised
 * more than once in the same process (it happens under some test runners/bundlers), silently turning
 * a precise guard error into a generic one. The `name`/`code` fallback keeps the mapping correct even
 * then — callers map `err.code` to a readable HTTP error, so the identity of the class must not matter.
 */
export function isSafeFetchError(e: unknown): e is SafeFetchError {
  return (
    e instanceof SafeFetchError ||
    (typeof e === 'object' && e !== null && (e as { name?: unknown }).name === 'SafeFetchError' && typeof (e as { code?: unknown }).code === 'string')
  );
}

export const SAFE_FETCH_MAX_BYTES = 1_500_000;
export const SAFE_FETCH_TIMEOUT_MS = 10_000;
const MAX_REDIRECTS = 3;
const ACCEPTED_TYPES = ['text/html', 'application/xhtml+xml', 'text/plain', 'application/ld+json'];

// ---------------------------------------------------------------------------
// IP classification
// ---------------------------------------------------------------------------

function v4ToInt(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const b = Number(p);
    if (b > 255) return null;
    n = n * 256 + b;
  }
  return n;
}

/** [network, prefix length] pairs that are never a legitimate public website. */
const BLOCKED_V4: Array<[string, number]> = [
  ['0.0.0.0', 8], // "this network"
  ['10.0.0.0', 8],
  ['100.64.0.0', 10], // carrier-grade NAT
  ['127.0.0.0', 8],
  ['169.254.0.0', 16], // link-local, incl. the 169.254.169.254 cloud metadata endpoint
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved + broadcast
];

function isBlockedV4(ip: string): boolean {
  const n = v4ToInt(ip);
  if (n === null) return true; // unparseable ⇒ never trust it
  return BLOCKED_V4.some(([base, bits]) => {
    const b = v4ToInt(base)!;
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    return ((n & mask) >>> 0) === ((b & mask) >>> 0);
  });
}

/** Expand any IPv6 text form (incl. `::` and a trailing dotted quad) to eight 16-bit groups. */
function expandV6(ip: string): number[] | null {
  let s = ip.toLowerCase();
  const zone = s.indexOf('%');
  if (zone !== -1) s = s.slice(0, zone);

  // A trailing dotted quad (`::ffff:1.2.3.4`) is two groups.
  const lastColon = s.lastIndexOf(':');
  const tail = s.slice(lastColon + 1);
  if (tail.includes('.')) {
    const n = v4ToInt(tail);
    if (n === null) return null;
    s = `${s.slice(0, lastColon + 1)}${((n >>> 16) & 0xffff).toString(16)}:${(n & 0xffff).toString(16)}`;
  }

  const halves = s.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - head.length - rest.length;
  if (halves.length === 1 ? head.length !== 8 : missing < 1) return null;
  const groups = [...head, ...Array(halves.length === 2 ? missing : 0).fill('0'), ...rest];
  if (groups.length !== 8) return null;
  const out = groups.map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN));
  return out.some(Number.isNaN) ? null : out;
}

function isBlockedV6(ip: string): boolean {
  const g = expandV6(ip);
  if (!g) return true;
  const allZeroTo = (n: number) => g.slice(0, n).every((x) => x === 0);

  if (allZeroTo(7) && (g[7] === 0 || g[7] === 1)) return true; // :: and ::1
  // IPv4-mapped (::ffff:a.b.c.d) and the deprecated IPv4-compatible (::a.b.c.d): judge the v4.
  if (allZeroTo(5) && (g[5] === 0xffff || g[5] === 0)) {
    return isBlockedV4(`${g[6]! >>> 8}.${g[6]! & 255}.${g[7]! >>> 8}.${g[7]! & 255}`);
  }
  if ((g[0]! & 0xfe00) === 0xfc00) return true; // fc00::/7 unique-local
  if ((g[0]! & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((g[0]! & 0xffc0) === 0xfec0) return true; // fec0::/10 site-local (deprecated)
  if ((g[0]! & 0xff00) === 0xff00) return true; // ff00::/8 multicast
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true; // documentation
  if (g[0] === 0x2002) return true; // 6to4 embeds an arbitrary v4 — not worth judging
  if (g[0] === 0x0064 && g[1] === 0xff9b) return true; // NAT64 embeds an arbitrary v4
  return false;
}

/** True for any address the server must never connect to on an admin's say-so. */
export function isBlockedIp(ip: string): boolean {
  const bare = ip.startsWith('[') && ip.endsWith(']') ? ip.slice(1, -1) : ip;
  if (net.isIPv4(bare)) return isBlockedV4(bare);
  if (net.isIPv6(bare)) return isBlockedV6(bare);
  return true;
}

// ---------------------------------------------------------------------------
// The fetch
// ---------------------------------------------------------------------------

export interface ResolvedAddress {
  address: string;
  family: number;
}
export type ResolveFn = (hostname: string) => Promise<ResolvedAddress[]>;

export interface SafeFetchOptions {
  maxBytes?: number;
  timeoutMs?: number;
  /** Injectable so tests need no network. */
  resolve?: ResolveFn;
  /** Tests only — routes never pass these. They exist so a loopback fixture server is reachable. */
  isBlocked?: (ip: string) => boolean;
  allowedPorts?: number[];
  /**
   * Content-type substrings the response must match (checked against a lower-cased `content-type`).
   * Defaults to the text/HTML set so `safeFetchText` is unchanged; `safeFetchBuffer` passes image
   * types. An empty 2xx `content-type` is allowed through either way (some servers omit it).
   */
  accept?: string[];
}

export interface SafeFetchResult {
  /** After redirects — this, not the URL the admin typed, is the page that was read. */
  finalUrl: string;
  contentType: string;
  body: string;
}

export interface SafeFetchRawResult {
  finalUrl: string;
  contentType: string;
  body: Buffer;
}

const defaultResolve: ResolveFn = async (hostname) =>
  dns.promises.lookup(hostname, { all: true, verbatim: true });

/** Parse + statically validate. Throws SafeFetchError('BAD_URL' | 'BLOCKED'). */
export function parseTarget(raw: string, opts: Pick<SafeFetchOptions, 'isBlocked' | 'allowedPorts'> = {}): URL {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new SafeFetchError('BAD_URL', 'That does not look like a valid link');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new SafeFetchError('BAD_URL', 'Only http and https links are supported');
  }
  if (url.username || url.password) throw new SafeFetchError('BAD_URL', 'Links with a username or password are not supported');
  const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
  if (!(opts.allowedPorts ?? [80, 443]).includes(port)) {
    throw new SafeFetchError('BLOCKED', 'That link points somewhere we cannot read');
  }
  const host = url.hostname.startsWith('[') ? url.hostname.slice(1, -1) : url.hostname;
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal') || host.endsWith('.local')) {
    throw new SafeFetchError('BLOCKED', 'That link points somewhere we cannot read');
  }
  if (net.isIP(host) && (opts.isBlocked ?? isBlockedIp)(host)) {
    throw new SafeFetchError('BLOCKED', 'That link points somewhere we cannot read');
  }
  return url;
}

function charsetOf(contentType: string): string {
  const m = /charset=["']?([\w-]+)/i.exec(contentType);
  return m ? m[1]!.toLowerCase() : 'utf-8';
}

function decode(buf: Buffer, contentType: string): string {
  try {
    return new TextDecoder(charsetOf(contentType)).decode(buf);
  } catch {
    return new TextDecoder('utf-8').decode(buf);
  }
}

interface Hop {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

/**
 * The socket's DNS lookup with the address check inside it, so the address that was checked is the
 * address that is connected to (see the note at the top).
 */
function guardedLookup(resolve: ResolveFn, isBlocked: (ip: string) => boolean) {
  return (hostname: string, options: any, cb: (...a: any[]) => void) => {
    resolve(hostname).then(
      (addrs) => {
        if (!addrs.length || addrs.some((a) => isBlocked(a.address))) {
          return cb(new SafeFetchError('BLOCKED', 'That link points somewhere we cannot read'));
        }
        if (options?.all) cb(null, addrs);
        else cb(null, addrs[0]!.address, addrs[0]!.family);
      },
      (err) => cb(err),
    );
  };
}

function requestOnce(url: URL, opts: Required<Pick<SafeFetchOptions, 'maxBytes' | 'resolve' | 'isBlocked' | 'accept'>>, deadline: number): Promise<Hop> {
  return new Promise<Hop>((resolve, reject) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return reject(new SafeFetchError('TIMEOUT', 'The site took too long to respond'));

    const lookup = guardedLookup(opts.resolve, opts.isBlocked);

    const lib = url.protocol === 'https:' ? https : http;
    const req = lib.request(
      url,
      {
        method: 'GET',
        lookup: lookup as any,
        headers: {
          accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5',
          'accept-encoding': 'identity',
          'accept-language': 'en',
          'user-agent': 'Mozilla/5.0 (compatible; TejoTimeBot/1.0; +https://tejotime.com)',
        },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        // A redirect carries no page we want — don't read its body.
        if (status >= 300 && status < 400) {
          res.resume();
          clearTimeout(timer);
          return resolve({ status, headers: res.headers, body: Buffer.alloc(0) });
        }
        const type = String(res.headers['content-type'] ?? '').toLowerCase();
        if (status >= 200 && status < 300 && type && !opts.accept.some((t) => type.includes(t))) {
          res.destroy();
          clearTimeout(timer);
          return reject(new SafeFetchError('BAD_TYPE', 'That link is not the expected type'));
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (c: Buffer) => {
          size += c.length;
          if (size > opts.maxBytes) {
            res.destroy();
            clearTimeout(timer);
            return reject(new SafeFetchError('TOO_LARGE', 'That page is too large to read'));
          }
          chunks.push(c);
        });
        res.on('end', () => {
          clearTimeout(timer);
          resolve({ status, headers: res.headers, body: Buffer.concat(chunks) });
        });
        res.on('error', (err) => {
          clearTimeout(timer);
          reject(err instanceof SafeFetchError ? err : new SafeFetchError('NETWORK', 'Could not read that page'));
        });
      },
    );
    // One timer covers connect + headers + body, so a slow-drip server cannot hold the request open.
    const timer = setTimeout(() => {
      req.destroy();
      reject(new SafeFetchError('TIMEOUT', 'The site took too long to respond'));
    }, remaining);
    req.on('error', (err: any) => {
      clearTimeout(timer);
      // The lookup's own BLOCKED error surfaces here; keep its code, hide everything else.
      reject(err instanceof SafeFetchError ? err : new SafeFetchError('NETWORK', 'Could not reach that site'));
    });
    req.end();
  });
}

/**
 * The shared SSRF-guarded GET: parse + validate, follow up to MAX_REDIRECTS redirects re-validating
 * every hop, and return the raw bytes. `safeFetchText` (text/HTML, decoded) and `safeFetchBuffer`
 * (images, raw) are thin wrappers over it, so both get identical SSRF guarantees.
 */
async function safeFetchRaw(rawUrl: string, options: SafeFetchOptions): Promise<SafeFetchRawResult> {
  const opts = {
    maxBytes: options.maxBytes ?? SAFE_FETCH_MAX_BYTES,
    resolve: options.resolve ?? defaultResolve,
    isBlocked: options.isBlocked ?? isBlockedIp,
    accept: options.accept ?? ACCEPTED_TYPES,
  };
  const deadline = Date.now() + (options.timeoutMs ?? SAFE_FETCH_TIMEOUT_MS);
  const targetOpts = { isBlocked: opts.isBlocked, allowedPorts: options.allowedPorts };

  let url = parseTarget(rawUrl, targetOpts);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const res = await requestOnce(url, opts, deadline);
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.location;
      if (!location) throw new SafeFetchError('HTTP_ERROR', 'That link redirected without saying where');
      let next: string;
      try {
        next = new URL(location, url).toString();
      } catch {
        throw new SafeFetchError('BAD_URL', 'That link redirected to an invalid address');
      }
      url = parseTarget(next, targetOpts);
      continue;
    }
    if (res.status < 200 || res.status >= 300) {
      throw new SafeFetchError('HTTP_ERROR', `The site answered with an error (${res.status})`);
    }
    const contentType = String(res.headers['content-type'] ?? 'text/html');
    return { finalUrl: url.toString(), contentType, body: res.body };
  }
  throw new SafeFetchError('TOO_MANY_REDIRECTS', 'That link redirected too many times');
}

export async function safeFetchText(rawUrl: string, options: SafeFetchOptions = {}): Promise<SafeFetchResult> {
  const { finalUrl, contentType, body } = await safeFetchRaw(rawUrl, options);
  return { finalUrl, contentType, body: decode(body, contentType) };
}

/** Image types `safeFetchBuffer` accepts by default — matches the upload sign route (jpeg/png/webp). */
export const IMAGE_FETCH_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const;

/**
 * Fetch binary bytes (an image) through the same SSRF guard. Used to copy a Google Places photo (or
 * a business website's logo) into our own bucket — the download is attacker-influenceable (the photo
 * media endpoint 302s to googleusercontent, a website logo URL is semi-arbitrary), so every hop is
 * re-validated exactly as for a page read. Caps at 5 MB by default, matching MAX_IMAGE_BYTES.
 */
export async function safeFetchBuffer(rawUrl: string, options: SafeFetchOptions = {}): Promise<SafeFetchRawResult> {
  return safeFetchRaw(rawUrl, {
    ...options,
    maxBytes: options.maxBytes ?? 5_000_000,
    accept: options.accept ?? [...IMAGE_FETCH_TYPES],
  });
}

// ---------------------------------------------------------------------------
// POST and GET without redirects (MailCRM's pre-send hook, webhooks, custom email verification)
// ---------------------------------------------------------------------------

export interface SafePostOptions {
  headers?: Record<string, string>;
  timeoutMs?: number;
  maxBytes?: number;
  /**
   * Plain http (or https) to this machine — localhost, 127.0.0.1, ::1 — on any port, for a hook
   * running next to the API. The connection is then allowed ONLY to loopback addresses.
   */
  allowLoopback?: boolean;
  /** Injectable so tests need no network. */
  resolve?: ResolveFn;
  /** Tests only. */
  isBlocked?: (ip: string) => boolean;
}

export interface SafePostResult {
  status: number;
  contentType: string;
  body: Buffer;
}

/**
 * A request body too big to hold in memory (a MailCRM backup file posted to a webhook): its exact
 * length, and a function that opens it as a fresh stream. The stream is opened only once the address
 * checks have passed.
 */
export interface StreamPayload {
  length: number;
  open: () => NodeJS.ReadableStream;
}

const isStreamPayload = (p: unknown): p is StreamPayload =>
  typeof p === 'object' && p !== null && !Buffer.isBuffer(p) && typeof (p as StreamPayload).open === 'function';

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);
const isLoopbackIp = (ip: string) => ip === '::1' || /^127\./.test(ip) || /^::ffff:127\./i.test(ip);

/**
 * One POST to a URL an admin configured, through the same address checks as the GET. Redirects are
 * NOT followed (a 3xx comes back as its status): a hook or webhook answers where it was configured
 * or not at all. Any port is allowed, since the address checks are what keep internal services out.
 * Never resolves with a body over `maxBytes` (64 KB by default).
 */
export async function safePost(
  rawUrl: string,
  payload: string | Buffer | StreamPayload,
  options: SafePostOptions = {},
): Promise<SafePostResult> {
  return guardedRequest('POST', rawUrl, payload, options);
}

/** The same request as `safePost` as a GET with no body (a custom verification API answers GETs). */
export async function safeGet(rawUrl: string, options: SafePostOptions = {}): Promise<SafePostResult> {
  return guardedRequest('GET', rawUrl, null, options);
}

async function guardedRequest(
  method: 'GET' | 'POST',
  rawUrl: string,
  payload: string | Buffer | StreamPayload | null,
  options: SafePostOptions,
): Promise<SafePostResult> {
  let url: URL;
  try {
    url = new URL(rawUrl.trim());
  } catch {
    throw new SafeFetchError('BAD_URL', 'That does not look like a valid link');
  }
  const host = url.hostname.startsWith('[') ? url.hostname.slice(1, -1) : url.hostname;
  const loopback = options.allowLoopback === true && LOOPBACK_HOSTS.has(host.toLowerCase());
  const isBlocked = loopback ? (ip: string) => !isLoopbackIp(ip) : (options.isBlocked ?? isBlockedIp);
  if (loopback) {
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new SafeFetchError('BAD_URL', 'Only http and https links are supported');
    if (url.username || url.password) throw new SafeFetchError('BAD_URL', 'Links with a username or password are not supported');
  } else {
    const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
    url = parseTarget(rawUrl, { isBlocked, allowedPorts: [port] });
  }
  const maxBytes = options.maxBytes ?? 64_000;
  const timeoutMs = options.timeoutMs ?? SAFE_FETCH_TIMEOUT_MS;
  const streamed = isStreamPayload(payload) ? payload : null;
  const body = payload === null || streamed ? null : typeof payload === 'string' ? Buffer.from(payload, 'utf8') : (payload as Buffer);
  const length = streamed ? streamed.length : body ? body.length : null;
  const lookup = guardedLookup(options.resolve ?? defaultResolve, isBlocked);

  return new Promise<SafePostResult>((resolve, reject) => {
    const lib = url.protocol === 'https:' ? https : http;
    const req = lib.request(
      url,
      {
        method,
        lookup: lookup as any,
        headers: { 'accept-encoding': 'identity', ...options.headers, ...(length !== null ? { 'content-length': String(length) } : {}) },
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (c: Buffer) => {
          size += c.length;
          if (size > maxBytes) {
            res.destroy();
            clearTimeout(timer);
            return reject(new SafeFetchError('TOO_LARGE', 'The answer was too large'));
          }
          chunks.push(c);
        });
        res.on('end', () => {
          clearTimeout(timer);
          resolve({ status: res.statusCode ?? 0, contentType: String(res.headers['content-type'] ?? ''), body: Buffer.concat(chunks) });
        });
        res.on('error', (err) => {
          clearTimeout(timer);
          reject(err instanceof SafeFetchError ? err : new SafeFetchError('NETWORK', 'The connection broke'));
        });
      },
    );
    const timer = setTimeout(() => {
      req.destroy();
      reject(new SafeFetchError('TIMEOUT', 'No answer in time'));
    }, timeoutMs);
    req.on('error', (err: any) => {
      clearTimeout(timer);
      reject(
        err instanceof SafeFetchError
          ? err
          : new SafeFetchError('NETWORK', 'Could not reach that address', typeof err?.code === 'string' ? err.code : undefined),
      );
    });
    if (streamed) {
      const source = streamed.open();
      source.on('error', () => {
        clearTimeout(timer);
        req.destroy();
        reject(new SafeFetchError('NETWORK', 'The file could not be read'));
      });
      source.pipe(req);
    } else if (body) req.end(body);
    else req.end();
  });
}
