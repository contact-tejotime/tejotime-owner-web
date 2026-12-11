import { z } from 'zod';

/** Request shapes for Settings → AI (Quickly's /api/settings/ai; docs/mailcrm.md §API). */

export const featureParam = z.object({ featureId: z.string().min(1).max(64) });
export const providerParam = z.object({ provider: z.string().min(1).max(64) });

const field = (max: number) => z.string().trim().max(max);

/** A blank `apiKey` keeps the saved key. `endpoint`: Azure's resource endpoint, or Bedrock's region. */
export const saveAiBody = z
  .object({
    enabled: z.boolean().default(false),
    provider: field(64).default(''),
    model: field(200).default(''),
    apiKey: field(1000).optional(),
    endpoint: field(300).optional(),
  })
  .strict();

/** Blank fields are taken from the saved settings. */
export const verifyAiBody = z
  .object({
    provider: field(64).optional(),
    model: field(200).optional(),
    apiKey: field(1000).optional(),
    endpoint: field(300).optional(),
  })
  .strict();

/** POST, so a key typed into the form never goes into a URL (Quickly sent it as ?api_key=). */
export const modelsBody = z
  .object({
    apiKey: field(1000).optional(),
    endpoint: field(300).optional(),
    featureId: z.string().max(64).optional(),
  })
  .strict();
