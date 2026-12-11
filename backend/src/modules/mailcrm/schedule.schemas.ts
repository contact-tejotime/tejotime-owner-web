import { z } from 'zod';

/** Request shapes for the Schedule page and a campaign's Queue tab (docs/mailcrm.md §API). */

const flag = (fallback: boolean) =>
  z
    .enum(['true', 'false', '1', '0'])
    .optional()
    .transform((v) => (v === undefined ? fallback : v === 'true' || v === '1'));

const common = {
  limit: z.coerce.number().int().min(1).max(5000).default(1000),
  offset: z.coerce.number().int().min(0).default(0),
  includeBody: flag(false),
  campaignId: z.string().uuid().optional(),
  q: z.string().trim().max(200).optional().transform((v) => v || undefined),
};

/** `daysBack` 0 = everything (Quickly's days_back). */
export const sentQuery = z.object({
  ...common,
  daysBack: z.coerce.number().int().min(0).max(3650).default(30),
  includeEvents: flag(false),
});

/** `daysAhead` 0 = everything still to come. */
export const scheduledQuery = z.object({
  ...common,
  daysAhead: z.coerce.number().int().min(0).max(3650).default(30),
});

export const logParam = z.object({ id: z.string().uuid() });
export const slotParam = z.object({ id: z.string().uuid() });

export const recalcAllQuery = z.object({ sync: flag(false) });

export const simulateEventBody = z.object({ ip: z.string().trim().max(64).optional() }).default({});

export const queueQuery = z.object({
  page: z.coerce.number().int().min(1).optional(),
  pageSize: z.coerce.number().int().min(1).max(500).optional(),
  leadEmail: z.string().trim().max(255).optional().transform((v) => v || undefined),
});
