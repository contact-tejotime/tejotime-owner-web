import { z } from 'zod';

/**
 * What each Campaigns route accepts (docs/wacrm.md §8a). Apart from the routes so that the admin
 * panel's request bodies can be checked against them (npm run test:wacrm-campaigns): the panel's
 * Contacts step once sent `templateId` where this says `template_id`, and `.strict()` refused every
 * call with a 400 ("Could not load the stores"). Imports zod only, so the check loads it without
 * the API's environment.
 */

export const uuid = z.string().uuid();
export const idParam = z.object({ id: uuid });
export const batchParams = z.object({ id: uuid, batchId: uuid });
export const recipientParams = z.object({ id: uuid, rid: uuid });

const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'a time as HH:MM');
const timezone = z.string().trim().min(1).max(64);

/** A real calendar date, 'YYYY-MM-DD' (2026-02-30 is not one). The same test as lib/wacrm-campaign.ts isCalendarDate. */
const ymd = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'a date as YYYY-MM-DD')
  .refine((v) => {
    const [y, m, d] = v.split('-').map(Number);
    const at = new Date(Date.UTC(y, m - 1, d));
    return at.getUTCFullYear() === y && at.getUTCMonth() === m - 1 && at.getUTCDate() === d;
  }, 'not a calendar date');

/** A batch's time, in the campaign's zone (0059). */
const slot = z.object({ date: ymd, time: hhmm }).strict();

// The same shape as a broadcast's placeholders (broadcasts.routes.ts), without typed-number
// fallbacks: a campaign goes to stores only.
const variables = z
  .record(
    z.string().regex(/^[A-Za-z0-9_]{1,64}$/, 'a placeholder name'),
    z.object({ type: z.enum(['static', 'field', 'custom_field']), value: z.string().max(1024) }).strict(),
  )
  .refine((v) => Object.keys(v).length <= 60, 'At most 60 placeholders');

/** POST /campaigns/audience: the Contacts step's store list and count. */
export const audienceBody = z
  .object({
    contactIds: z.array(uuid).max(5000).optional(),
    template_id: uuid.optional(),
    skipAlreadyReceived: z.boolean().default(true),
    withStores: z.boolean().optional(),
    // The stores it reaches in batch order: the Batches step shows which store is in which batch.
    withOrder: z.boolean().optional(),
  })
  .strict();

/** POST /campaigns */
export const createBody = z
  .object({
    name: z.string().trim().min(1, 'Give the campaign a name').max(200),
    template_id: uuid,
    // The ticked stores. Absent = every store.
    contactIds: z.array(uuid).max(5000).optional(),
    variables: variables.default({}),
    headerMediaUrl: z.string().trim().max(2048).nullable().optional(),
    skipAlreadyReceived: z.boolean().default(true),
    batchSize: z.number().int().min(1, 'A batch has at least 1 store').max(5000, 'A batch has at most 5,000 stores'),
    // The zone the schedule is written in.
    timezone: timezone.optional(),
    // Each batch's date and time by batch number; null = by hand. Absent = every batch by hand.
    // (0059 replaced 0058's autoSend / sendTime: a body still sending those is a 400.)
    schedule: z.array(slot.nullable()).max(5000).optional(),
    requestId: uuid.optional(),
  })
  .strict();

/** PATCH /campaigns/:id: the name. */
export const updateBody = z
  .object({
    name: z.string().trim().min(1).max(200).optional(),
  })
  .strict();

/**
 * PATCH /campaigns/:id/schedule: batch times and/or the zone. Only the listed batches change; date
 * and time both null = by hand.
 */
export const scheduleBody = z
  .object({
    timezone: timezone.optional(),
    batches: z
      .array(
        z
          .object({ id: uuid, date: ymd.nullable(), time: hhmm.nullable() })
          .strict()
          .refine((b) => (b.date === null) === (b.time === null), 'Give both a date and a time, or neither (by hand)'),
      )
      .max(5000)
      .default([]),
  })
  .strict()
  .refine((b) => b.timezone !== undefined || b.batches.length > 0, 'Nothing to change');

export const recipientStatuses = [
  'pending',
  'sending',
  'sent',
  'delivered',
  'read',
  'replied',
  'failed',
  'undeliverable',
  'skipped',
  'cancelled',
  'interested',
] as const;

/** GET /campaigns/:id/recipients */
export const recipientsQuery = z.object({ batchId: uuid.optional(), status: z.enum(recipientStatuses).optional() }).strict();

/** POST /campaigns/:id/batches/:batchId/send. "Send only N now": at most N new numbers (the rest of the batch waits). */
export const sendBody = z.object({ limit: z.number().int().min(1).max(5000).optional() }).strict();

/** POST /campaigns/:id/retry */
export const retryBody = z
  .object({
    recipientIds: z.array(uuid).min(1).max(5000).optional(),
    all: z.boolean().optional(),
    mode: z.enum(['now', 'next_batch', 'new_batch']),
    limit: z.number().int().min(1).max(5000).optional(),
  })
  .strict()
  .refine((b) => b.all === true || (b.recipientIds?.length ?? 0) > 0, 'Choose the rows to retry, or retry all');

/** PUT /campaigns/:id/recipients/:rid/whatsapp-number */
export const editNumberBody = z.object({ phone: z.string().trim().max(32).nullable() }).strict();
