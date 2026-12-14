import { z } from 'zod';
import { ENROLLMENT_STATUSES, LEAD_INTERESTS, VERIFICATION_STATUSES } from './campaign-lead-status';

/** Request shapes for a campaign's leads (docs/mailcrm.md §API). */

export const leadParam = z.object({ id: z.string().uuid(), leadId: z.string().uuid() });
// A background import is a mailcrm_job row, whose id is a bigserial number (not a uuid).
export const importJobParam = z.object({ id: z.string().uuid(), jobId: z.string().regex(/^[1-9]\d{0,17}$/, 'Invalid job id') });

/** `true` / `false` / `1` / `0` in a query string. */
const flag = (fallback: boolean) =>
  z
    .enum(['true', 'false', '1', '0'])
    .optional()
    .transform((v) => (v === undefined ? fallback : v === 'true' || v === '1'));

const yesNo = z.enum(['all', 'yes', 'no']).optional().transform((v) => (v === 'all' ? undefined : v));

export const filterFields = {
  q: z.string().trim().max(255).optional(),
  status: z.enum(['all', ...ENROLLMENT_STATUSES]).optional(),
  interest: z.enum(['all', 'unset', ...LEAD_INTERESTS]).optional(),
  opened: yesNo,
  clicked: yesNo,
  replied: yesNo,
  verification: z.enum(['all', 'unverified', ...VERIFICATION_STATUSES]).optional(),
  batchId: z.string().uuid().optional(),
};

export const filtersQuery = z.object(filterFields);

export const pageQuery = z.object({
  ...filterFields,
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(500).default(100),
});

export const addLeadsQuery = z.object({
  skipDuplicates: flag(true),
  verifyEmails: flag(false),
  confirmOnly: flag(false),
});

/** A lead's custom fields: up to 200, each a short value. */
export const customDataRecord = z
  .record(z.union([z.string().max(10_000), z.number(), z.boolean(), z.null()]))
  .refine((o) => Object.keys(o).length <= 200, 'At most 200 custom fields');

const customData = customDataRecord.default({});

/** Addresses are checked by the service so a bad one is reported per row, not as a 400 for all. */
export const addLeadsBody = z
  .array(
    z
      .object({
        email: z.string().max(1000),
        name: z.string().max(1000).optional(),
        customData,
        status: z.string().max(50).nullable().optional(),
        interest: z.string().max(50).nullable().optional(),
        verificationStatus: z.string().max(50).nullable().optional(),
      })
      .strict(),
  )
  .min(1, 'No leads provided')
  .max(10_000, 'At most 10,000 leads at once; import a CSV for more');

export const patchEnrollmentSchema = z
  .object({
    status: z.string().max(50).optional(),
    interest: z.string().max(50).nullable().optional(),
    sendingPaused: z.boolean().optional(),
  })
  .strict();

export const selectionSchema = z
  .object({
    allSelected: z.boolean().default(false),
    leadIds: z.array(z.string().uuid()).max(100_000).default([]),
    excludedIds: z.array(z.string().uuid()).max(100_000).default([]),
    filters: z.object(filterFields).default({}),
  })
  .strict();

export const importQuery = z.object({
  skipDuplicates: flag(true),
  verifyEmails: flag(false),
  confirmOnly: flag(false),
  filename: z.string().max(255).optional(),
});
