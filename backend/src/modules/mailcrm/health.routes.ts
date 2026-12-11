import { Request, Response } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../../http/async-handler';
import { validate } from '../../middleware/validate';
import { limiters } from '../../middleware/rate-limit';
import { mailcrmRouter } from './mailcrm.routes';
import { systemHealth } from './health.service';

/** Quickly's GET /api/system-health under /admin/mailcrm/health. POST /health/queue-mode lives with the queue-engine settings. */

const healthQuery = z
  .object({ refresh: z.preprocess((v) => (v === 'true' || v === '1' ? true : v === 'false' || v === '0' ? false : v), z.boolean()).default(false) })
  .strict();

mailcrmRouter.get(
  '/health',
  limiters.mailcrmPoll,
  validate({ query: healthQuery }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await systemHealth((req.query as unknown as { refresh: boolean }).refresh));
  }),
);
