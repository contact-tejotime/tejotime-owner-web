import { Request, Response } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../../http/async-handler';
import { validate } from '../../middleware/validate';
import { limiters } from '../../middleware/rate-limit';
import { adminId, wacrmRouter } from './wacrm.routes';
import * as events from './events.service';

/** Live updates by polling, and presence (docs/wacrm.md §Live updates). */

wacrmRouter.get(
  '/events',
  limiters.wacrmPoll,
  validate({
    query: z
      .object({
        since: z.string().datetime({ offset: true }).optional(),
        conversationId: z.string().uuid().optional(),
      })
      .strict(),
  }),
  asyncHandler(async (req: Request, res: Response) => {
    res.set('Cache-Control', 'no-store');
    res.json(await events.events(adminId(req), req.query.since as string | undefined, req.query.conversationId as string | undefined));
  }),
);

wacrmRouter.get(
  '/presence',
  limiters.wacrmRead,
  asyncHandler(async (_req: Request, res: Response) => {
    res.json(await events.listPresence());
  }),
);

wacrmRouter.post(
  '/presence',
  limiters.wacrmPoll,
  validate({ body: z.object({ status: z.enum(['online', 'away']).default('online') }).strict() }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await events.heartbeat(adminId(req), req.body.status));
  }),
);
