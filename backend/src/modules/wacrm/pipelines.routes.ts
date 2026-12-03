import { Request, Response } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../../http/async-handler';
import { validate } from '../../middleware/validate';
import { limiters } from '../../middleware/rate-limit';
import { wacrmRouter } from './wacrm.routes';
import * as pipelines from './pipelines.service';

/** Pipelines, stages and deals (docs/wacrm.md). */

const idParam = z.object({ id: z.string().uuid() });
const name = z.string().trim().min(1).max(100);
const color = z.string().trim().regex(/^#[0-9a-fA-F]{6}$/, 'a #rrggbb colour');
const stageInput = z.object({ name, color: color.optional(), position: z.number().int().min(0).max(1000).optional() }).strict();

wacrmRouter.get(
  '/pipelines',
  limiters.wacrmRead,
  asyncHandler(async (_req: Request, res: Response) => {
    res.json(await pipelines.listPipelines());
  }),
);

wacrmRouter.post(
  '/pipelines',
  limiters.wacrmWrite,
  validate({ body: z.object({ name, stages: z.array(stageInput).max(30).optional() }).strict() }),
  asyncHandler(async (req: Request, res: Response) => {
    res.status(201).json(await pipelines.createPipeline(req.body));
  }),
);

wacrmRouter.patch(
  '/pipelines/:id',
  limiters.wacrmWrite,
  validate({ params: idParam, body: z.object({ name }).strict() }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await pipelines.renamePipeline(req.params.id, req.body.name));
  }),
);

wacrmRouter.delete(
  '/pipelines/:id',
  limiters.wacrmWrite,
  validate({ params: idParam }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await pipelines.deletePipeline(req.params.id));
  }),
);

wacrmRouter.get(
  '/pipelines/:id/stages',
  limiters.wacrmRead,
  validate({ params: idParam }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await pipelines.listStages(req.params.id));
  }),
);

wacrmRouter.post(
  '/pipelines/:id/stages',
  limiters.wacrmWrite,
  validate({ params: idParam, body: stageInput }),
  asyncHandler(async (req: Request, res: Response) => {
    res.status(201).json(await pipelines.addStage(req.params.id, req.body));
  }),
);

wacrmRouter.put(
  '/pipelines/:id/stages',
  limiters.wacrmWrite,
  validate({
    params: idParam,
    body: z
      .object({
        stages: z
          .array(z.object({ id: z.string().uuid(), name, color, position: z.number().int().min(0).max(1000) }).strict())
          .max(30),
      })
      .strict(),
  }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await pipelines.saveStages(req.params.id, req.body.stages));
  }),
);

wacrmRouter.delete(
  '/stages/:id',
  limiters.wacrmWrite,
  validate({ params: idParam }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await pipelines.deleteStage(req.params.id));
  }),
);

// ---- deals ----

const currency = z
  .string()
  .trim()
  .regex(/^[A-Za-z]{3}$/, 'a 3-letter currency code')
  .transform((c) => c.toUpperCase());
const dealFields = {
  title: z.string().trim().min(1).max(200),
  // Major units, as the CRM's form sends them; stored as minor units.
  value: z.number().min(0).max(1e12),
  currency,
  contact_id: z.string().uuid().nullable(),
  conversation_id: z.string().uuid().nullable(),
  pipeline_id: z.string().uuid(),
  stage_id: z.string().uuid(),
  assigned_to: z.string().uuid().nullable(),
  notes: z.string().max(5000).nullable(),
  expected_close_date: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'a YYYY-MM-DD date')
    .nullable(),
  status: z.enum(['open', 'won', 'lost']),
};

wacrmRouter.get(
  '/deals',
  limiters.wacrmRead,
  validate({ query: z.object({ pipelineId: z.string().uuid().optional(), contactId: z.string().uuid().optional() }).strict() }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await pipelines.listDeals(req.query as { pipelineId?: string; contactId?: string }));
  }),
);

wacrmRouter.post(
  '/deals',
  limiters.wacrmWrite,
  validate({
    body: z
      .object({
        ...dealFields,
        value: dealFields.value.default(0),
        currency: dealFields.currency,
        contact_id: dealFields.contact_id.optional(),
        conversation_id: dealFields.conversation_id.optional(),
        assigned_to: dealFields.assigned_to.optional(),
        notes: dealFields.notes.optional(),
        expected_close_date: dealFields.expected_close_date.optional(),
        status: dealFields.status.optional(),
      })
      .strict(),
  }),
  asyncHandler(async (req: Request, res: Response) => {
    res.status(201).json(await pipelines.createDeal(req.body));
  }),
);

wacrmRouter.patch(
  '/deals/:id',
  limiters.wacrmWrite,
  validate({ params: idParam, body: z.object(dealFields).partial().strict() }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await pipelines.updateDeal(req.params.id, req.body));
  }),
);

wacrmRouter.delete(
  '/deals/:id',
  limiters.wacrmWrite,
  validate({ params: idParam }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await pipelines.deleteDeal(req.params.id));
  }),
);
