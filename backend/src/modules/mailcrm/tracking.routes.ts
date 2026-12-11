import express, { type NextFunction, type Request, type Response } from 'express';
import net from 'node:net';
import { asyncHandler } from '../../http/async-handler';
import { limiters } from '../../middleware/rate-limit';
import { htmlPage, mailcrmPublicRouter } from './public.routes';
import { recordClick, recordOpen, unsubscribe, type UnsubscribeOutcome } from './tracking-events';
import { PIXEL_GIF } from './tracking';
import { mailcrmClientIp } from './client-ip';
import { ingestBeaconEvent } from './beacon';
import { isTrackingHostname } from './tracking-domains';

/**
 * The links inside sent emails (docs/mailcrm.md §Tracking), public and unauthenticated:
 *   GET  /o/:token  the open pixel — always the GIF, never cached, whatever happened
 *   GET  /c/:token  a tracked link — 302 to the original URL; 404 for an unknown token
 *   GET  /u/:token  the unsubscribe page
 *   POST /u/:token  RFC 8058 one-click unsubscribe (the List-Unsubscribe-Post header), which Quickly lacked
 * They answer on any Host, so a mailbox's own tracking domain (a CNAME to this API) works too.
 */

// One spelling per address (IPv4 seen over IPv6 included), so the owner's known IPs match.
const ip = (req: Request) => mailcrmClientIp(req);
const agent = (req: Request) => (req.get('user-agent') ?? '').slice(0, 500) || null;

mailcrmPublicRouter.get(
  '/o/:token',
  limiters.mailcrmTracking,
  asyncHandler(async (req, res) => {
    // A tracking failure must never show a broken image in the lead's mail app.
    await recordOpen(String(req.params.token), ip(req), agent(req)).catch(() => false);
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate').type('image/gif').send(PIXEL_GIF);
  }),
);

mailcrmPublicRouter.get(
  '/c/:token',
  limiters.mailcrmTracking,
  asyncHandler(async (req, res) => {
    const dest = await recordClick(String(req.params.token), ip(req), agent(req));
    if (!dest) {
      res.status(404).type('text/plain').send('Not found');
      return;
    }
    res.redirect(302, dest);
  }),
);

const PAGES: Record<UnsubscribeOutcome, [number, string, string, 'ok' | 'error']> = {
  unsubscribed: [200, "You've been unsubscribed", 'You will no longer receive emails from us.<br>If this was a mistake please contact the sender directly.', 'ok'],
  already: [200, 'Already unsubscribed', 'You are already unsubscribed and will not receive any more emails from us.', 'ok'],
  invalid: [404, 'Link not valid', 'Invalid or expired unsubscribe link.', 'error'],
};

async function handleUnsubscribe(token: string): Promise<UnsubscribeOutcome | 'preview'> {
  // Previews and test sends carry a placeholder link.
  if (token === 'preview') return 'preview';
  return unsubscribe(token);
}

mailcrmPublicRouter.get(
  '/u/:token',
  limiters.mailcrmPublic,
  asyncHandler(async (req, res) => {
    const outcome = await handleUnsubscribe(String(req.params.token));
    if (outcome === 'preview') {
      res.type('html').send(htmlPage('Preview link', 'This is the unsubscribe link of a preview or test email. Nothing was changed.'));
      return;
    }
    const [status, title, body, tone] = PAGES[outcome];
    res.status(status).type('html').send(htmlPage(title, body, tone));
  }),
);

mailcrmPublicRouter.post(
  '/u/:token',
  limiters.mailcrmPublic,
  // Mail providers post `List-Unsubscribe=One-Click` as a form; the body itself carries nothing we need.
  express.urlencoded({ extended: false, limit: '2kb' }),
  asyncHandler(async (req, res) => {
    const outcome = await handleUnsubscribe(String(req.params.token));
    res.status(outcome === 'invalid' ? 404 : 200).type('text/plain').send(outcome === 'invalid' ? 'Not found' : 'Unsubscribed');
  }),
);

/** Fetched through a custom tracking domain to prove its CNAME reaches this API. */
mailcrmPublicRouter.get('/tracking-probe', limiters.mailcrmPublic, (_req, res) => {
  res.json({ ok: true });
});

/**
 * TLS allow-list for a reverse proxy issuing certificates on demand (Quickly's /api/caddy/ask): 200
 * for a hostname saved as a mailbox's tracking domain, or one the panel is verifying (24 h); never
 * for an IP or a dotless name. Caddy: `on_demand_tls { ask http://127.0.0.1:<port>/api/v1/public/mailcrm/tls-ask }`.
 */
mailcrmPublicRouter.get(
  '/tls-ask',
  limiters.mailcrmPublic,
  asyncHandler(async (req, res) => {
    const domain = String(req.query.domain ?? '').trim().toLowerCase().replace(/\.+$/, '');
    if (!domain.includes('.') || net.isIP(domain) || domain.includes(':')) {
      res.status(403).type('text/plain').send('domain not allowed');
      return;
    }
    if (await isTrackingHostname(domain)) res.status(200).end();
    else res.status(403).type('text/plain').send('domain not allowed');
  }),
);

/**
 * A Beacon relay's events (beacon.ts): an open, a click or an unsubscribe, signed with the mailbox's
 * secret over the exact bytes sent. app.ts leaves this path's body unparsed so those bytes arrive
 * here whatever the content type, and a body that is not JSON is the relay's mistake (400), not ours.
 */
mailcrmPublicRouter.post(
  '/api/beacon/ingest',
  limiters.mailcrmBeaconIngest,
  express.raw({ type: () => true, limit: '64kb' }),
  asyncHandler(async (req, res) => {
    const raw = Buffer.isBuffer(req.body) ? req.body : null;
    const answer = await ingestBeaconEvent(raw, String(req.get('x-beacon-signature') ?? ''));
    res.status(answer.status).json(answer.body);
  }),
  // A body over 64 KB, or one that could not be read, is answered here: the app's error handler
  // would call it a 500.
  (err: unknown, _req: Request, res: Response, next: NextFunction) => {
    const status = (err as { status?: unknown }).status;
    if (typeof status === 'number' && status >= 400 && status < 500) {
      res.status(status).json({ ok: false, error: status === 413 ? 'body too large' : 'unreadable body' });
    } else next(err);
  },
);
