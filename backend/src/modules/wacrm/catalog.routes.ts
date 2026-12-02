import { Request, Response } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../../http/async-handler';
import { validate } from '../../middleware/validate';
import { limiters } from '../../middleware/rate-limit';
import { adminId, wacrmRouter } from './wacrm.routes';
import * as catalog from './catalog.service';

/** Tags, custom fields and values, notes and quick replies (docs/wacrm.md). */

const idParam = z.object({ id: z.string().uuid() });
const color = z.string().trim().regex(/^#[0-9a-fA-F]{6}$/, 'a #rrggbb colour');
const name = z.string().trim().min(1).max(60);
const tagIdBody = z.object({ tag_id: z.string().uuid() }).strict();

// ---- tags ----

wacrmRouter.get(
  '/tags',
  limiters.wacrmRead,
  asyncHandler(async (_req: Request, res: Response) => {
    res.json(await catalog.listTags());
  }),
);

wacrmRouter.post(
  '/tags',
  limiters.wacrmWrite,
  validate({ body: z.object({ name, color: color.optional() }).strict() }),
  asyncHandler(async (req: Request, res: Response) => {
    res.status(201).json(await catalog.createTag(adminId(req), req.body));
  }),
);

wacrmRouter.put(
  '/tags/:id',
  limiters.wacrmWrite,
  validate({ params: idParam, body: z.object({ name: name.optional(), color: color.optional() }).strict() }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await catalog.updateTag(req.params.id, req.body));
  }),
);

wacrmRouter.delete(
  '/tags/:id',
  limiters.wacrmWrite,
  validate({ params: idParam }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await catalog.deleteTag(req.params.id));
  }),
);

// ---- custom fields ----

const fieldType = z.enum(['text', 'number', 'date', 'select', 'email', 'phone', 'url', 'boolean', 'textarea']);
const fieldName = z.string().trim().min(1).max(80);

wacrmRouter.get(
  '/custom-fields',
  limiters.wacrmRead,
  asyncHandler(async (_req: Request, res: Response) => {
    res.json(await catalog.listCustomFields());
  }),
);

wacrmRouter.post(
  '/custom-fields',
  limiters.wacrmWrite,
  validate({
    body: z
      .object({ field_name: fieldName, field_type: fieldType.optional(), field_options: z.record(z.unknown()).nullable().optional() })
      .strict(),
  }),
  asyncHandler(async (req: Request, res: Response) => {
    res.status(201).json(await catalog.createCustomField(req.body));
  }),
);

wacrmRouter.put(
  '/custom-fields/:id',
  limiters.wacrmWrite,
  validate({
    params: idParam,
    body: z
      .object({
        field_name: fieldName.optional(),
        field_type: fieldType.optional(),
        field_options: z.record(z.unknown()).nullable().optional(),
      })
      .strict(),
  }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await catalog.updateCustomField(req.params.id, req.body));
  }),
);

wacrmRouter.delete(
  '/custom-fields/:id',
  limiters.wacrmWrite,
  validate({ params: idParam }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await catalog.deleteCustomField(req.params.id));
  }),
);

// ---- a store's tags, custom values and notes ----

wacrmRouter.get(
  '/contacts/:id/tags',
  limiters.wacrmRead,
  validate({ params: idParam }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await catalog.contactTags(req.params.id));
  }),
);

wacrmRouter.post(
  '/contacts/:id/tags',
  limiters.wacrmWrite,
  validate({ params: idParam, body: tagIdBody }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await catalog.addContactTag(req.params.id, req.body.tag_id));
  }),
);

wacrmRouter.delete(
  '/contacts/:id/tags',
  limiters.wacrmWrite,
  validate({ params: idParam, body: tagIdBody }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await catalog.removeContactTag(req.params.id, req.body.tag_id));
  }),
);

wacrmRouter.get(
  '/contacts/:id/custom-values',
  limiters.wacrmRead,
  validate({ params: idParam }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await catalog.contactCustomValues(req.params.id));
  }),
);

wacrmRouter.put(
  '/contacts/:id/custom-values',
  limiters.wacrmWrite,
  validate({
    params: idParam,
    body: z
      .object({
        values: z
          .array(z.object({ custom_field_id: z.string().uuid(), value: z.string().max(2000).nullable() }).strict())
          .max(200),
      })
      .strict(),
  }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await catalog.saveContactCustomValues(req.params.id, req.body.values));
  }),
);

wacrmRouter.get(
  '/contacts/:id/notes',
  limiters.wacrmRead,
  validate({ params: idParam }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await catalog.listNotes(req.params.id));
  }),
);

wacrmRouter.post(
  '/contacts/:id/notes',
  limiters.wacrmWrite,
  validate({ params: idParam, body: z.object({ note_text: z.string().trim().min(1).max(5000) }).strict() }),
  asyncHandler(async (req: Request, res: Response) => {
    res.status(201).json(await catalog.addNote(adminId(req), req.params.id, req.body.note_text));
  }),
);

wacrmRouter.delete(
  '/notes/:id',
  limiters.wacrmWrite,
  validate({ params: idParam }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await catalog.deleteNote(req.params.id));
  }),
);

// ---- quick replies (the body is checked by the service, with the CRM's own messages) ----

const quickReplyBody = z
  .object({
    title: z.string().max(200).optional(),
    kind: z.enum(['text', 'interactive']).optional(),
    content_text: z.string().max(4096).nullable().optional(),
    interactive_payload: z.unknown().optional(),
  })
  .strict();

wacrmRouter.get(
  '/quick-replies',
  limiters.wacrmRead,
  asyncHandler(async (_req: Request, res: Response) => {
    res.json(await catalog.listQuickReplies());
  }),
);

wacrmRouter.post(
  '/quick-replies',
  limiters.wacrmWrite,
  validate({ body: quickReplyBody }),
  asyncHandler(async (req: Request, res: Response) => {
    res.status(201).json(await catalog.createQuickReply(adminId(req), req.body));
  }),
);

wacrmRouter.patch(
  '/quick-replies/:id',
  limiters.wacrmWrite,
  validate({ params: idParam, body: quickReplyBody }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await catalog.updateQuickReply(req.params.id, req.body));
  }),
);

wacrmRouter.delete(
  '/quick-replies/:id',
  limiters.wacrmWrite,
  validate({ params: idParam }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await catalog.deleteQuickReply(req.params.id));
  }),
);
