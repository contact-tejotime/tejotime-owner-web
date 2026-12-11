import { z } from 'zod';

/** Request shapes for Settings → Backups (Quickly's /api/settings/backup; docs/mailcrm.md §Backups). */

export const backupConfigBody = z
  .object({
    scheduleEnabled: z.boolean(),
    cron: z.string().max(256),
    keepCopies: z.boolean(),
    sendWebhook: z.boolean(),
    webhookUrl: z.string().max(2048),
    /** Blank keeps the saved header while the webhook stays on. */
    webhookAuthHeader: z.string().max(512).default(''),
  })
  .strict();

/** A blank password keeps the saved one. */
export const backupEncryptionBody = z
  .object({
    encrypt: z.boolean(),
    password: z.string().max(512).default(''),
    hint: z.string().max(1000).default(''),
  })
  .strict();

export const backupDownloadBody = z
  .object({
    encrypt: z.boolean().default(true),
    password: z.string().max(512).default(''),
    hint: z.string().max(1000).default(''),
    useSavedEncryption: z.boolean().default(false),
  })
  .strict();

export const backupCopyParam = z.object({ name: z.string().min(1).max(200) });

export const restoreCheckBody = z
  .object({
    uploadToken: z.string().min(10).max(256),
    password: z.string().max(512).default(''),
  })
  .strict();

export const restoreExecuteBody = z.object({ restoreToken: z.string().min(10).max(256) }).strict();
