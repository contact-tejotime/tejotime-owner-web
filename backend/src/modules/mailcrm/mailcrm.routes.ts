import { NextFunction, Request, Response, Router } from 'express';
import { env } from '../../config/env';
import { AppError } from '../../domain/errors';

/**
 * MailCRM API (docs/mailcrm.md): the platform owner's cold-email CRM — Quickly's feature set,
 * re-implemented here. Mounted by admin.routes.ts at `/admin/mailcrm` BEHIND requireAdminAuth AND
 * requireOwner: an employee admin gets 403 on every route, and a store owner's token never passes
 * requireAdminAuth. The admin panel's hidden nav item and proxy 404 are presentation; this is the
 * gate.
 *
 * DTOs are camelCase like the rest of TejoTime (CLAUDE.md §16); the admin panel's
 * components/mailcrm/types.ts mirrors them by hand, so a shape change lands on both sides at once.
 *
 * Each area registers its routes from its own file (index.ts imports them in order). A static path
 * must be registered before a `/:id` sibling that would otherwise swallow it.
 */
export const mailcrmRouter = Router();

export const adminId = (req: Request) => req.admin!.id;

/** `development` unlocks Quickly's dev-only endpoints (simulated opens, validate queue, …). */
export function requireDevMode(_req: Request, _res: Response, next: NextFunction): void {
  if (env.MAILCRM_MODE !== 'development') return next(new AppError(404, 'NOT_FOUND', 'Not found'));
  next();
}
