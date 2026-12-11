import CampaignsList from "@/components/mailcrm/CampaignsList";
import McUnavailable from "@/components/mailcrm/McUnavailable";
import type { Campaign, ScheduleStatus } from "@/components/mailcrm/types";
import { getMailcrm } from "@/lib/server-api";

export const dynamic = "force-dynamic";

/** MailCRM → Campaigns: every campaign, its status and progress, and the priority order. */
export default async function CampaignsPage() {
  const [campaigns, status] = await Promise.all([getMailcrm<Campaign[]>("campaigns"), getMailcrm<ScheduleStatus>("schedule/status")]);
  if (!campaigns.ok) return <McUnavailable read={campaigns} />;
  return <CampaignsList initial={campaigns.data} strategy={status.ok ? status.data.strategy : "priority"} />;
}
