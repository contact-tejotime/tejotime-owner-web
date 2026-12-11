import express, { type Request } from 'express';
import { asyncHandler } from '../../http/async-handler';
import { limiters } from '../../middleware/rate-limit';
import { htmlPage, mailcrmPublicRouter } from './public.routes';
import { recordClick, recordOpen, unsubscribe, type UnsubscribeOutcome } from './tracking-events';
import { PIXEL_GIF } from './tracking';
import { mailcrmClientIp } from './client-ip';

/**
 * The links inside sent emails (docs/mailcrm.md §Tracking), public and unauthenticated:
 *   GET  /o/:token  the open pixel — always the GIF, never cached, whatever happened
 *   GET  /c/:token  a tracked link — 302 to the original URL; 404 for an unknown token
 *   GET  /u/:token  the unsubscribe page
 *   POST /u/:token  RFC 8058 one-click unsubscribe (the List-Unsubscribe-Post header), which Quickly lacked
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
    // helmet()'s same-origin policy would make the browser refuse the image in a webmail page that
    // loads it straight from here (another site), after the open was already counted.
    res
      .set({ 'Cache-Control': 'no-store, no-cache, must-revalidate', 'Cross-Origin-Resource-Policy': 'cross-origin' })
      .type('image/gif')
      .send(PIXEL_GIF);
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
