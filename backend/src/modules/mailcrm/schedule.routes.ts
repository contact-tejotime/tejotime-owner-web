import { Request, Response } from 'express';
import { asyncHandler } from '../../http/async-handler';
import { validate } from '../../middleware/validate';
import { limiters } from '../../middleware/rate-limit';
import { Errors } from '../../domain/errors';
import { one } from '../../db/pool';
import { mailcrmRouter, requireDevMode } from './mailcrm.routes';
import { rebuildAll } from './queue/planner';
import { validateQueue } from './queue/validate';
import { requestCampaignRecalc, requestGlobalRecalc } from './queue/requests';
import * as schedule from './schedule.service';
import { campaignParam } from './campaigns.schemas';
import { logParam, queueQuery, recalcAllQuery, scheduledQuery, sentQuery, simulateEventBody, slotParam } from './schedule.schemas';

/**
 * The Schedule page (Quickly's /api/schedule) and each campaign's Queue tab (its /campaigns/{id}/queue
 * endpoints) under /admin/mailcrm. Imported after campaigns.routes, so `/campaigns/:id/queue` sits
 * beside the campaign routes it belongs to.
 */

const q = (req: Request) => req.query as any;

mailcrmRouter.get(
  '/schedule/sent',
  limiters.mailcrmRead,
  validate({ query: sentQuery }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await schedule.listSent(q(req)));
  }),
);

mailcrmRouter.get(
  '/schedule/scheduled',
  limiters.mailcrmRead,
  validate({ query: scheduledQuery }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await schedule.listScheduled(q(req)));
  }),
);

mailcrmRouter.get(
  '/schedule/sent/:id',
  limiters.mailcrmRead,
  validate({ params: logParam }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await schedule.sentDetail(String(req.params.id)));
  }),
);

mailcrmRouter.get(
  '/schedule/scheduled/:id',
  limiters.mailcrmRead,
  validate({ params: slotParam }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await schedule.scheduledDetail(String(req.params.id)));
  }),
);

mailcrmRouter.get(
  '/schedule/stats',
  limiters.mailcrmPoll,
  asyncHandler(async (_req: Request, res: Response) => {
    res.json(await schedule.scheduleStats());
  }),
);

mailcrmRouter.get(
  '/schedule/status',
  limiters.mailcrmPoll,
  asyncHandler(async (_req: Request, res: Response) => {
    res.json(await schedule.scheduleStatus());
  }),
);

/** Rebuild the whole queue: queued by default (poll `globalRecalcFinishedAt`); `?sync=true` waits for it. */
mailcrmRouter.post(
  '/schedule/recalculate-all',
  limiters.mailcrmWrite,
  validate({ query: recalcAllQuery }),
  asyncHandler(async (req: Request, res: Response) => {
    if (q(req).sync) {
      res.json(await rebuildAll());
      return;
    }
    await requestGlobalRecalc('manual');
    res.status(202).json({ ok: true, accepted: true });
  }),
);

/** Quickly's "Validate queue": spacing, one mailbox per lead, limits, send rate, jitter, capacity. */
mailcrmRouter.post(
  '/schedule/validate-queue',
  limiters.mailcrmWrite,
  asyncHandler(async (_req: Request, res: Response) => {
    res.json(await validateQueue());
  }),
);

mailcrmRouter.post(
  '/schedule/sent/:id/open',
  requireDevMode,
  limiters.mailcrmWrite,
  validate({ params: logParam, body: simulateEventBody }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await schedule.simulateEvent(String(req.params.id), 'open', req.body.ip ?? null));
  }),
);

mailcrmRouter.post(
  '/schedule/sent/:id/click',
  requireDevMode,
  limiters.mailcrmWrite,
  validate({ params: logParam, body: simulateEventBody }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await schedule.simulateEvent(String(req.params.id), 'click', req.body.ip ?? null));
  }),
);

// ---- A campaign's Queue tab ----

mailcrmRouter.get(
  '/campaigns/:id/queue/summary',
  limiters.mailcrmRead,
  validate({ params: campaignParam }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await schedule.campaignQueueSummary(String(req.params.id)));
  }),
);

mailcrmRouter.get(
  '/campaigns/:id/queue',
  limiters.mailcrmRead,
  validate({ params: campaignParam, query: queueQuery }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await schedule.campaignQueue(String(req.params.id), q(req)));
  }),
);

mailcrmRouter.post(
  '/campaigns/:id/recalculate-queue',
  limiters.mailcrmWrite,
  validate({ params: campaignParam }),
  asyncHandler(async (req: Request, res: Response) => {
    const id = String(req.params.id);
    if (!(await one('select 1 from mailcrm_campaign where id = $1', [id]))) throw Errors.notFound('Campaign not found');
    await requestCampaignRecalc(id, 'manual');
    res.status(202).json({ queued: true });
  }),
);
