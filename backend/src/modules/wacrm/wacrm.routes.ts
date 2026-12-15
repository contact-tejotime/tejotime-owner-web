import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../../http/async-handler';
import { validate } from '../../middleware/validate';
import { limiters } from '../../middleware/rate-limit';
import { AppError } from '../../domain/errors';
import { wacrmAi } from '../../integrations/wacrm-ai';
import { tryAutoReply } from './auto-reply.service';
import * as session from './session.service';

/**
 * WACRM API (docs/wacrm.md): the platform owner's WhatsApp CRM, moved from its own Supabase app
 * into TejoTime. Mounted by admin.routes.ts at `/admin/wacrm` BEHIND requireAdminAuth AND
 * requireOwner: an employee admin gets 403 on every route here, and a store owner's token never
 * passes requireAdminAuth at all. The admin panel's hidden nav item and proxy 403 are presentation;
 * this is the gate.
 *
 * Responses use the CRM's own snake_case row shapes (its types/index.ts), not TejoTime's camelCase
 * DTOs: the CRM's screens were moved as they were, and every field they read is named here exactly
 * as they read it. A deliberate exception to CLAUDE.md §16, scoped to this router.
 *
 * Each area registers its routes from its own file; this one holds the session reads.
 */
export const wacrmRouter = Router();

export const adminId = (req: Request) => req.admin!.id;

wacrmRouter.get(
  '/me',
  limiters.wacrmRead,
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await session.me(adminId(req)));
  }),
);

wacrmRouter.get(
  '/health',
  limiters.wacrmRead,
  asyncHandler(async (_req: Request, res: Response) => {
    res.json(await session.health());
  }),
);

wacrmRouter.get(
  '/members',
  limiters.wacrmRead,
  asyncHandler(async (_req: Request, res: Response) => {
    res.json(await session.members());
  }),
);

wacrmRouter.get(
  '/settings',
  limiters.wacrmRead,
  asyncHandler(async (_req: Request, res: Response) => {
    res.json(await session.getSettings());
  }),
);

const settingsSchema = z
  .object({
    default_currency: z
      .string()
      .trim()
      .regex(/^[A-Za-z]{3}$/, 'a 3-letter currency code')
      .transform((v) => v.toUpperCase())
      .optional(),
    reply_target_minutes: z.coerce.number().int().min(1).max(1440).optional(),
    auto_reply_enabled: z.boolean().optional(),
    // Retired with the fixed text (0061): still accepted from a panel tab opened before the deploy.
    auto_reply_text: z.string().trim().max(1024).optional(),
    // 0 = the AI answers right after the store's message (client 2026-12-04).
    auto_reply_delay_minutes: z.coerce.number().int().min(0).max(1440).optional(),
  })
  .strict();

wacrmRouter.put(
  '/settings',
  limiters.wacrmWrite,
  validate({ body: settingsSchema }),
  asyncHandler(async (req: Request, res: Response) => {
    res.json(await session.updateSettings(req.body));
  }),
);

const tryAutoReplySchema = z.object({ text: z.string().trim().min(1).max(1000) }).strict();

/**
 * Settings → Inbox → "Try a message" (docs/wacrm.md §6a): what the AI auto-reply would do with one
 * store message. Sends nothing and stores nothing; each try is a model call, hence its own limiter.
 */
wacrmRouter.post(
  '/auto-reply/try',
  limiters.wacrmAiTry,
  validate({ body: tryAutoReplySchema }),
  asyncHandler(async (req: Request, res: Response) => {
    if (!wacrmAi.configured) throw new AppError(503, 'AI_NOT_CONFIGURED', session.AI_NOT_CONFIGURED_MESSAGE);
    const decision = await tryAutoReply(req.body.text);
    if (decision === 'busy') throw new AppError(503, 'AI_BUSY', 'The AI is busy right now (its rate limit). Try again in a minute.');
    if (!decision) throw new AppError(502, 'AI_UNAVAILABLE', 'The AI did not give a usable answer. Try again.');
    res.json({
      action: decision.action,
      kind: decision.kind,
      reply: decision.action === 'reply' ? decision.text : '',
      reason: decision.action === 'rejected' ? decision.reason : null,
    });
  }),
);
