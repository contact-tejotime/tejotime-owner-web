import { createHmac, hkdfSync, randomBytes } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { env } from '../../config/env';
import { exec, many, one } from '../../db/pool';
import { AppError, Errors } from '../../domain/errors';
import { parseCustomerDataKey } from '../../lib/customer-crypto';
import { logger } from '../../config/logger';
import { CLIENT_IP_HEADER } from './known-ips';

/**
 * API keys (Quickly's /api/auth/api-keys; docs/mailcrm.md §API keys): programmatic access to the
 * MailCRM API at `/api/v1/mailcrm-api/*` for scripts, n8n and MCP clients.
 *
 *  - A key is `mc_` + 48 random bytes in base64url (Quickly's token_urlsafe(48)), shown ONCE when it
 *    is created. Only an HMAC-SHA256 of it is stored; its first 12 characters are kept as a prefix so
 *    the owner can tell keys apart. The HMAC key is derived from ENCRYPTION_DATA_KEY, so a copy of
 *    the database alone cannot test a guessed key.
 *  - Revoking is a soft delete (`revoked`), as in Quickly. Expiry is optional.
 *  - A key acts as the owner who created it, and only while that admin is still active AND still an
 *    owner: a removed or demoted admin's keys stop working on the next request.
 *  - Scopes ARE enforced (Quickly stored them and never read them). Each area of the API has a
 *    `:read` scope (GET) and most a `:write` scope (everything else). The API-key routes themselves
 *    are never reachable with a key: a key cannot mint more keys.
 */

export const API_KEY_PREFIX = 'mc_';
const PREFIX_CHARS = 12;
const MAX_ACTIVE_KEYS = 50;
/** last_used_at is written at most this often per key, not on every request. */
const LAST_USED_EVERY_MS = 60_000;

export interface ApiKeyArea {
  area: string;
  label: string;
  read: string;
  /** What `:write` allows; absent when the area is read-only. */
  write?: string;
}

/** The areas of the API a key can be given, in the order the panel lists them. */
export const API_KEY_AREAS: readonly ApiKeyArea[] = [
  {
    area: 'campaigns',
    label: 'Campaigns',
    read: 'Campaigns, their steps and variants, campaign leads, the queue and sent emails',
    write: 'Create, change and delete campaigns; add, import and remove campaign leads; previews and test sends',
  },
  {
    area: 'leads',
    label: 'Leads',
    read: 'Leads across campaigns, their history and replies, exports',
    write: 'Change, recover and delete leads; bulk status; mark replied',
  },
  {
    area: 'mailboxes',
    label: 'Mailboxes',
    read: 'Mailboxes, their usage and connection settings (never the password)',
    write: 'Change limits and warm-up, pause and resume, connection tests, diagnose and test sends',
  },
  // The Inbox: Quickly's Unibox. The area keeps that id, since keys made earlier hold `unibox:read` / `unibox:write`.
  { area: 'unibox', label: 'Inbox', read: 'Threads, messages and live events', write: 'Send replies, mark read, sync' },
  { area: 'schedule', label: 'Schedule', read: 'Sent and scheduled emails, stats and status', write: 'Recalculate the queue' },
  { area: 'analytics', label: 'Analytics', read: 'Daily, summary, campaign and lead analytics' },
  { area: 'notifications', label: 'Notifications', read: 'Notifications and their preferences', write: 'Mark read, delete, change preferences' },
  { area: 'health', label: 'Health', read: 'The health checks' },
  {
    area: 'settings',
    label: 'Settings',
    read: 'Webhooks, AI, email verification, known IPs, pre-send hook, sending settings, MCP setup',
    write: 'Change those settings, including the scheduling engine',
  },
  { area: 'backup', label: 'Backups', read: 'Backup settings, stored copies and downloads', write: 'Change backup settings, run a backup, delete copies (not restore: only the owner, signed in, can restore)' },
];

