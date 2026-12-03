import { Request, Response } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../../http/async-handler';
import { validate } from '../../middleware/validate';
import { limiters } from '../../middleware/rate-limit';
import { wacrmRouter } from './wacrm.routes';
import * as contacts from './contacts.service';

/**
 * Contacts (docs/wacrm.md): the stores, read-only. There is deliberately no POST, PUT or DELETE
 * on a contact: a store's details belong to the store (client 2026-12-02). Tags, notes and custom
 * values about a store are catalog.routes.ts.
 */

/** `a,b` or `?x=a&x=b` → a list of uuids. */
const uuidList = z
  .union([z.string(), z.array(z.string())])
  .transform((v) => (Array.isArray(v) ? v : v.split(',')).map((s) => s.trim()).filter(Boolean))
  .pipe(z.array(z.string().uuid()).max(200));

wacrmRouter.get(
  '/contacts',
  limiters.wacrmRead,
  validate({
    query: z
      .object({
        search: z.string().max(200).optional(),
        tagIds: uuidList.optional(),
        ids: uuidList.optional(),
        page: z.coerce.number().int().min(1).max(100_000).optional(),
        pageSize: z.coerce.number().int().min(1).max(200).optional(),
      })
      .strict(),
  }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await contacts.listContacts(req.query as contacts.ContactQuery));
  }),
);

wacrmRouter.get(
  '/contacts/:id',
  limiters.wacrmRead,
  validate({ params: z.object({ id: z.string().uuid() }) }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await contacts.getContact(req.params.id));
  }),
);
