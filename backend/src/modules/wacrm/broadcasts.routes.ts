import { Request, Response } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../../http/async-handler';
import { validate } from '../../middleware/validate';
import { limiters } from '../../middleware/rate-limit';
import { adminId, wacrmRouter } from './wacrm.routes';
import * as broadcasts from './broadcasts.service';

/**
 * Broadcasts (docs/wacrm.md "Broadcasts"). Sending one, or retrying its failures, can message every
 * store on the platform, so those share WhatsApp Messaging's batch bucket (30 an hour per admin).
 */

const idParam = z.object({ id: z.string().uuid() });
const uuid = z.string().uuid();

// The CRM's AudienceConfig. Its 'csv' type is gone: contacts are stores. Numbers that are not
// stores come as `typedNumbers` (2026-12-10), as typed; the service normalises and judges them.
const audience = z
  .object({
    type: z.enum(['all', 'tags', 'custom_field']),
    tagIds: z.array(uuid).max(100).optional(),
    customField: z
      .object({ fieldId: uuid, operator: z.enum(['is', 'is_not', 'contains']), value: z.string().max(500) })
      .strict()
      .optional(),
    excludeTagIds: z.array(uuid).max(100).optional(),
    // The stores ticked in the wizard's list. Bounded like a broadcast (5,000 stores).
    contactIds: z.array(uuid).max(5000).optional(),
    // Numbers typed into the wizard. At most 1,000 a broadcast: a new sender's daily limit is far less.
    typedNumbers: z.array(z.string().trim().min(1).max(32)).max(1000, 'At most 1,000 typed numbers').optional(),
  })
  .strict();

const variables = z
  .record(
    z.string().regex(/^[A-Za-z0-9_]{1,64}$/, 'a placeholder name'),
    z
      .object({
        type: z.enum(['static', 'field', 'custom_field']),
        value: z.string().max(1024),
        // What a typed number gets for a store detail it has none of (lib/wacrm-broadcast.ts).
        fallback: z.string().trim().max(60).optional(),
      })
      .strict(),
  )
  .refine((v) => Object.keys(v).length <= 60, 'At most 60 placeholders');

const broadcastBody = z
  .object({
    mode: z.enum(['draft', 'send']),
    name: z.string().trim().min(1, 'Give the broadcast a name').max(200),
    template_id: uuid,
    audience,
    variables: variables.default({}),
    headerMediaUrl: z.string().trim().max(2048).nullable().optional(),
    requestId: uuid.optional(),
  })
  .strict();

wacrmRouter.get(
  '/broadcasts',
  limiters.wacrmRead,
  asyncHandler(async (_req: Request, res: Response) => {
    res.json(await broadcasts.listBroadcasts());
  }),
);

// Before `/broadcasts/:id`, which would read "audience" as an id.
wacrmRouter.post(
  '/broadcasts/audience',
  limiters.wacrmRead,
  // withStores: also list the stores the audience matches, for the wizard's tick list.
  // template_id: also Meta's estimated charge for the template's category (the Send step's cost).
  validate({ body: z.object({ audience, withStores: z.boolean().optional(), template_id: uuid.optional() }).strict() }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(
      await broadcasts.previewAudience(req.body.audience, {
        withStores: req.body.withStores === true,
        templateId: req.body.template_id,
      }),
    );
  }),
);

wacrmRouter.post(
  '/broadcasts',
  limiters.whatsappBatchCreate,
  validate({ body: broadcastBody }),
  asyncHandler(async (req: Request, res: Response) => {
    const { mode, ...input } = req.body as z.infer<typeof broadcastBody>;
    const out = mode === 'draft' ? await broadcasts.saveDraft(adminId(req), input) : await broadcasts.sendNew(adminId(req), input);
    res.status(201).json(out);
  }),
);

wacrmRouter.get(
  '/broadcasts/:id',
  limiters.wacrmRead,
  validate({ params: idParam }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await broadcasts.getBroadcast(req.params.id));
  }),
);

wacrmRouter.get(
  '/broadcasts/:id/recipients',
  limiters.wacrmRead,
  validate({
    params: idParam,
    query: z
      .object({ status: z.enum(['pending', 'sent', 'delivered', 'read', 'replied', 'failed', 'skipped', 'cancelled']).optional() })
      .strict(),
  }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await broadcasts.listRecipients(req.params.id, req.query.status as Parameters<typeof broadcasts.listRecipients>[1]));
  }),
);

wacrmRouter.post(
  '/broadcasts/:id/send',
  limiters.whatsappBatchCreate,
  validate({ params: idParam }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await broadcasts.sendDraft(req.params.id));
  }),
);

wacrmRouter.post(
  '/broadcasts/:id/cancel',
  limiters.wacrmWrite,
  validate({ params: idParam }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await broadcasts.cancelBroadcast(req.params.id));
  }),
);

wacrmRouter.post(
  '/broadcasts/:id/retry-failed',
  limiters.whatsappBatchCreate,
  validate({ params: idParam }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await broadcasts.retryFailed(req.params.id));
  }),
);

wacrmRouter.delete(
  '/broadcasts/:id',
  limiters.wacrmWrite,
  validate({ params: idParam }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await broadcasts.deleteBroadcast(req.params.id));
  }),
);
