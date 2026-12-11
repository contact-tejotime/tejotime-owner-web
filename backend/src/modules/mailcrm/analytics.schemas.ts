import { z } from 'zod';
import { isValidTimeZone } from './time';

/** Request shapes for Analytics (Quickly's /api/analytics; docs/mailcrm.md §Analytics). */

/** Quickly's bound: more campaigns than this is a leaderboard question, not a per-campaign one. */
export const MAX_CAMPAIGN_FILTER = 50;

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD');

/** `campaignId=a&campaignId=b`, or `campaignId=a,b`. */
const campaignIds = z.preprocess(
  (v) => {
    if (v === undefined || v === '') return undefined;
    return (Array.isArray(v) ? v : [v])
      .flatMap((x) => String(x).split(','))
      .map((s) => s.trim())
      .filter(Boolean);
  },
  z.array(z.string().uuid()).optional(),
);

const bounded = campaignIds.refine((v) => !v || v.length <= MAX_CAMPAIGN_FILTER, {
  message: `campaignId accepts at most ${MAX_CAMPAIGN_FILTER} ids; use the campaign table`,
});

/** The browser's zone, so a "day" is the owner's day; blank = DEFAULT_TIMEZONE. */
const tz = z.string().max(64).refine(isValidTimeZone, 'Unknown time zone').optional();

const range = { startDate: day, endDate: day, tz };

const ordered = (v: { startDate: string; endDate: string }) => v.startDate <= v.endDate;
const orderMessage = { message: 'startDate must not be after endDate', path: ['startDate'] };

export const dailyQuery = z.object({ ...range, campaignId: campaignIds }).strict().refine(ordered, orderMessage);

export const summaryQuery = z.object({ ...range, campaignId: bounded }).strict().refine(ordered, orderMessage);

export const LEADERBOARD_SORTS = ['sent', 'replies', 'clicks', 'name'] as const;

export const leaderboardQuery = z
  .object({
    ...range,
    campaignId: bounded,
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(200).default(50),
    search: z.string().max(200).optional(),
    sort: z.enum(LEADERBOARD_SORTS).default('sent'),
  })
  .strict()
  .refine(ordered, orderMessage);

export const SENT_FILTERS = ['all', 'opened', 'clicked', 'replied', 'interested', 'not_opened', 'bounced', 'unsubscribed'] as const;
export type SentFilter = (typeof SENT_FILTERS)[number];

export const campaignParam = z.object({ id: z.string().uuid() });

export const sentPageQuery = z
  .object({
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(500).default(100),
    leadEmail: z.string().max(255).default(''),
    filter: z.enum(SENT_FILTERS).default('all'),
  })
  .strict();
