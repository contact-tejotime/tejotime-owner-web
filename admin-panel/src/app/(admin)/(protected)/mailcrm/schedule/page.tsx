import ScheduleView from "@/components/mailcrm/ScheduleView";
import McUnavailable from "@/components/mailcrm/McUnavailable";
import type { CampaignOption, ScheduleStats, ScheduleStatus } from "@/components/mailcrm/types";
import { getMailcrm } from "@/lib/server-api";

export const dynamic = "force-dynamic";

/** MailCRM → Schedule: what was sent and what is planned, across campaigns, and the sender's state. */
export default async function SchedulePage() {
  const [status, stats, campaigns] = await Promise.all([
    getMailcrm<ScheduleStatus>("schedule/status"),
    getMailcrm<ScheduleStats>("schedule/stats"),
    getMailcrm<CampaignOption[]>("campaigns/options?limit=1000"),
  ]);
  if (!status.ok) return <McUnavailable read={status} />;
  if (!stats.ok) return <McUnavailable read={stats} />;
  return <ScheduleView initialStatus={status.data} initialStats={stats.data} campaigns={campaigns.ok ? campaigns.data : []} />;
}
