import { z } from 'zod';

/**
 * Request shapes for email verification (Quickly's /api/settings/email-verification…; docs/mailcrm.md
 * §5D.2). The Mailtester key comes from the backend env (MAILCRM_MAILTESTER_API_KEY; owner,
 * 2026-12-11), so the only thing to save is the on switch. `.strict()` refuses a `provider`,
 * `apiKey` or `custom…` field with a 400, rather than accepting a key or an API it would never use.
 */
export const saveVerificationBody = z.object({ enabled: z.boolean() }).strict();

/** The test always uses the env's key: nothing to send. */
export const testVerificationBody = z.object({}).strict();

export const verifyLeadsQuery = z.object({
  reverify: z
    .enum(['true', 'false', '1', '0'])
    .optional()
    .transform((v) => v === 'true' || v === '1'),
});
