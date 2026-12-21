import { z } from 'zod';
import { DEFAULT_BATCH_SIZE, MAX_BATCH_SIZE } from './batch-schedule';
import { isValidTimeZone } from './time';

/** Request shapes for campaigns, steps, variants, previews and test sends (docs/mailcrm.md §API). */

export const campaignParam = z.object({ id: z.string().uuid() });
export const stepParam = z.object({ id: z.string().uuid(), stepId: z.string().uuid() });
export const variantParam = z.object({ id: z.string().uuid(), stepId: z.string().uuid(), variantId: z.string().uuid() });

const email = z
  .string()
  .trim()
  .toLowerCase()
  .max(255)
  .regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/, 'Enter a valid email address');

/** "HH:MM", 00:00–24:00 ("24:00" means the end of the day, as in Quickly). */
const clock = z
  .string()
  .trim()
  .regex(/^(?:[01]\d|2[0-3]):[0-5]\d$|^24:00$/, 'Use a 24-hour time like 09:00');

const days = z
  .array(z.number().int().min(0).max(6))
  .min(1, 'Pick at least one sending day')
  .max(7)
  .transform((d) => [...new Set(d)].sort((a, b) => a - b));

const timezone = z
  .string()
  .trim()
  .max(100)
  .nullable()
  .transform((tz) => (tz ? tz : null))
  .refine((tz) => tz === null || isValidTimeZone(tz), 'Unknown time zone');

const mailboxIds = z
  .array(z.string().uuid())
  .max(200)
  .refine((ids) => new Set(ids).size === ids.length, 'A mailbox is listed twice');

const campaignFields = {
  name: z.string().trim().min(1, 'Name is required').max(200),
  mailboxIds,
  sendingDays: days,
  sendingHoursStart: clock,
  sendingHoursEnd: clock,
  stopOnReply: z.boolean(),
  paused: z.boolean(),
  priority: z.number().int().min(0).max(1_000_000),
  trackOpens: z.boolean(),
  trackClicks: z.boolean(),
  addUnsubscribeHeader: z.boolean(),
  addOneClickUnsubscribe: z.boolean(),
  sendFirstAsText: z.boolean(),
  sendAllAsText: z.boolean(),
  timezone,
  customSequenceMode: z.enum(['wait_for_all', 'asap']),
  /** Leads per batch (0060, owner 2026-12-14). */
  batchSize: z
    .number()
    .int()
    .min(1, 'A batch holds at least 1 lead')
    .max(MAX_BATCH_SIZE, `A batch holds at most ${MAX_BATCH_SIZE.toLocaleString('en-US')} leads`),
  /**
   * Automatic batches (0064, owner 2026-12-21): the size and times are worked out from the
   * mailboxes' daily limits and the steps. While on, a sent batchSize is stored but cuts nothing.
   */
  batchAuto: z.boolean(),
};

const windowOk = (v: { sendingHoursStart?: string; sendingHoursEnd?: string }) =>
  !v.sendingHoursStart || !v.sendingHoursEnd || v.sendingHoursStart < v.sendingHoursEnd;
const windowMessage = { message: 'The sending window must end after it starts', path: ['sendingHoursEnd'] };

/** Quickly's defaults: Mon–Fri 09:00–17:00, stop on reply, tracking off, both unsubscribe headers on. */
export const createCampaignSchema = z
  .object({
    name: campaignFields.name,
    mailboxIds: mailboxIds.default([]),
    sendingDays: days.default([0, 1, 2, 3, 4]),
    sendingHoursStart: clock.default('09:00'),
    sendingHoursEnd: clock.default('17:00'),
    stopOnReply: z.boolean().default(true),
    paused: z.boolean().default(false),
    priority: campaignFields.priority.default(0),
    trackOpens: z.boolean().default(false),
    trackClicks: z.boolean().default(false),
    addUnsubscribeHeader: z.boolean().default(true),
    addOneClickUnsubscribe: z.boolean().default(true),
    sendFirstAsText: z.boolean().default(false),
    sendAllAsText: z.boolean().default(false),
    timezone: timezone.default(null),
    customSequenceMode: campaignFields.customSequenceMode.default('wait_for_all'),
    batchSize: campaignFields.batchSize.default(DEFAULT_BATCH_SIZE),
    batchAuto: z.boolean().default(true),
  })
  .strict()
  .refine(windowOk, windowMessage);
export type CreateCampaignInput = z.infer<typeof createCampaignSchema>;