export const API_KEY_SCOPES: readonly string[] = API_KEY_AREAS.flatMap((a) =>
  a.write ? [`${a.area}:read`, `${a.area}:write`] : [`${a.area}:read`],
);

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** A path segment as the router will compare it: decoded and lower-case (Express matches case-insensitively). */
function segment(s: string | undefined): string {
  if (!s) return '';
  try {
    return decodeURIComponent(s).toLowerCase();
  } catch {
    return s.toLowerCase();
  }
}

/**
 * The scope a request to `path` (relative to the API mount) needs, or null when no key may make it.
 * Anything not listed here is refused, so a route added later is closed to keys until it is mapped
 * (a unit test walks the router to keep this honest).
 */
export function scopeFor(method: string, path: string): string | null {
  const parts = path.split('/').filter(Boolean);
  const first = segment(parts[0]);
  const second = segment(parts[1]);
  const write = !READ_METHODS.has(method.toUpperCase());
  let area: string | null = null;
  switch (first) {
    case 'campaigns':
    case 'leads':
    case 'mailboxes':
    case 'unibox':
    case 'schedule':
    case 'notifications':
      area = first;
      break;
    case 'smtp':
      area = 'mailboxes';
      break;
    case 'analytics':
      area = write ? null : 'analytics';
      break;
    case 'health':
      // Reading is Health; switching the queue engine back (POST /health/queue-mode) is a setting.
      area = write ? 'settings' : 'health';
      break;
    case 'settings':
      if (second === 'api-keys') return null;
      if (second === 'backup') {
        // Downloading a backup is a POST (it carries the password) but changes nothing.
        if (segment(parts[2]) === 'download') return 'backup:read';
        area = 'backup';
      } else area = 'settings';
      break;
    default:
      return null;
  }
  if (!area) return null;
  return `${area}:${write ? 'write' : 'read'}`;
}

// ---- Hashing ----

let hashKey: Buffer | null = null;

/** The HMAC key, derived from ENCRYPTION_DATA_KEY (unit tests run without one: the JWT secret then). */
function apiKeyHashKey(): Buffer {
  if (!hashKey) {
    const base = parseCustomerDataKey(env.ENCRYPTION_DATA_KEY ?? '') ?? Buffer.from(env.JWT_ACCESS_SECRET, 'utf8');
    hashKey = Buffer.from(hkdfSync('sha256', base, Buffer.alloc(0), 'tejotime/mailcrm/api-key/1', 32));
  }
  return hashKey;
}

export function hashApiKey(raw: string): string {
  return createHmac('sha256', apiKeyHashKey()).update(raw, 'utf8').digest('hex');
}

export function generateApiKey(): { key: string; prefix: string; hash: string } {
  const key = API_KEY_PREFIX + randomBytes(48).toString('base64url');
  return { key, prefix: key.slice(0, PREFIX_CHARS), hash: hashApiKey(key) };
}

// ---- The owner's key list ----

interface ApiKeyRow {
  id: string;
  name: string;
  prefix: string;
  scopes: string[];
  revoked: boolean;
  expires_at: Date | null;
  last_used_at: Date | null;
  created_at: Date;
}

const iso = (d: Date | null) => (d ? new Date(d).toISOString() : null);

function toDto(r: ApiKeyRow) {
  return {
    id: r.id,
    name: r.name,
    prefix: r.prefix,
    scopes: r.scopes ?? [],
    revoked: r.revoked,
    lastUsedAt: iso(r.last_used_at),
    expiresAt: iso(r.expires_at),
    createdAt: iso(r.created_at),
    expired: !!r.expires_at && new Date(r.expires_at).getTime() <= Date.now(),
  };
}

/** The admin's keys that are not revoked, newest first. An expired key stays listed (marked) until revoked. */
export async function listApiKeys(adminId: string) {
  const rows = await many<ApiKeyRow>(
    `select id, name, prefix, scopes, revoked, expires_at, last_used_at, created_at
       from mailcrm_api_key where admin_id = $1 and not revoked order by created_at desc`,
    [adminId],
  );
  return rows.map(toDto);
}

