import { z } from 'zod';

/** Request shapes for Settings (Quickly's /api/settings; docs/mailcrm.md §API). */

export const testModeBody = z.object({ testMode: z.boolean() }).strict();

/** Days added to the clock, for trying out sequences (development mode only). */
export const timeOffsetBody = z.object({ timeOffsetDays: z.number().int().min(-3650).max(3650) }).strict();

export const schedulingStrategyBody = z.object({ schedulingStrategy: z.enum(['priority', 'round_robin']) }).strict();

/** An empty URL turns the hook off. A blank secret keeps the saved one; `clearSecret` removes it. */
export const preSendHookBody = z
  .object({
    url: z.string().trim().max(2000).default(''),
    secret: z.string().max(500).nullable().optional(),
    clearSecret: z.boolean().default(false),
    onError: z.enum(['allow', 'hold']).default('allow'),
    scope: z.enum(['first', 'all']).default('first'),
    fields: z.enum(['minimal', 'contact']).default('minimal'),
  })
  .strict();

/** Settings → Queue engine: `shadow` only reports; `repair` may run a trial legacy rebuild. */
export const auditModeBody = z.object({ auditMode: z.enum(['shadow', 'repair']) }).strict();

/** Health → scheduling engine: the owner's switch (going back to v2 clears the audit's latch). */
export const queueModeBody = z.object({ mode: z.enum(['v2', 'legacy']) }).strict();

/** Settings → API keys: a name, the scopes, and an optional lifetime (blank = never expires). */
export const createApiKeyBody = z
  .object({
    name: z.string().trim().min(1, 'Name the key').max(255),
    scopes: z.array(z.string().max(40)).min(1, 'Choose at least one scope').max(40),
    expiresInDays: z.number().int().min(1).max(3650).nullable().optional(),
  })
  .strict();

export const apiKeyIdParam = z.object({ id: z.string().uuid() });
