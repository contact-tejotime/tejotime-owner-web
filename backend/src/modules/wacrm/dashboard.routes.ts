import { Request, Response } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../../http/async-handler';
import { validate } from '../../middleware/validate';
import { limiters } from '../../middleware/rate-limit';
import { wacrmRouter } from './wacrm.routes';
import * as dashboard from './dashboard.service';

/** The dashboard (docs/wacrm.md "Dashboard"). Refreshed every 60 s and on new activity. */

wacrmRouter.get(
  '/dashboard',
  limiters.wacrmRead,
  validate({
    query: z
      .object({
        days: z.coerce
          .number()
          .int()
          .refine((d) => (dashboard.OVERVIEW_RANGES as readonly number[]).includes(d), 'days must be 1, 7, 30 or 90')
          .default(7),
        tz: z.string().trim().max(64).optional(),
      })
      .strict(),
  }),
  asyncHandler(async (req: Request, res: Response) => {
    res.set('Cache-Control', 'no-store');
    const q = req.query as unknown as { days: dashboard.OverviewRange; tz?: string };
    res.json(await dashboard.overview(q.days, q.tz));
  }),
);

wacrmRouter.get(
  '/dashboard/activity',
  limiters.wacrmRead,
  asyncHandler(async (_req: Request, res: Response) => {
    res.set('Cache-Control', 'no-store');
    res.json(await dashboard.activity());
  }),
);
