/**
 * The Campaigns API's request bodies, built in one import-free place, so that
 * `npm run test:wacrm-campaigns` can run each through the backend's own definition
 * (backend/src/modules/wacrm/campaigns.schemas.ts). Nothing compiles the two sides together
 * (CLAUDE.md §16), and every body there is `.strict()`: a key named differently is a 400.
 */

export interface AudienceInput {
  /** The ticked stores; absent = every store. */
  contactIds?: string[];
  templateId?: string;
  skipAlreadyReceived: boolean;
  /** Also every store, judged, for the tick list. */
  withStores?: boolean;
  /** Also the stores it reaches in batch order: which store is in which batch. */
  withOrder?: boolean;
}

/**
 * POST /campaigns/audience. The server takes the template as `template_id`, like a broadcast's
 * audience. Sent as `templateId`, every call was a 400 and the Contacts step read "Could not load
 * the stores" (2026-12-11).
 */
export function audienceBody(input: AudienceInput) {
  const { templateId, ...rest } = input;
  return templateId === undefined ? rest : { ...rest, template_id: templateId };
}

export type CampaignVariables = Record<string, { type: "static" | "field"; value: string }>;

export interface NewCampaign {
  name: string;
  template_id: string;
  /** The ticked stores; absent = every store. */
  contactIds?: string[];
  variables: CampaignVariables;
  headerMediaUrl: string | null;
  skipAlreadyReceived: boolean;
  batchSize: number;
  /** The zone the schedule is written in. */
  timezone: string;
  /** Each batch's local date and time, by batch number; null = by hand. */
  schedule: ({ date: string; time: string } | null)[];
  /** One per wizard: a double click returns the campaign the first request made. */
  requestId: string;
}

/** POST /campaigns. */
export function createCampaignBody(input: NewCampaign) {
  return input;
}

export interface CampaignUpdate {
  name?: string;
}

/** PATCH /campaigns/:id: the name. (The schedule has its own route, below.) */
export function updateCampaignBody(input: CampaignUpdate) {
  return input;
}

export interface ScheduleUpdate {
  /** A new zone: every unsent batch keeps its wall-clock time in it. */
  timezone?: string;
  /** Only these batches change; date and time null = by hand. */
  batches?: { id: string; date: string | null; time: string | null }[];
}

/** PATCH /campaigns/:id/schedule. */
export function scheduleBody(input: ScheduleUpdate) {
  return { ...(input.timezone ? { timezone: input.timezone } : {}), batches: input.batches ?? [] };
}

/** POST /campaigns/:id/batches/:batchId/send. With `limit`, "Send only N now". */
export function sendBatchBody(limit?: number) {
  return limit === undefined ? {} : { limit };
}

export type RetryMode = "now" | "next_batch" | "new_batch";

export interface RetryInput {
  recipientIds?: string[];
  all?: boolean;
  mode: RetryMode;
  limit?: number;
}

/** POST /campaigns/:id/retry. */
export function retryBody(input: RetryInput) {
  return input;
}

/** PUT /campaigns/:id/recipients/:rid/whatsapp-number. null clears the WhatsApp number. */
export function editNumberBody(phone: string | null) {
  return { phone };
}
