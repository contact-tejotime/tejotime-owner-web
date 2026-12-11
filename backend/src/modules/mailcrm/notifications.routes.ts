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

const listQuery = z
  .object({
    unreadOnly: bool.default(false),
    limit: z.coerce.number().int().min(1).max(200).default(50),
    offset: z.coerce.number().int().min(0).default(0),
    q: z.string().max(200).optional(),
    category: z.enum(Object.keys(NOTIFICATION_CATEGORIES) as [keyof typeof NOTIFICATION_CATEGORIES]).optional(),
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
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await markAllRead(adminId(req)));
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
