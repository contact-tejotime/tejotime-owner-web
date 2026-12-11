import AnalyticsView from "@/components/mailcrm/AnalyticsView";
import McUnavailable from "@/components/mailcrm/McUnavailable";
import { getMailcrm } from "@/lib/server-api";

export const dynamic = "force-dynamic";

/** MailCRM → Analytics, the module's home: totals, the daily chart and the campaign table for a date range. */
export default async function MailcrmAnalyticsPage() {
  const offset = await getMailcrm<{ timeOffsetDays: number }>("settings/time-offset");
  if (!offset.ok) return <McUnavailable read={offset} />;
  return <AnalyticsView timeOffsetDays={offset.data.timeOffsetDays} />;
}
