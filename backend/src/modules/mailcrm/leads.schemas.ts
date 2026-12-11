import { z } from 'zod';
import { ENROLLMENT_STATUSES, LEAD_INTERESTS } from './campaign-lead-status';
import { customDataRecord } from './campaign-leads.schemas';
import { LEAD_LIST_STATUSES } from './leads.service';

/** Request shapes for leads across campaigns (Quickly's /api/leads; docs/mailcrm.md §API). */

export const leadIdParam = z.object({ id: z.string().uuid() });

/** `true` / `false` / `1` / `0` in a query string. */
const flag = (fallback: boolean) =>
  z
    .enum(['true', 'false', '1', '0'])
    .optional()
    .transform((v) => (v === undefined ? fallback : v === 'true' || v === '1'));

const filterFields = {
  q: z.string().trim().max(255).optional(),
  status: z.enum(['all', ...LEAD_LIST_STATUSES]).optional(),
  badOnly: flag(false),
  interest: z.enum(['all', 'unset', 'none', ...LEAD_INTERESTS]).optional(),
};

export const listQuery = z
  .object({
    ...filterFields,
    fields: z.enum(['full', 'lean']).default('full'),
    limit: z.coerce.number().int().min(1).max(1000).optional(),
  })
  .strict();

export const pageQuery = z
  .object({
    ...filterFields,
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(500).default(100),
  })
  .strict();

export const exportQuery = z.object(filterFields).strict();

/** The body filters of a selection: the same as the list's, with booleans as JSON. */
const bodyFilters = z
  .object({
    q: z.string().trim().max(255).optional(),
    status: z.enum(['all', ...LEAD_LIST_STATUSES]).optional(),
    badOnly: z.boolean().default(false),
    interest: z.enum(['all', 'unset', 'none', ...LEAD_INTERESTS]).optional(),
  })
  .strict();

const ids = z.array(z.string().uuid()).max(100_000).default([]);

export const selectionBody = z
  .object({
    allSelected: z.boolean().default(false),
    leadIds: ids,
    excludedIds: ids,
    filters: bodyFilters.default({}),
  })
  .strict();

export const bulkDeleteBody = z.object({ leadIds: z.array(z.string().uuid()).max(100_000) }).strict();

export const bulkStatusBody = z
  .object({
    allSelected: z.boolean().default(false),
    leadIds: ids,
    excludedIds: ids,
    filters: bodyFilters.default({}),
    enrollmentStatus: z.enum(ENROLLMENT_STATUSES),
  })
  .strict();

export const bulkRecoverBody = z
  .object({
    items: z.array(z.object({ leadId: z.string().uuid(), email: z.string().max(320) }).strict()).max(10_000),
    verifyEmail: z.boolean().default(true),
  })
  .strict();

export const recoverImportQuery = z.object({ verifyEmails: flag(true) }).strict();

export const recoverBody = z.object({ email: z.string().max(320), verifyEmail: z.boolean().default(true) }).strict();

export const markRepliedBody = z.object({ leadId: z.string().uuid(), campaignId: z.string().uuid() }).strict();

/**
 * Quickly's PATCH /api/leads/{id}. `customData` replaces the whole object (the panel sends the
 * merged one); `enrollmentStatus` is applied to every campaign the lead is in.
 */
export const patchLeadSchema = z
  .object({
    name: z.string().max(1000).optional(),
    customData: customDataRecord.optional(),
    enrollmentStatus: z.string().max(50).optional(),
  })
  .strict();
