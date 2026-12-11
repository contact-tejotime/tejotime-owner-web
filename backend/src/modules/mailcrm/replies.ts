import type { PoolClient } from 'pg';

/**
 * Recording that a lead replied (docs/mailcrm.md §Replies), the one path for every source: a reply
 * found by the mailbox sync, "Mark as replied" in the panel, and test mode's simulated replies (Quickly
 * wrote those straight into the table and skipped the rest). For each campaign: one reply row (the
 * first reply counts), an active enrollment becomes contacted, and its remaining planned sends are
 * dropped. The caller emits `lead.replied` for the campaigns this returns, after committing.
 */
export async function recordLeadReply(
  db: PoolClient,
  input: {
    leadId: string;
    campaignIds: string[];
    threadId?: string | null;
    /** The synced message (mailcrm_message.id) the reply is, when there is one. */
    replyMessageId?: string | null;
    at?: Date;
  },
): Promise<{ newReplyCampaignIds: string[] }> {
  const newReplyCampaignIds: string[] = [];
  for (const campaignId of [...new Set(input.campaignIds)]) {
    const ins = await db.query(
      `insert into mailcrm_lead_reply (lead_id, campaign_id, thread_id, message_id, replied_at)
       values ($1, $2, $3, $4, coalesce($5::timestamptz, now()))
       on conflict (lead_id, campaign_id) do nothing`,
      [input.leadId, campaignId, input.threadId ?? null, input.replyMessageId ?? null, input.at ?? null],
    );
    if (ins.rowCount) newReplyCampaignIds.push(campaignId);
    await db.query(
      `update mailcrm_campaign_lead set enrollment_status = 'contacted', updated_at = now()
        where lead_id = $1 and campaign_id = $2 and enrollment_status = 'active'`,
      [input.leadId, campaignId],
    );
  }
  if (input.campaignIds.length) {
    await db.query(`delete from mailcrm_queue_slot where campaign_id = any($1::uuid[]) and campaign_lead_id in
                      (select id from mailcrm_campaign_lead where lead_id = $2)`, [input.campaignIds, input.leadId]);
  }
  return { newReplyCampaignIds };
}
