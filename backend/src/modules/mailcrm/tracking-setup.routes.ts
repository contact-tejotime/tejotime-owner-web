import { Request, Response } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../../http/async-handler';
import { validate } from '../../middleware/validate';
import { limiters } from '../../middleware/rate-limit';
import { mailcrmRouter, requireDevMode } from './mailcrm.routes';
import { getMailbox } from './mailboxes.service';
import { connectBeacon, connectBeaconFrom, countMailboxItems, disconnectBeacon } from './beacon';
import { clearTrackingHostCache, registerPendingDomain, serverInfo, verifyTrackingDomain } from './tracking-domains';
import { appVersion, clearHealthCache } from './health.service';

/**
 * Where a mailbox's tracking links point (docs/mailcrm.md §Tracking domains and Beacon): Quickly's
 * per-inbox Beacon routes and its tracking-domain settings, under /admin/mailcrm. The mailbox's own
 * hostname itself is saved with PATCH mailboxes/:id (`trackingDomain`), after a Verify.
 */

const idParam = z.object({ id: z.string().uuid() });
const connectBody = z.object({ setupUrl: z.string().trim().min(1).max(2048) }).strict();
const connectFromBody = z.object({ sourceMailboxId: z.string().uuid() }).strict();
const domainBody = z.object({ domain: z.string().trim().min(1).max(300) }).strict();
const domainQuery = z.object({ domain: z.string().trim().min(1).max(300) });

/** After a change to where links point: the mailbox as the panel shows it. */
async function changed(id: string) {
  clearTrackingHostCache();
  clearHealthCache();
  return getMailbox(id);
}

// ---- Beacon, per mailbox ----

mailcrmRouter.post(
  '/mailboxes/:id/beacon/connect',
  limiters.mailcrmTrackingSetup,
  validate({ params: idParam, body: connectBody }),
  asyncHandler(async (req: Request, res: Response) => {
    await connectBeacon(req.params.id, req.body.setupUrl);
    res.json(await changed(req.params.id));
  }),
);

mailcrmRouter.post(
  '/mailboxes/:id/beacon/connect-from',
  limiters.mailcrmTrackingSetup,
  validate({ params: idParam, body: connectFromBody }),
  asyncHandler(async (req: Request, res: Response) => {
    await connectBeaconFrom(req.params.id, req.body.sourceMailboxId);
    res.json(await changed(req.params.id));
  }),
);

mailcrmRouter.post(
  '/mailboxes/:id/beacon/disconnect',
  limiters.mailcrmTrackingSetup,
  validate({ params: idParam }),
  asyncHandler(async (req: Request, res: Response) => {
    await disconnectBeacon(req.params.id);
    res.json(await changed(req.params.id));
  }),
);

/** Development only (Quickly's): how many links a connect would send to the relay. */
mailcrmRouter.get(
  '/mailboxes/:id/beacon/pending-registration-count',
  requireDevMode,
  limiters.mailcrmRead,
  validate({ params: idParam }),
  asyncHandler(async (req: Request, res: Response) => {
    await getMailbox(req.params.id);
    res.json({ count: await countMailboxItems(req.params.id) });
  }),
);

// ---- Tracking domains (DNS setup) ----

/** The CNAME target and whether DNS setup is offered, for the mailbox form. */
mailcrmRouter.get('/settings/server-info', limiters.mailcrmRead, (_req: Request, res: Response) => {
  res.json(serverInfo(appVersion()));
});

mailcrmRouter.post(
  '/settings/register-tracking-domain-pending',
  limiters.mailcrmTrackingSetup,
  validate({ body: domainBody }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await registerPendingDomain(req.body.domain));
  }),
);

mailcrmRouter.get(
  '/settings/verify-tracking-domain',
  limiters.mailcrmTrackingSetup,
  validate({ query: domainQuery }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await verifyTrackingDomain(String(req.query.domain)));
  }),
);