/** GET /mailcrm-api/me: the calling key as the owner's list shows it (name, prefix, scopes, expiry). */
export async function apiKeyInfo(keyId: string) {
  const row = await one<ApiKeyRow>(
    `select id, name, prefix, scopes, revoked, expires_at, last_used_at, created_at from mailcrm_api_key where id = $1`,
    [keyId],
  );
  if (!row) throw Errors.notFound('API key not found');
  return toDto(row);
}

/** The scopes in catalogue order, without repeats. Unknown ones are a 400. */
export function normalizeScopes(scopes: string[]): string[] {
  const wanted = new Set(scopes.map((s) => s.trim().toLowerCase()));
  const unknown = [...wanted].filter((s) => !API_KEY_SCOPES.includes(s));
  if (unknown.length) {
    throw Errors.validation(`Unknown scope: ${unknown[0]}`, [{ field: 'scopes', message: `unknown scope ${unknown[0]}` }]);
  }
  const out = API_KEY_SCOPES.filter((s) => wanted.has(s));
  if (!out.length) throw Errors.validation('Choose at least one scope', [{ field: 'scopes', message: 'empty' }]);
  return out;
}

export async function createApiKey(adminId: string, input: { name: string; scopes: string[]; expiresInDays?: number | null }) {
  const name = input.name.trim();
  const scopes = normalizeScopes(input.scopes);
  const active = await one<{ n: number }>(
    `select count(*)::int as n from mailcrm_api_key
      where admin_id = $1 and not revoked and (expires_at is null or expires_at > now())`,
    [adminId],
  );
  if ((active?.n ?? 0) >= MAX_ACTIVE_KEYS) {
    throw Errors.conflict('API_KEY_LIMIT', `You can have at most ${MAX_ACTIVE_KEYS} active API keys; revoke one first`);
  }
  const { key, prefix, hash } = generateApiKey();
  const days = input.expiresInDays ?? null;
  const row = await one<ApiKeyRow>(
    `insert into mailcrm_api_key (admin_id, name, key_hash, prefix, scopes, expires_at)
     values ($1, $2, $3, $4, $5, case when $6::int is null then null else now() + make_interval(days => $6::int) end)
     returning id, name, prefix, scopes, revoked, expires_at, last_used_at, created_at`,
    [adminId, name, hash, prefix, scopes, days],
  );
  const dto = toDto(row!);
  return {
    ...dto,
    // ONLY here: it cannot be read back.
    key,
    message: 'Save this key now — it cannot be retrieved again.',
  };
}

/** Soft revoke (Quickly's). Someone else's key, or a missing one, is a 404. */
export async function revokeApiKey(adminId: string, id: string) {
  const n = await exec(`update mailcrm_api_key set revoked = true where id = $1 and admin_id = $2`, [id, adminId]);
  if (!n) throw Errors.notFound('API key not found');
  return { ok: true, detail: 'API key revoked' };
}

// ---- Authenticating a request ----

export interface ApiKeyIdentity {
  keyId: string;
  scopes: string[];
  admin: { id: string; mobile: string; role: 'owner' | 'employee' };
}

/** The raw key on a request: `X-API-Key` first (trimmed), then `Authorization: Bearer mc_…`, as in Quickly. */
export function rawKeyFrom(req: Request): string | null {
  const header = (req.get('x-api-key') ?? '').trim();
  if (header) return header;
  const auth = req.get('authorization') ?? '';
  if (/^bearer\s+/i.test(auth)) {
    const token = auth.replace(/^bearer\s+/i, '').trim();
    if (token) return token;
  }
  return null;
}

const lastTouched = new Map<string, number>();

