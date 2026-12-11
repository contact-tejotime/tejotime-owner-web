/**
 * WACRM Campaigns (docs/wacrm.md "Campaigns"): the API calls, through the WACRM BFF
 * (/api/wacrm/campaigns/... → backend /admin/wacrm/campaigns/...). Owner-only on the server; every
 * send, retry and create also counts against the admin's 30 batch sends an hour there.
 */

import { wacrmFetch, type WacrmError } from '@wacrm/data/client';
import type {
  Campaign,
  CampaignAudiencePreview,
  CampaignDailyCap,
  CampaignDetail,
  CampaignPrefill,
  CampaignQuota,
  CampaignRecipient,
  CampaignRecipientStatus,
  CampaignSendResult,
} from '@wacrm/types';
import {
  audienceBody,
  createCampaignBody,
  editNumberBody,
  retryBody,
  scheduleBody,
  sendBatchBody,
  updateCampaignBody,
  type AudienceInput,
  type CampaignUpdate,
  type NewCampaign,
  type RetryInput,
  type ScheduleUpdate,
} from './campaign-requests';

// Every body is built in campaign-requests.ts, which npm run test:wacrm-campaigns holds against the
// backend's route definitions.
export type { CampaignVariables, NewCampaign, RetryMode, ScheduleUpdate } from './campaign-requests';

export const listCampaigns = () => wacrmFetch<{ campaigns: Campaign[]; daily_cap: CampaignDailyCap }>('/campaigns');

export const getCampaign = (id: string) => wacrmFetch<CampaignDetail>(`/campaigns/${id}`);

export const getPrefill = (id: string) => wacrmFetch<CampaignPrefill>(`/campaigns/${id}/prefill`);

export const getDailyCap = () => wacrmFetch<CampaignDailyCap>('/campaigns/daily-cap');

export function previewCampaignAudience(input: AudienceInput) {
  return wacrmFetch<CampaignAudiencePreview>('/campaigns/audience', { method: 'POST', body: audienceBody(input) });
}

export const createCampaign = (input: NewCampaign) =>
  wacrmFetch<CampaignDetail>('/campaigns', { method: 'POST', body: createCampaignBody(input) });

export function listRecipients(id: string, opts: { batchId?: string; status?: CampaignRecipientStatus | 'interested' }) {
  return wacrmFetch<{ recipients: CampaignRecipient[] }>(`/campaigns/${id}/recipients`, {
    query: { batchId: opts.batchId, status: opts.status },
  });
}

export const batchQuota = (id: string, batchId: string) =>
  wacrmFetch<CampaignQuota>(`/campaigns/${id}/batches/${batchId}/quota`);

/** "Send now"; with `limit`, "Send only N now" (the rest of the batch waits). */
export const sendBatch = (id: string, batchId: string, limit?: number) =>
  wacrmFetch<CampaignDetail & { result: CampaignSendResult }>(`/campaigns/${id}/batches/${batchId}/send`, {
    method: 'POST',
    body: sendBatchBody(limit),
  });

export function retryRecipients(id: string, input: RetryInput) {
  return wacrmFetch<CampaignDetail & { result: CampaignSendResult }>(`/campaigns/${id}/retry`, {
    method: 'POST',
    body: retryBody(input),
  });
}

export const campaignAction = (id: string, action: 'pause' | 'resume' | 'cancel') =>
  wacrmFetch<CampaignDetail>(`/campaigns/${id}/${action}`, { method: 'POST' });

export const updateCampaign = (id: string, input: CampaignUpdate) =>
  wacrmFetch<CampaignDetail>(`/campaigns/${id}`, { method: 'PATCH', body: updateCampaignBody(input) });

/** Batch times and/or the zone; only the listed batches change. */
export const updateSchedule = (id: string, input: ScheduleUpdate) =>
  wacrmFetch<CampaignDetail>(`/campaigns/${id}/schedule`, { method: 'PATCH', body: scheduleBody(input) });

export const markRecipientInvalid = (id: string, recipientId: string) =>
  wacrmFetch<{ success: true }>(`/campaigns/${id}/recipients/${recipientId}/mark-invalid`, { method: 'POST' });

export const editRecipientNumber = (id: string, recipientId: string, phone: string | null) =>
  wacrmFetch<{ success: true }>(`/campaigns/${id}/recipients/${recipientId}/whatsapp-number`, {
    method: 'PUT',
    body: editNumberBody(phone),
  });

/**
 * The numbers a DAILY_LIMIT refusal carries (backend campaigns.service.ts dailyLimitError):
 * `{ field, rule }` pairs, the number in `rule`.
 */
export function dailyLimitOf(error: WacrmError | null): { remaining: number; needed: number; cap: number } | null {
  if (!error || error.code !== 'DAILY_LIMIT' || !Array.isArray(error.details)) return null;
  const n = (field: string) => {
    const d = (error.details as { field?: string; rule?: string }[]).find((x) => x?.field === field);
    const v = Number(d?.rule);
    return Number.isFinite(v) ? v : 0;
  };
  return { remaining: n('remaining'), needed: n('needed'), cap: n('cap') };
}

/** Time zones for batch times: the browser's own first, then the ones stores here use most. */
export function timeZoneChoices(): string[] {
  const own = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const common = ['Asia/Kolkata', 'America/New_York', 'America/Chicago', 'America/Los_Angeles', 'Europe/London', 'Asia/Dubai', 'UTC'];
  return [...new Set([own, ...common].filter(Boolean))];
}
