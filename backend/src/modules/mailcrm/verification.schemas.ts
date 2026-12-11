import { z } from 'zod';

/** Request shapes for email verification (Quickly's /api/settings/email-verification…; docs/mailcrm.md §API). */

const values = z.array(z.string().trim().max(100)).max(50).default([]);

/** A blank `apiKey` keeps the saved key. */
export const saveVerificationBody = z
  .object({
    enabled: z.boolean().default(false),
    provider: z.enum(['mailtester', 'custom']).default('mailtester'),
    apiKey: z.string().trim().max(500).optional(),
    customUrl: z.string().trim().max(2000).default(''),
    customMethod: z.enum(['GET', 'POST']).default('GET'),
    customFieldPath: z.string().trim().max(200).default(''),
    customValidValues: values,
    customInvalidValues: values,
  })
  .strict();

/** Tests a typed key, or the saved one when blank. */
export const testMailtesterBody = z.object({ apiKey: z.string().trim().max(500).optional() }).strict();

export const testCustomBody = z
  .object({
    url: z.string().trim().min(1).max(2000),
    method: z.enum(['GET', 'POST']).default('GET'),
    fieldPath: z.string().trim().max(200).default(''),
    validValues: values,
    invalidValues: values,
    testEmails: z.array(z.string().trim().max(255)).max(20).default([]),
  })
  .strict();

export const verifyLeadsQuery = z.object({
  reverify: z
    .enum(['true', 'false', '1', '0'])
    .optional()
    .transform((v) => v === 'true' || v === '1'),
});
