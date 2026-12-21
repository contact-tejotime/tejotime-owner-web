import { enqueueJob } from '../jobs';

/**
 * Asking for a queue rebuild (docs/mailcrm.md §Queue). Every change that can move a send — a
 * mailbox's limits, a pause, a campaign's window, new leads — calls one of these; the durable job
 * runner does the rebuild, deduplicated, so ten edits in a row cost one rebuild (plus at most one
 * more if an edit lands while it runs).
 */

export async function requestGlobalRecalc(reason: string): Promise<string> {
  return enqueueJob('recalculate_global', { reason }, { dedupeKey: 'recalculate_global' });
}

export async function requestCampaignRecalc(campaignId: string, reason: string): Promise<string> {
  return enqueueJob('recalculate_campaign', { campaignId, reason }, { dedupeKey: `recalculate_campaign:${campaignId}` });
}

/** New leads only: place them without moving anyone already planned (Quickly's reserve_new_leads). */
export async function requestReserveLeads(campaignId: string, campaignLeadIds: string[]): Promise<string> {
  return enqueueJob('recalculate_reserve', { campaignId, campaignLeadIds });
}

/**
 * Re-plan every automatic campaign's batches (batches.service.ts replanAutoBatches, 0064). Asked
 * after every queue rebuild (whatever moved a send may change the room batches have), after leads
 * are added, after batches go, and hourly.
 */
export async function requestAutoReplan(reason: string): Promise<string> {
  return enqueueJob('replan_auto_batches', { reason }, { dedupeKey: 'replan_auto_batches' });
}
