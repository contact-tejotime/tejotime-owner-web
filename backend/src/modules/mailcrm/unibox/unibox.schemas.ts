import { z } from 'zod';
import { LEAD_STATUS_FILTERS } from './unibox.service';

/** Request shapes for the Unibox (Quickly's /api/unibox; docs/mailcrm.md §API). */

const bool = z.preprocess((v) => (v === 'true' ? true : v === 'false' ? false : v), z.boolean());

export const listQuery = z
  .object({
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(200).default(25),
    leadsOnly: bool.default(true),
    leadStatus: z.enum(LEAD_STATUS_FILTERS).optional(),
    /** Only lead replies waiting for an answer (0063). */
    needsReply: bool.default(false),
  })
  .strict();

/** "No reply needed" (false) and its Undo (true). */
export const needsReplyBody = z.object({ needsReply: z.boolean() }).strict();

export const threadParam = z.object({ id: z.string().uuid() });

export const statusQuery = z.object({ mailboxId: z.string().uuid().optional() }).strict();

export const syncBody = z.object({ mailboxId: z.string().uuid().nullable().optional() }).strict();

export const loadMoreBody = z
  .object({
    mailboxId: z.string().uuid().nullable().optional(),
    windowDays: z.number().int().min(1).max(60).default(7),
  })
  .strict();

export const sendBody = z
  .object({
    mailboxId: z.string().uuid(),
    toEmail: z.string().trim().min(3).max(320).email(),
    subject: z.string().max(998).default(''),
    body: z.string().max(1_000_000).default(''),
    threadId: z.string().uuid().nullable().optional(),
    inReplyTo: z.string().max(998).nullable().optional(),
    references: z.string().max(20_000).nullable().optional(),
    isHtml: z.boolean().default(false),
  })
  .strict();

/** Settings → Unibox: how often the mailboxes are read. */
export const uniboxSettingsBody = z.object({ syncIntervalMinutes: z.number().int().min(1).max(60) }).strict();
