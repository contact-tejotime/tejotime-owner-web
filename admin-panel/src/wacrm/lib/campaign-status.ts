/**
 * Status badges for Campaigns: the campaign, its batches and its stores. The same badge shape and
 * colours as Broadcasts (broadcast-status.ts), whose recipient badges are reused for the statuses
 * the two share. `label` is a key under the `Campaigns.status` messages.
 */

import type { CampaignBatchStatus, CampaignRecipientStatus, CampaignStatus } from '@wacrm/types';
import { recipientStatusConfig, type StatusDisplay } from './broadcast-status';

const neutral = 'bg-slate-500/10 text-muted-foreground border-slate-500/20';

export const campaignStatusConfig: Record<CampaignStatus, StatusDisplay> = {
  draft: { label: 'draft', classes: neutral },
  active: { label: 'active', classes: 'bg-yellow-500/10 text-yellow-600 border-yellow-500/20', pulse: true },
  paused: { label: 'paused', classes: 'bg-amber-500/10 text-amber-600 border-amber-500/20' },
  completed: { label: 'completed', classes: 'bg-primary/10 text-primary border-primary/20' },
  cancelled: { label: 'cancelled', classes: neutral },
};

export const batchStatusConfig: Record<CampaignBatchStatus, StatusDisplay> = {
  pending: { label: 'pending', classes: neutral },
  scheduled: { label: 'scheduled', classes: 'bg-blue-500/10 text-blue-600 border-blue-500/20' },
  sending: { label: 'sending', classes: 'bg-yellow-500/10 text-yellow-600 border-yellow-500/20', pulse: true },
  done: { label: 'done', classes: 'bg-primary/10 text-primary border-primary/20' },
  paused: { label: 'paused', classes: 'bg-amber-500/10 text-amber-600 border-amber-500/20' },
  cancelled: { label: 'cancelled', classes: neutral },
};

export const campaignRecipientStatusConfig: Record<CampaignRecipientStatus, StatusDisplay> = {
  ...recipientStatusConfig,
  sending: { label: 'sending', classes: 'bg-yellow-500/10 text-yellow-600 border-yellow-500/20', pulse: true },
  undeliverable: { label: 'undeliverable', classes: 'bg-red-500/10 text-red-600 border-red-500/20' },
};

/** The recipient filter's choices, in the order a message moves. */
export const CAMPAIGN_RECIPIENT_STATUSES: readonly CampaignRecipientStatus[] = [
  'pending',
  'sending',
  'sent',
  'delivered',
  'read',
  'replied',
  'failed',
  'undeliverable',
  'skipped',
  'cancelled',
];

export function getCampaignStatus(status: string): StatusDisplay {
  return campaignStatusConfig[status as CampaignStatus] ?? campaignStatusConfig.draft;
}

export function getBatchStatus(status: string): StatusDisplay {
  return batchStatusConfig[status as CampaignBatchStatus] ?? batchStatusConfig.pending;
}

export function getCampaignRecipientStatus(status: string): StatusDisplay {
  return campaignRecipientStatusConfig[status as CampaignRecipientStatus] ?? campaignRecipientStatusConfig.pending;
}
