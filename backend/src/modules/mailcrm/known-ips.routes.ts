import { Request, Response } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../../http/async-handler';
import { limiters } from '../../middleware/rate-limit';
import { validate } from '../../middleware/validate';
import { addKnownIp, clientIp, deleteKnownIp, knownIpHeartbeat, listKnownIps } from './known-ips';
import { mailcrmRouter } from './mailcrm.routes';

/** Settings → Known IPs (Quickly's /api/settings/known-ips…). */

const knownIpParam = z.object({ id: z.string().uuid() });
const addKnownIpBody = z.object({ ipAddress: z.string().trim().min(1).max(64), permanent: z.boolean().default(true) }).strict();

mailcrmRouter.get(
  '/settings/known-ips',
  limiters.mailcrmRead,
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await listKnownIps(clientIp(req)));
  }),
);

mailcrmRouter.post(
  '/settings/known-ips',
  limiters.mailcrmWrite,
  validate({ body: addKnownIpBody }),
  asyncHandler(async (req: Request, res: Response) => {
    res.status(201).json(await addKnownIp(req.body.ipAddress, req.body.permanent));
  }),
);

/** The panel calls this as the owner uses it (at most every few hours). */
mailcrmRouter.post(
  '/settings/known-ips/heartbeat',
  limiters.mailcrmPoll,
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await knownIpHeartbeat(clientIp(req)));
  }),
);

mailcrmRouter.delete(
  '/settings/known-ips/:id',
  limiters.mailcrmWrite,
  validate({ params: knownIpParam }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await deleteKnownIp(String(req.params.id)));
  }),
);