/** The key's identity, or a 401 saying why not. */
export async function authenticateApiKey(raw: string): Promise<ApiKeyIdentity> {
  if (!raw.startsWith(API_KEY_PREFIX) || raw.length > 200) {
    // A JWT (it has dots) is a panel session: it belongs on /admin/mailcrm, not here.
    throw Errors.unauthenticated(raw.includes('.') ? 'Use a MailCRM API key here (X-API-Key)' : 'Invalid API key');
  }
  const row = await one<{
    id: string;
    scopes: string[];
    last_used_at: Date | null;
    admin_id: string;
    mobile: string;
    role: 'owner' | 'employee';
    is_active: boolean;
  }>(
    `select k.id, k.scopes, k.last_used_at, a.id as admin_id, a.mobile, a.role, a.is_active
       from mailcrm_api_key k join admins a on a.id = k.admin_id
      where k.key_hash = $1 and not k.revoked and (k.expires_at is null or k.expires_at > now())`,
    [hashApiKey(raw)],
  );
  if (!row) throw Errors.unauthenticated('Invalid API key');
  if (!row.is_active || row.role !== 'owner') {
    throw Errors.unauthenticated('The admin who created this key no longer has owner access');
  }
  touch(row.id, row.last_used_at);
  return { keyId: row.id, scopes: row.scopes ?? [], admin: { id: row.admin_id, mobile: row.mobile, role: row.role } };
}

/** Records the use, at most once a minute per key, without holding up the request. */
function touch(keyId: string, lastUsed: Date | null): void {
  const now = Date.now();
  const seen = Math.max(lastTouched.get(keyId) ?? 0, lastUsed ? new Date(lastUsed).getTime() : 0);
  if (now - seen < LAST_USED_EVERY_MS) return;
  lastTouched.set(keyId, now);
  if (lastTouched.size > 5000) lastTouched.clear();
  exec(`update mailcrm_api_key set last_used_at = now() where id = $1`, [keyId]).catch((err) =>
    logger.warn({ err: (err as Error).message }, 'mailcrm api key: last_used_at not recorded'),
  );
}

/**
 * The API mount's gate: a valid key, then the scope the route needs. Sets `req.admin` to the key's
 * owner, so the routes behave as they do for that owner in the panel.
 */
export async function apiKeyAuth(req: Request, _res: Response, next: NextFunction): Promise<void> {
  try {
    const raw = rawKeyFrom(req);
    if (!raw) return next(Errors.unauthenticated('Send your MailCRM API key in the X-API-Key header'));
    const identity = await authenticateApiKey(raw);
    req.admin = identity.admin;
    req.mailcrmApiKey = { id: identity.keyId, scopes: identity.scopes };
    // Only the panel's own server may say which browser address is the owner's (known-ips.ts).
    delete req.headers[CLIENT_IP_HEADER];
    next();
  } catch (err) {
    next(err);
  }
}

/** After apiKeyAuth: refuses a request whose route needs a scope the key does not have. */
export function requireRouteScope(req: Request, _res: Response, next: NextFunction): void {
  const needed = scopeFor(req.method, req.path);
  if (!needed) return next(Errors.forbidden('This endpoint is not available with an API key'));
  if (!req.mailcrmApiKey?.scopes.includes(needed)) {
    return next(new AppError(403, 'MISSING_SCOPE', `This API key does not have the ${needed} scope`));
  }
  next();
}

/** Has the key on this request got `scope`? (Only meaningful downstream of apiKeyAuth.) */
export function keyHasScope(req: Request, scope: string): boolean {
  return !!req.mailcrmApiKey?.scopes.includes(scope);
}

/** A route a key may never reach, whatever its scopes (the panel's own actions). */
export function refuseApiKeyWith(message: string) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    if (req.mailcrmApiKey) return next(Errors.forbidden(message));
    next();
  };
}

/** On the owner-only routes that manage keys. */
export const refuseApiKey = refuseApiKeyWith('API keys cannot manage API keys');

/** Tests: forget the derived hash key and the last-used throttle. */
export function resetApiKeyState(): void {
  hashKey = null;
  lastTouched.clear();
}
