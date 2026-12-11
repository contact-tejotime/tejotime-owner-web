import { z } from 'zod';

/** Request shapes for mailboxes and their connection checks (docs/mailcrm.md §API). */

export const idParam = z.object({ id: z.string().uuid() });

const email = z
  .string()
  .trim()
  .toLowerCase()
  .max(320)
  .regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/, 'Enter a valid email address');

/** Quickly's limits: 1–1000 a day, 1–120 minutes apart, 0–10 minutes of jitter. */
export const updateMailboxSchema = z
  .object({
    displayName: z.string().trim().max(200).optional(),
    signature: z.string().max(20_000).optional(),
    maxPerDay: z.number().int().min(1).max(1000).optional(),
    waitMinutes: z.number().int().min(1).max(120).optional(),
    jitterSeconds: z.number().int().min(0).max(600).optional(),
    trackingDomain: z.string().trim().max(253).nullable().optional(),
    rampUpEnabled: z.boolean().optional(),
    rampUpStart: z.number().int().min(1).max(1000).optional(),
    rampUpStep: z.number().int().min(1).max(100).optional(),
    rampUpPeriodDays: z.number().int().min(1).max(3650).optional(),
    paused: z.boolean().optional(),
  })
  .strict();

export const pauseSchema = z.object({ action: z.enum(['pause_leads', 'reassign']) }).strict();

export const deleteQuery = z.object({
  reassign: z
    .enum(['true', 'false', '1', '0'])
    .optional()
    .transform((v) => v === 'true' || v === '1'),
});

export const sendTestSchema = z.object({ toEmail: email }).strict();

export const diagnoseSchema = z.object({ toEmail: email.optional() }).strict();
