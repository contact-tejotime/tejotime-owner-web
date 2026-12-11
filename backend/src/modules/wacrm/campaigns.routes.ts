import { Request, Response } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../../http/async-handler';
import { validate } from '../../middleware/validate';
import { limiters } from '../../middleware/rate-limit';
import { adminId, wacrmRouter } from './wacrm.routes';
import * as campaigns from './campaigns.service';
import {
  audienceBody,
  batchParams,
  createBody,
  editNumberBody,
  idParam,
  recipientParams,
  recipientsQuery,
  recipientStatuses,
  retryBody,
  scheduleBody,
  sendBody,
  updateBody,
} from './campaigns.schemas';

/**
 * Campaigns (docs/wacrm.md "Campaigns"). Like every WACRM route these sit behind requireOwner
 * (admin.routes.ts): only the platform owner reaches them. Creating, sending a batch and retrying
 * can message many stores, so they share WhatsApp Messaging's batch bucket (30 an hour per admin),
 * as a broadcast's send does.
 */

wacrmRouter.get(
  '/campaigns',
  limiters.wacrmRead,
  asyncHandler(async (_req: Request, res: Response) => {
    res.json(await campaigns.listCampaigns());
  }),
);

// Before `/campaigns/:id`, which would read "audience" as an id (and 400 on it).
wacrmRouter.post(
  '/campaigns/audience',
  limiters.wacrmRead,
  validate({ body: audienceBody }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(
      await campaigns.previewAudience({
        contactIds: req.body.contactIds,
        templateId: req.body.template_id,
        skipAlreadyReceived: req.body.skipAlreadyReceived,
        withStores: req.body.withStores === true,
        withOrder: req.body.withOrder === true,
      }),
    );
  }),
);

wacrmRouter.get(
  '/campaigns/daily-cap',
  limiters.wacrmRead,
  asyncHandler(async (_req: Request, res: Response) => {
    res.json(await campaigns.dailyCapStatus());
  }),
);

wacrmRouter.post(
  '/campaigns',
  limiters.whatsappBatchCreate,
  validate({ body: createBody }),
  asyncHandler(async (req: Request, res: Response) => {
    res.status(201).json(await campaigns.createCampaign(adminId(req), req.body as z.infer<typeof createBody>));
  }),
);

wacrmRouter.get(
  '/campaigns/:id',
  limiters.wacrmRead,
  validate({ params: idParam }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await campaigns.getCampaign(req.params.id));
  }),
);

wacrmRouter.patch(
  '/campaigns/:id',
  limiters.wacrmWrite,
  validate({ params: idParam, body: updateBody }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await campaigns.updateCampaign(req.params.id, req.body));
  }),
);

wacrmRouter.patch(
  '/campaigns/:id/schedule',
  limiters.wacrmWrite,
  validate({ params: idParam, body: scheduleBody }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await campaigns.updateSchedule(req.params.id, req.body as z.infer<typeof scheduleBody>));
  }),
);

wacrmRouter.get(
  '/campaigns/:id/prefill',
  limiters.wacrmRead,
  validate({ params: idParam }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await campaigns.prefill(req.params.id));
  }),
);

wacrmRouter.get(
  '/campaigns/:id/recipients',
  limiters.wacrmRead,
  validate({
    params: idParam,
    query: recipientsQuery,
  }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(
      await campaigns.listRecipients(req.params.id, {
        batchId: req.query.batchId as string | undefined,
        status: req.query.status as (typeof recipientStatuses)[number] | undefined,
      }),
    );
  }),
);

wacrmRouter.get(
  '/campaigns/:id/batches/:batchId/quota',
  limiters.wacrmRead,
  validate({ params: batchParams }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await campaigns.batchQuota(req.params.id, req.params.batchId));
  }),
);

wacrmRouter.post(
  '/campaigns/:id/batches/:batchId/send',
  limiters.whatsappBatchCreate,
  validate({
    params: batchParams,
    body: sendBody,
  }),
  asyncHandler(async (req: Request, res: Response) => {
    const result = await campaigns.sendBatch(req.params.id, req.params.batchId, {
      limit: req.body.limit,
      adminId: adminId(req),
    });
    res.json({ ...(await campaigns.getCampaign(req.params.id)), result });
  }),
);

for (const action of ['pause', 'resume', 'cancel'] as const) {
  wacrmRouter.post(
    `/campaigns/:id/${action}`,
    limiters.wacrmWrite,
    validate({ params: idParam }),
    asyncHandler(async (req: Request, res: Response) => {
      const fn = action === 'pause' ? campaigns.pauseCampaign : action === 'resume' ? campaigns.resumeCampaign : campaigns.cancelCampaign;
      res.json(await fn(req.params.id));
    }),
  );
}

wacrmRouter.post(
  '/campaigns/:id/retry',
  limiters.whatsappBatchCreate,
  validate({
    params: idParam,
    body: retryBody,
  }),
  asyncHandler(async (req: Request, res: Response) => {
    const result = await campaigns.retry(req.params.id, req.body, adminId(req));
    res.json({ ...(await campaigns.getCampaign(req.params.id)), result });
  }),
);

wacrmRouter.post(
  '/campaigns/:id/recipients/:rid/mark-invalid',
  limiters.wacrmWrite,
  validate({ params: recipientParams }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await campaigns.markInvalid(req.params.id, req.params.rid));
  }),
);

wacrmRouter.put(
  '/campaigns/:id/recipients/:rid/whatsapp-number',
  limiters.wacrmWrite,
  validate({ params: recipientParams, body: editNumberBody }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await campaigns.editNumber(req.params.id, req.params.rid, req.body.phone));
  }),
);
