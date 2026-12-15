import { Request, Response } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../../http/async-handler';
import { validate } from '../../middleware/validate';
import { limiters } from '../../middleware/rate-limit';
import { Errors } from '../../domain/errors';
import { mailcrmRouter } from './mailcrm.routes';
import { MAILCRM_EVENTS } from './events';
import {
  deleteNotification,
  deleteNotifications,
  getNotificationConfig,
  listNotifications,
  markAllRead,
  markRead,
  NOTIFICATION_CATEGORIES,
  saveNotificationConfig,
  unreadCount,
} from './notifications.service';

/** The notification centre (Quickly's /api/notifications) under /admin/mailcrm/notifications, per owner. */

const bool = z.preprocess((v) => (v === 'true' ? true : v === 'false' ? false : v), z.boolean());

const category = z.enum(Object.keys(NOTIFICATION_CATEGORIES) as [keyof typeof NOTIFICATION_CATEGORIES]);
const event = z.enum(MAILCRM_EVENTS);

const listQuery = z
  .object({
    unreadOnly: bool.default(false),
    limit: z.coerce.number().int().min(1).max(200).default(50),
    offset: z.coerce.number().int().min(0).default(0),
    q: z.string().max(200).optional(),
    category: category.optional(),
    event: event.optional(),
  })
  .strict();

// No body (n8n's "Mark All Read", older panels) still marks every notification read.
const readAllBody = z.preprocess(
  (v) => v ?? {},
  z
    .object({
      q: z.string().max(200).optional(),
      category: category.optional(),
      event: event.optional(),
    })
    .strict(),
);

// The type is required: "Delete these" never means "delete everything".
const bulkDeleteBody = z
  .object({
    event,
    q: z.string().max(200).optional(),
    unreadOnly: z.boolean().default(false),
  })
  .strict();

const idParam = z.object({ id: z.string().uuid() });

const configBody = z
  .object({
    enabled: z.boolean().default(false),
    notificationEmail: z.union([z.literal(''), z.string().trim().max(320).email()]).default(''),
    events: z.array(z.string().max(64)).max(MAILCRM_EVENTS.length).default([]),
    rateLimitPerHour: z.number().int().min(1).max(100).default(10),
    senderMailboxId: z.string().uuid().nullable().default(null),
  })
  .strict();

function adminId(req: Request): string {
  const id = req.admin?.id;
  if (!id) throw Errors.forbidden('Owner access required');
  return id;
}

mailcrmRouter.get(
  '/notifications',
  limiters.mailcrmPoll,
  validate({ query: listQuery }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await listNotifications(adminId(req), req.query as any));
  }),
);

mailcrmRouter.get(
  '/notifications/unread-count',
  limiters.mailcrmPoll,
  asyncHandler(async (req: Request, res: Response) => {
    res.json({ unread: await unreadCount(adminId(req)) });
  }),
);

mailcrmRouter.post(
  '/notifications/read-all',
  limiters.mailcrmWrite,
  validate({ body: readAllBody }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await markAllRead(adminId(req), req.body));
  }),
);

mailcrmRouter.post(
  '/notifications/bulk-delete',
  limiters.mailcrmWrite,
  validate({ body: bulkDeleteBody }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await deleteNotifications(adminId(req), req.body));
  }),
);

mailcrmRouter.get(
  '/notifications/config',
  limiters.mailcrmRead,
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await getNotificationConfig(adminId(req)));
  }),
);

mailcrmRouter.put(
  '/notifications/config',
  limiters.mailcrmWrite,
  validate({ body: configBody }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await saveNotificationConfig(adminId(req), req.body));
  }),
);

mailcrmRouter.patch(
  '/notifications/:id/read',
  limiters.mailcrmWrite,
  validate({ params: idParam }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await markRead(adminId(req), String(req.params.id)));
  }),
);

mailcrmRouter.delete(
  '/notifications/:id',
  limiters.mailcrmWrite,
  validate({ params: idParam }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await deleteNotification(adminId(req), String(req.params.id)));
  }),
);
