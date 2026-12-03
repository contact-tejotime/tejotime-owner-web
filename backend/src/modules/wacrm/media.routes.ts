import { Request, Response } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../../http/async-handler';
import { validate } from '../../middleware/validate';
import { limiters } from '../../middleware/rate-limit';
import { wacrmRouter } from './wacrm.routes';
import * as media from './media.service';

/**
 * WACRM chat media (docs/wacrm.md). Owner-only like every WACRM route: these files are private
 * conversations, so they are never on the public /media path.
 */

wacrmRouter.post(
  '/uploads/sign',
  limiters.wacrmUpload,
  validate({
    body: z
      .object({
        contentType: z.string().trim().min(3).max(200),
        size: z.coerce.number().int().min(1),
      })
      .strict(),
  }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await media.signChatUpload(req.body));
  }),
);

// Registered before `/media/*`, which would otherwise read "meta/<id>" as a key.
wacrmRouter.get(
  '/media/meta/:mediaId',
  limiters.wacrmRead,
  validate({ params: z.object({ mediaId: z.string().regex(/^[A-Za-z0-9_\-.]{1,200}$/) }) }),
  asyncHandler(async (req: Request, res: Response) => {
    const file = await media.metaMediaBytes(req.params.mediaId);
    res.set('Content-Type', file.contentType);
    res.set('Cache-Control', 'private, max-age=300');
    if (file.filename) res.set('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(file.filename)}`);
    res.send(file.bytes);
  }),
);

wacrmRouter.get(
  '/media/*',
  limiters.wacrmRead,
  asyncHandler(async (req: Request, res: Response) => {
    const key = decodeURIComponent((req.params as Record<string, string>)[0] ?? '');
    const signed = await media.signedMediaUrl(key);
    // The signature lives 5 minutes; the browser may reuse this redirect for one.
    res.set('Cache-Control', 'private, max-age=60');
    res.redirect(302, signed);
  }),
);
