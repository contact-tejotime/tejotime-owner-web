import { Request, Response } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../../http/async-handler';
import { validate } from '../../middleware/validate';
import { limiters } from '../../middleware/rate-limit';
import { wacrmRouter } from './wacrm.routes';
import * as templates from './templates.service';

/**
 * The template manager (docs/wacrm.md). The body is the CRM's TemplatePayload; zod checks only its
 * shape, and lib/wacrm-templates.ts applies Meta's rules with the CRM's own messages.
 */

const idParam = z.object({ id: z.string().uuid() });
const text = (max: number) => z.string().max(max);

const button = z.discriminatedUnion('type', [
  z.object({ type: z.literal('QUICK_REPLY'), text: text(100) }).strict(),
  z.object({ type: z.literal('URL'), text: text(100), url: text(2000), example: text(2000).optional() }).strict(),
  z.object({ type: z.literal('PHONE_NUMBER'), text: text(100), phone_number: text(30) }).strict(),
  z.object({ type: z.literal('COPY_CODE'), text: text(100), example: text(100) }).strict(),
]);

const templateBody = z
  .object({
    name: text(512),
    category: z.enum(['Marketing', 'Utility', 'Authentication']),
    language: text(20),
    header_type: z.enum(['text', 'image', 'video', 'document']).optional(),
    header_content: text(200).optional(),
    header_media_url: text(2000).optional(),
    body_text: text(2000),
    footer_text: text(200).optional(),
    buttons: z.array(button).max(20).optional(),
    sample_values: z
      .object({ body: z.array(text(1000)).max(50).optional(), header: z.array(text(200)).max(5).optional() })
      .strict()
      .optional(),
  })
  .strict();

wacrmRouter.get(
  '/templates',
  limiters.wacrmRead,
  asyncHandler(async (_req: Request, res: Response) => {
    res.json(await templates.listTemplates());
  }),
);

// Before `/templates/:id`, which would read "sync" as an id.
wacrmRouter.post(
  '/templates/sync',
  limiters.wacrmTemplateWrite,
  asyncHandler(async (_req: Request, res: Response) => {
    res.json(await templates.syncTemplates());
  }),
);

wacrmRouter.post(
  '/templates',
  limiters.wacrmTemplateWrite,
  validate({ body: templateBody }),
  asyncHandler(async (req: Request, res: Response) => {
    res.status(201).json(await templates.submitTemplate(req.body));
  }),
);

wacrmRouter.patch(
  '/templates/:id',
  limiters.wacrmTemplateWrite,
  validate({ params: idParam, body: templateBody }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await templates.editTemplate(req.params.id, req.body));
  }),
);

wacrmRouter.delete(
  '/templates/:id',
  limiters.wacrmTemplateWrite,
  validate({ params: idParam }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await templates.deleteTemplate(req.params.id));
  }),
);