export const updateCampaignSchema = z
  .object(Object.fromEntries(Object.entries(campaignFields).map(([k, v]) => [k, v.optional()])) as {
    [K in keyof typeof campaignFields]: z.ZodOptional<(typeof campaignFields)[K]>;
  })
  .strict()
  .refine(windowOk, windowMessage);
export type UpdateCampaignInput = z.infer<typeof updateCampaignSchema>;

export const listCampaignsQuery = z.object({
  page: z.coerce.number().int().min(1).optional(),
  pageSize: z.coerce.number().int().min(1).max(200).optional(),
  search: z.string().trim().max(200).optional(),
  sort: z.enum(['priority', 'name', 'created']).default('priority'),
});

export const optionsQuery = z.object({
  search: z.string().trim().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(1000).default(200),
});

export const reorderSchema = z
  .object({ campaignIds: z.array(z.string().uuid()).min(1, 'campaignIds must not be empty').max(10_000) })
  .strict();

// ---- Steps and variants ----

const subject = z.string().max(998);
const body = z.string().max(500_000);
const previewText = z.string().max(150, 'Preview text is at most 150 characters');

export const createStepSchema = z
  .object({
    subject: subject.nullable().optional(),
    body: body.default(''),
    waitDays: z.number().int().min(0).max(365).default(0),
    isHtml: z.boolean().nullable().optional(),
    previewText: previewText.nullable().optional(),
    sequenceType: z.enum(['standard', 'personalized']).default('standard'),
    fallbackSubject: subject.nullable().optional(),
    fallbackBody: body.nullable().optional(),
  })
  .strict();

/** A field left out is unchanged; `isHtml` / `previewText` sent as null clear them. */
export const updateStepSchema = z
  .object({
    subject: subject.nullable().optional(),
    body: body.optional(),
    waitDays: z.number().int().min(0).max(365).optional(),
    isHtml: z.boolean().nullable().optional(),
    previewText: previewText.nullable().optional(),
    sequenceType: z.enum(['standard', 'personalized']).optional(),
    fallbackSubject: subject.nullable().optional(),
    fallbackBody: body.nullable().optional(),
  })
  .strict();

export const createVariantSchema = z
  .object({
    label: z.string().trim().max(100).default(''),
    subject: subject.nullable().optional(),
    body,
    isHtml: z.boolean().nullable().optional(),
    previewText: previewText.nullable().optional(),
    enabled: z.boolean().default(true),
  })
  .strict();

export const updateVariantSchema = z
  .object({
    label: z.string().trim().max(100).optional(),
    subject: subject.nullable().optional(),
    body: body.optional(),
    isHtml: z.boolean().nullable().optional(),
    previewText: previewText.nullable().optional(),
    enabled: z.boolean().optional(),
  })
  .strict();

export const customEmailParam = z.object({ id: z.string().uuid(), leadId: z.string().uuid(), stepId: z.string().uuid() });

export const customEmailSchema = z
  .object({
    subject: subject.nullable().optional(),
    body: body.nullable().optional(),
    isHtml: z.boolean().nullable().optional(),
  })
  .strict();

export const useFallbackSchema = z.object({ stepId: z.string().uuid().optional() }).strict();

// ---- Preview and test send ----

const previewFields = {
  stepId: z.string().uuid(),
  leadId: z.string().uuid().nullable().optional(),
  variantId: z.string().uuid().nullable().optional(),
  subjectOverride: subject.nullable().optional(),
  bodyOverride: body.nullable().optional(),
  isHtmlOverride: z.boolean().nullable().optional(),
  previewTextOverride: previewText.nullable().optional(),
};

export const previewSchema = z.object(previewFields).strict();
export type PreviewInput = z.infer<typeof previewSchema>;

export const sendTestSchema = z.object({ ...previewFields, toEmail: email }).strict();
export type SendTestInput = z.infer<typeof sendTestSchema>;

export const batchParam = z.object({ id: z.string().uuid(), batchId: z.string().uuid() });

/**
 * A batch's time: a local date and time in the campaign's zone, or both null for Manual (it waits
 * for "Send now"). `rest`: put every later batch not yet sent on the next sending days after it.
 */
export const batchTimeSchema = z
  .object({
    date: z
      .string()
      .trim()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date like 2026-12-15')
      .nullable(),
    time: clock.nullable(),
    rest: z.boolean().default(false),
  })
  .strict()
  .refine((v) => (v.date === null) === (v.time === null), { message: 'Give a date and a time, or neither for Manual', path: ['time'] });
export type BatchTimeInput = z.infer<typeof batchTimeSchema>;
