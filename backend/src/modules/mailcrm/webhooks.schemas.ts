import { z } from 'zod';

/** Request shapes for Settings → Webhooks (Quickly's /api/settings/webhooks; docs/mailcrm.md §API). */

export const webhookParam = z.object({ id: z.string().uuid() });

const events = z.array(z.string().trim().max(64)).max(50);

/** `events` empty = every event, including ones added later. */
export const createWebhookBody = z
  .object({
    url: z.string().trim().min(1).max(2000),
    secret: z.string().max(500).optional(),
    events: events.default([]),
    active: z.boolean().default(true),
    description: z.string().max(500).default(''),
  })
  .strict();

/** Only what is given changes. A blank `secret` keeps the saved one; `clearSecret` removes it. */
export const updateWebhookBody = z
  .object({
    url: z.string().trim().min(1).max(2000).optional(),
    secret: z.string().max(500).optional(),
    clearSecret: z.boolean().optional(),
    events: events.optional(),
    active: z.boolean().optional(),
    description: z.string().max(500).optional(),
  })
  .strict();

export const simulateEventBody = z.object({ event: z.string().trim().min(1).max(64) }).strict();
