import rateLimit from 'express-rate-limit';
import { Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { env } from '../config/env';
import { mailcrmClientIp } from '../modules/mailcrm/client-ip';

/**
 * In-memory limiter classes (single instance). Swap the store for Redis when
 * scaling horizontally — see docs/12-rate-limiting.md.
 */
const json429 = (req: Request, res: any) =>
  res.status(429).json({
    error: { code: 'RATE_LIMITED', message: 'Too many requests', requestId: req.requestId },
  });

const base = { standardHeaders: true, legacyHeaders: false, handler: json429 };

/**
 * Per-authenticated-user key, falling back to IP. An admin request has no `principal` but has
 * `req.admin`: without the admin id here every admin shared ONE bucket, because every admin call
 * arrives from the admin panel's server IP (and WACRM's polling would spend it for everyone).
 */
const userKey = (req: Request) => req.principal?.userId ?? req.admin?.id ?? req.ip ?? 'anon';

/** Keyed by admin id (admin routes have no `principal`). */
const adminKey = (req: Request) => req.admin?.id ?? req.ip ?? 'anon';
/** MailCRM's public and API-key routes count per client address as client-ip.ts works it out (MAILCRM_TRUSTED_PROXIES). */
const mailcrmIpKey = (req: Request) => mailcrmClientIp(req) ?? 'anon';

/**
 * The global ceiling's key: the signed-in account when the request carries a valid owner or admin
 * token, the IP otherwise.
 *
 * It runs before any route authenticates, so it reads the token itself. Keyed by IP alone, it was
 * one bucket for every server that calls the API on a user's behalf: the admin panel, owner-web and
 * the store pages all run on one host (2026-12-04), so their calls all arrive from ONE address.
 * Once their combined traffic passed 600 a minute, the platform owner's `/admin/me` got a 429. The
 * admin panel read that as "not the owner": WACRM answered 404 and the sidebar dropped Team,
 * Billing, Inquiries and WACRM until the minute ended.
 *
 * Only a token that VERIFIES moves the request off its IP. A made-up `Authorization` header is still
 * counted against the IP, so it can't be used to escape the ceiling.
 */
export function globalKey(req: Request): string {
  const header = req.header('authorization');
  if (header?.startsWith('Bearer ')) {
    try {
      const claims = jwt.verify(header.slice(7).trim(), env.JWT_ACCESS_SECRET) as { typ?: string; sub?: string };
      if ((claims.typ === 'access' || claims.typ === 'admin') && claims.sub) return `${claims.typ}:${claims.sub}`;
    } catch {
      // Expired or forged: counted by IP, and the route's own check answers it.
    }
  }
  return req.ip ?? 'anon';
}

/**
 * Per-(IP, account) key for login attempts.
 *
 * The default IP key is fine while a business has exactly one login, but a shop where several
 * people sign in from the same Wi-Fi shares one bucket — and with a 900s access token they
 * re-authenticate often enough to lock each other out. Keying on the account too means brute
 * force against one number is still throttled at 10/5min, while a colleague on the same network
 * is unaffected. `loginIpLimiter` below keeps a looser ceiling on the IP as a whole so this is
 * not a way to bypass throttling by rotating the phone number.
 *
 * Owner login posts `phone`; admin login and verify-otp post `mobile`. Reading `phone` alone gave
 * every admin attempt the key "<ip>:nophone", and because the admin panel calls the API from its
 * own server, that was ONE bucket of 10 for every admin on the platform — one admin's typos, or
 * a few successful sign-ins, locked everyone out of the admin panel.
 */
const loginKey = (req: Request) => {
  const body = req.body as { phone?: unknown; mobile?: unknown } | undefined;
  const phone = String(body?.phone ?? body?.mobile ?? '').replace(/\D/g, '');
  return `${req.ip ?? 'anon'}:${phone || 'nophone'}`;
};

/**
 * The login limiters count a refused password and nothing else (client, 2026-12-04). A sign-in
 * that works, a malformed body (400), a right password on the wrong Owner/Staff tab (403), a
 * server error and the 429 itself never use up an attempt: before this, successful sign-ins
 * spent the same 10 as guesses, and the owner-web and admin-panel servers each send every user's
 * login from one IP. 401 is what every login path answers for a wrong password, and — with the
 * same answer — for an unknown or deactivated number, so guessing numbers costs the same as
 * guessing passwords. Once 10 are refused, the number is blocked (right password included) until
 * its 5-minute window ends.
 */
const countWrongPasswordsOnly = {
  skipSuccessfulRequests: true,
  requestWasSuccessful: (_req: Request, res: Response) => res.statusCode !== 401,
};

/**
 * The general limits count only requests that FAIL with the caller's error (client, 2026-12-04:
 * "don't rate limit a request that succeeds, only one that errors, like a token error or a wrong
 * password"). A 4xx uses one up: a bad or expired token (401), no permission (403), a bad id or a
 * wrong ticket / appointment / series key (404), a malformed request (400), a refused change (409,
 * 422). A 2xx/3xx never does, and neither does a 5xx, which is the API's fault, not the caller's.
 * So a busy page that works is never throttled, while a token being guessed, an endpoint being
 * walked, or a client stuck re-sending a bad request still is.
 *
 * NOT for the limits whose every SUCCESS costs money or reaches a real person: public writes
 * (bookings, check-ins and phone lookups, which text customers or reveal who is booked), inquiries,
 * OTP, the help chat (a metered LLM), cookie consent rows, autofill (billed Google / LLM calls),
 * WhatsApp test sends and batches, WACRM sends, template writes and uploads. Those still count every
 * request: unlimited successes there would be unlimited spending or spam.
 */
const countFailuresOnly = {
  skipSuccessfulRequests: true,
  requestWasSuccessful: (_req: Request, res: Response) => res.statusCode < 400 || res.statusCode >= 500,
};

export const limiters = {
  login: rateLimit({ ...base, ...countWrongPasswordsOnly, windowMs: 5 * 60_000, limit: 10, keyGenerator: loginKey }),
  /** Layered in front of `login`: bounds total refused attempts from one network. */
  loginIp: rateLimit({ ...base, ...countWrongPasswordsOnly, windowMs: 5 * 60_000, limit: 60 }),
  ownerRead: rateLimit({ ...base, ...countFailuresOnly, windowMs: 60_000, limit: 300, keyGenerator: userKey }),
  ownerWrite: rateLimit({ ...base, ...countFailuresOnly, windowMs: 60_000, limit: 120, keyGenerator: userKey }),
  publicRead: rateLimit({ ...base, ...countFailuresOnly, windowMs: 60_000, limit: 60 }),
  publicWrite: rateLimit({ ...base, windowMs: 60 * 60_000, limit: 20 }),
  // Separate bucket from publicWrite: this is the only fully-anonymous, no-business-context
  // write in the public API, so an abusive submitter shouldn't also throttle real queue/booking
  // traffic sharing the same IP/NAT.
  inquiries: rateLimit({ ...base, windowMs: 60 * 60_000, limit: 8 }),
  otp: rateLimit({ ...base, windowMs: 60 * 60_000, limit: 5 }),
  // Microsite chatbot. Its own bucket because it is the most abuse-prone public write — free
  // text that may fan out to a metered LLM free tier — and because a burst of chat must not
  // spend the `publicWrite` allowance a real join/booking on the same NAT needs.
  publicChat: rateLimit({ ...base, windowMs: 60 * 60_000, limit: 20 }),
  // Cookie consent. Its own bucket and roomier than publicWrite: one visitor legitimately
  // produces several rows (accept, then reopen settings and change their mind), and being
  // throttled while withdrawing consent would be the worst possible failure — the UI would
  // silently fail to record a withdrawal. Still bounded, since the endpoint is unauthenticated.
  consent: rateLimit({ ...base, windowMs: 60 * 60_000, limit: 60 }),
  // Admin "autofill from a link". Each call makes an outbound page fetch AND a metered LLM call,
  // so it gets its own tight bucket. Keyed by admin id (admin routes have no `principal`).
  storeImport: rateLimit({
    ...base,
    windowMs: 60 * 60_000,
    limit: 10,
    keyGenerator: (req: Request) => req.admin?.id ?? req.ip ?? 'anon',
  }),
  // Admin "autofill from a business name" (docs/store-autofill-from-name.md). 100/hour per admin
  // for each step (raised from 30 search / 10 fill on 2026-11-25: one "Find & fill" with a single
  // match spends a search AND a fill, so 10 fills ran out within a few minutes of real use). The
  // cost guard on billed Google calls is the separate daily cap, AUTOFILL_DAILY_LIMIT, behind fill.
  // Keyed by admin id, like storeImport.
  storeAutofillNameSearch: rateLimit({
    ...base,
    windowMs: 60 * 60_000,
    limit: 100,
    keyGenerator: (req: Request) => req.admin?.id ?? req.ip ?? 'anon',
  }),
  storeAutofillNameFill: rateLimit({
    ...base,
    windowMs: 60 * 60_000,
    limit: 100,
    keyGenerator: (req: Request) => req.admin?.id ?? req.ip ?? 'anon',
  }),
  // WhatsApp Messaging (docs/whatsapp-marketing.md). Each "send test" is a billed Meta message to
  // the admin's own phone, and each batch can message every store on the platform, so both get a
  // bucket of their own, keyed by admin id like the autofill pair.
  whatsappTestSend: rateLimit({
    ...base,
    windowMs: 60 * 60_000,
    limit: 20,
    keyGenerator: (req: Request) => req.admin?.id ?? req.ip ?? 'anon',
  }),
  whatsappBatchCreate: rateLimit({
    ...base,
    windowMs: 60 * 60_000,
    limit: 30,
    keyGenerator: (req: Request) => req.admin?.id ?? req.ip ?? 'anon',
  }),
  // WACRM (docs/wacrm.md), all per admin. Reads are roomy because the inbox and dashboard load
  // several lists at once; the poll has its own bucket so a busy page never starves live updates;
  // sends are billed Meta messages; template writes go to Meta's review.
  wacrmRead: rateLimit({ ...base, ...countFailuresOnly, windowMs: 60_000, limit: 600, keyGenerator: adminKey }),
  wacrmWrite: rateLimit({ ...base, ...countFailuresOnly, windowMs: 60_000, limit: 120, keyGenerator: adminKey }),
  wacrmPoll: rateLimit({ ...base, ...countFailuresOnly, windowMs: 60_000, limit: 120, keyGenerator: adminKey }),
  wacrmSend: rateLimit({ ...base, windowMs: 60_000, limit: 60, keyGenerator: adminKey }),
  wacrmTemplateWrite: rateLimit({ ...base, windowMs: 60 * 60_000, limit: 30, keyGenerator: adminKey }),
  wacrmUpload: rateLimit({ ...base, windowMs: 60 * 60_000, limit: 120, keyGenerator: adminKey }),
  // MailCRM (docs/mailcrm.md), per admin unless public. Probes (Test, Diagnose, Send test) open real
  // connections to Zoho, so they are counted apart and tightly; they also have a 20 s per-mailbox
  // cooldown. Public tracking hits come from recipients' mail apps, keyed per IP.
  mailcrmRead: rateLimit({ ...base, ...countFailuresOnly, windowMs: 60_000, limit: 600, keyGenerator: adminKey }),
  mailcrmWrite: rateLimit({ ...base, ...countFailuresOnly, windowMs: 60_000, limit: 120, keyGenerator: adminKey }),
  mailcrmPoll: rateLimit({ ...base, ...countFailuresOnly, windowMs: 60_000, limit: 240, keyGenerator: adminKey }),
  mailcrmProbe: rateLimit({ ...base, windowMs: 10 * 60_000, limit: 30, keyGenerator: adminKey }),
  mailcrmSend: rateLimit({ ...base, windowMs: 60_000, limit: 60, keyGenerator: adminKey }),
  mailcrmUpload: rateLimit({ ...base, windowMs: 60 * 60_000, limit: 60, keyGenerator: adminKey }),
  mailcrmPublic: rateLimit({ ...base, windowMs: 60_000, limit: 60, keyGenerator: mailcrmIpKey }),
  mailcrmTracking: rateLimit({ ...base, windowMs: 60_000, limit: 600, keyGenerator: mailcrmIpKey }),
  // A Beacon relay posts every open, click and unsubscribe of every mailbox it serves from one
  // address; each request is signature-checked before anything is recorded.
  mailcrmBeaconIngest: rateLimit({ ...base, windowMs: 60_000, limit: 3000, keyGenerator: mailcrmIpKey }),
  // Tracking setup calls out to the owner's hostnames: a Verify is up to five probes, a Beacon
  // connect two requests.
  mailcrmTrackingSetup: rateLimit({ ...base, windowMs: 10 * 60_000, limit: 120, keyGenerator: adminKey }),
  // MailCRM backups: each one reads every MailCRM table, and a restore replaces them.
  mailcrmBackup: rateLimit({ ...base, windowMs: 10 * 60_000, limit: 20, keyGenerator: adminKey }),
  // Password tries on an uploaded backup, Quickly's 30 an hour.
  mailcrmRestorePreview: rateLimit({ ...base, windowMs: 60 * 60_000, limit: 30, keyGenerator: adminKey }),
  // MailCRM's API-key mount (/api/v1/mailcrm-api): rejected keys per IP (only 401s count, so a busy
  // integration's own 4xx answers never lock it out), then every request per key on top of the
  // per-route buckets it shares with its owner.
  mailcrmApiAuth: rateLimit({
    ...base,
    windowMs: 10 * 60_000,
    limit: 30,
    skipSuccessfulRequests: true,
    requestWasSuccessful: (_req: Request, res: Response) => res.statusCode !== 401,
    keyGenerator: mailcrmIpKey,
  }),
  mailcrmApiKey: rateLimit({
    ...base,
    windowMs: 60_000,
    limit: 600,
    keyGenerator: (req: Request) => req.mailcrmApiKey?.id ?? mailcrmIpKey(req),
  }),
  global: rateLimit({ ...base, ...countFailuresOnly, windowMs: 60_000, limit: 600, keyGenerator: globalKey }),
};
