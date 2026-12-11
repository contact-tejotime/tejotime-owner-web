import { Request, Response } from 'express';
import { asyncHandler } from '../../http/async-handler';
import { limiters } from '../../middleware/rate-limit';
import { validate } from '../../middleware/validate';
import { MAILCRM_EVENTS } from './events';
import { mailcrmRouter } from './mailcrm.routes';
import { createWebhook, deleteWebhook, listWebhooks, simulateWebhookEvent, testWebhook, updateWebhook } from './webhooks';
import { createWebhookBody, simulateEventBody, updateWebhookBody, webhookParam } from './webhooks.schemas';

/** Settings → Webhooks (Quickly's /api/settings/webhooks…). `events` comes before `/:id`. */

mailcrmRouter.get(
  '/settings/webhooks/events',
  limiters.mailcrmRead,
  asyncHandler(async (_req: Request, res: Response) => {
    res.json({ events: MAILCRM_EVENTS });
  }),
);

/** A plain list, newest first, as Quickly. */
mailcrmRouter.get(
  '/settings/webhooks',
  limiters.mailcrmRead,
  asyncHandler(async (_req: Request, res: Response) => {
    res.json(await listWebhooks());
  }),
);

mailcrmRouter.post(
  '/settings/webhooks',
  limiters.mailcrmWrite,
  validate({ body: createWebhookBody }),
  asyncHandler(async (req: Request, res: Response) => {
    res.status(201).json(await createWebhook(req.body));
  }),
);

mailcrmRouter.patch(
  '/settings/webhooks/:id',
  limiters.mailcrmWrite,
  validate({ params: webhookParam, body: updateWebhookBody }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await updateWebhook(String(req.params.id), req.body));
  }),
);

mailcrmRouter.delete(
  '/settings/webhooks/:id',
  limiters.mailcrmWrite,
  validate({ params: webhookParam }),
  asyncHandler(async (req: Request, res: Response) => {
    await deleteWebhook(String(req.params.id));
    res.json({ ok: true });
  }),
);

/** Sends a real request now, so a probe. */
mailcrmRouter.post(
  '/settings/webhooks/:id/test',
  limiters.mailcrmProbe,
  validate({ params: webhookParam }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await testWebhook(String(req.params.id)));
  }),
);

mailcrmRouter.post(
  '/settings/webhooks/:id/test-event',
  limiters.mailcrmProbe,
  validate({ params: webhookParam, body: simulateEventBody }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await simulateWebhookEvent(String(req.params.id), req.body.event));
  }),
);
