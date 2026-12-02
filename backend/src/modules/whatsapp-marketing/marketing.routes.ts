import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../../http/async-handler';
import { validate } from '../../middleware/validate';
import { limiters } from '../../middleware/rate-limit';
import { isoDateSchema } from '../../lib/report-window';
import * as marketing from './marketing.service';
import { MESSAGE_STATUSES, storeFiltersSchema, type StoreFilters } from './store-filters';

/**
 * WhatsApp Messaging API (docs/whatsapp-marketing.md), mounted by admin.routes.ts at
 * `/admin/whatsapp` BEHIND requireAdminAuth AND requireOwner: an employee admin gets 403 on every
 * route here, and a store owner's token never passes requireAdminAuth at all. The admin panel's
 * hidden nav item and notFound() page are presentation; this is the gate.
 */
export const marketingRouter = Router();

const idParam = z.object({ id: z.string().uuid() });
const templateName = z.string().trim().min(1).max(512);

const selectionSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('all'), excludeIds: z.array(z.string().uuid()).max(10_000).default([]) }).strict(),
  z.object({ mode: z.literal('ids'), ids: z.array(z.string().uuid()).min(1).max(10_000) }).strict(),
]);

const audienceSchema = z
  .object({
    templateName,
    filters: storeFiltersSchema.default({}),
    selection: selectionSchema,
  })
  .strict();

const batchSchema = audienceSchema.extend({ requestId: z.string().uuid().optional() }).strict();

const dateRange = { from: isoDateSchema.optional(), to: isoDateSchema.optional() };

const adminId = (req: Request) => req.admin!.id;

// ---- Templates ----

marketingRouter.get(
  '/templates',
  limiters.ownerRead,
  asyncHandler(async (_req: Request, res: Response) => {
    res.json(marketing.listTemplates());
  }),
);

marketingRouter.get(
  '/templates/:name/preview',
  limiters.ownerRead,
  validate({ params: z.object({ name: templateName }), query: z.object({ businessId: z.string().uuid().optional() }) }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await marketing.templatePreview(req.params.name, req.query.businessId as string | undefined));
  }),
);

// ---- Stores, the audience, a test send ----

marketingRouter.get(
  '/stores',
  limiters.ownerRead,
  validate({ query: storeFiltersSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await marketing.listStores(req.query as unknown as StoreFilters));
  }),
);

marketingRouter.post(
  '/audience',
  limiters.ownerRead,
  validate({ body: audienceSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await marketing.resolveAudience(req.body));
  }),
);

marketingRouter.post(
  '/test',
  limiters.whatsappTestSend,
  validate({ body: z.object({ templateName, businessId: z.string().uuid().optional() }).strict() }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await marketing.sendTest(req.admin!.mobile, req.body));
  }),
);

// ---- Batches ----

marketingRouter.post(
  '/batches',
  limiters.whatsappBatchCreate,
  validate({ body: batchSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    res.status(201).json(await marketing.createBatch(adminId(req), req.body));
  }),
);

marketingRouter.get(
  '/batches',
  limiters.ownerRead,
  validate({
    query: z.object({
      template: templateName.optional(),
      ...dateRange,
      status: z.enum(['sending', 'completed', 'cancelled', 'with_failures']).optional(),
    }),
  }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await marketing.listBatches(req.query as marketing.BatchListFilters));
  }),
);

marketingRouter.get(
  '/batches/:id',
  limiters.ownerRead,
  validate({ params: idParam }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await marketing.getBatch(req.params.id));
  }),
);

marketingRouter.get(
  '/batches/:id/messages',
  limiters.ownerRead,
  validate({ params: idParam, query: z.object({ status: z.enum(MESSAGE_STATUSES).optional() }) }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await marketing.batchMessages(req.params.id, req.query.status as string | undefined));
  }),
);

marketingRouter.post(
  '/batches/:id/cancel',
  limiters.ownerWrite,
  validate({ params: idParam }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await marketing.cancelBatch(req.params.id));
  }),
);

// ---- Failed messages ----
// `/failed/count` is registered before nothing that could shadow it; there is no `/failed/:id`.

marketingRouter.get(
  '/failed',
  limiters.ownerRead,
  validate({ query: z.object({ template: templateName.optional(), ...dateRange }) }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await marketing.listFailed(req.query as marketing.FailedFilters));
  }),
);

marketingRouter.get(
  '/failed/count',
  limiters.ownerRead,
  asyncHandler(async (_req: Request, res: Response) => {
    res.json(await marketing.failedCount());
  }),
);

marketingRouter.post(
  '/failed/retry',
  limiters.whatsappBatchCreate,
  validate({ body: z.object({ messageIds: z.array(z.string().uuid()).min(1).max(1000) }).strict() }),
  asyncHandler(async (req: Request, res: Response) => {
    res.status(201).json(await marketing.retryFailed(adminId(req), req.body.messageIds));
  }),
);

// ---- One store ----

marketingRouter.get(
  '/businesses/:id/messages',
  limiters.ownerRead,
  validate({ params: idParam, query: z.object({ limit: z.coerce.number().int().min(1).max(50).default(5) }) }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await marketing.storeWhatsApp(req.params.id, Number(req.query.limit ?? 5)));
  }),
);

marketingRouter.put(
  '/stores/:id/invalid',
  limiters.ownerWrite,
  validate({ params: idParam, body: z.object({ invalid: z.boolean() }).strict() }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await marketing.setInvalid(req.params.id, req.body.invalid));
  }),
);

marketingRouter.put(
  '/stores/:id/whatsapp-phone',
  limiters.ownerWrite,
  validate({
    params: idParam,
    body: z.object({ phone: z.string().trim().max(32).nullable() }).strict(),
  }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await marketing.setWhatsAppPhone(req.params.id, req.body.phone));
  }),
);
