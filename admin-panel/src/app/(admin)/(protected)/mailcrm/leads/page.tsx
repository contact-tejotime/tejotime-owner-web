import LeadsView, { type LeadsTab } from "@/components/mailcrm/LeadsView";
import McUnavailable from "@/components/mailcrm/McUnavailable";
import type { LeadCounts, LeadPage } from "@/components/mailcrm/types";
import { getMailcrm } from "@/lib/server-api";

export const dynamic = "force-dynamic";

/** MailCRM → Leads: every lead across campaigns; `?tab=bad` opens Bounced & invalid. */
export default async function LeadsPage({ searchParams }: { searchParams: Promise<{ tab?: string }> }) {
  const sp = await searchParams;
  const tab: LeadsTab = sp.tab === "bad" ? "bad" : "all";
  const [page, counts] = await Promise.all([
    getMailcrm<LeadPage>(`leads/page?page=1&pageSize=100${tab === "bad" ? "&badOnly=true" : ""}`),
    getMailcrm<LeadCounts>("leads/counts"),
  ]);
  if (!page.ok) return <McUnavailable read={page} />;
  if (!counts.ok) return <McUnavailable read={counts} />;
  return <LeadsView key={tab} initialTab={tab} initialPage={page.data} initialCounts={counts.data} />;
}
