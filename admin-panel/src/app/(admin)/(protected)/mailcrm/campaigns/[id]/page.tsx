import { notFound } from "next/navigation";
import CampaignDetail from "@/components/mailcrm/CampaignDetail";
import McUnavailable from "@/components/mailcrm/McUnavailable";
import { CAMPAIGN_TABS, type CampaignTab } from "@/components/mailcrm/campaign-utils";
import type { Campaign, Mailbox, Step } from "@/components/mailcrm/types";
import { getMailcrm } from "@/lib/server-api";

export const dynamic = "force-dynamic";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** MailCRM → one campaign, on the tab named in ?tab= (Analytics by default). */
export default async function CampaignPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ tab?: string; lead?: string; batch?: string }>;
}) {
  const { id } = await params;
  const sp = await searchParams;
  if (!UUID.test(id)) notFound();

  const [campaign, steps, mailboxes, offset] = await Promise.all([
    getMailcrm<Campaign>(`campaigns/${id}`),
    getMailcrm<Step[]>(`campaigns/${id}/steps`),
    getMailcrm<Mailbox[]>("mailboxes"),
    getMailcrm<{ timeOffsetDays: number }>("settings/time-offset"),
  ]);
  if (!campaign.ok && campaign.status === 404) notFound();
  if (!campaign.ok) return <McUnavailable read={campaign} />;
  if (!steps.ok) return <McUnavailable read={steps} />;
  if (!mailboxes.ok) return <McUnavailable read={mailboxes} />;

  const tab: CampaignTab = (CAMPAIGN_TABS as readonly string[]).includes(sp.tab ?? "") ? (sp.tab as CampaignTab) : "analytics";
  return (
    <CampaignDetail
      key={id}
      initial={campaign.data}
      initialSteps={steps.data}
      mailboxes={mailboxes.data}
      tab={tab}
      leadFilter={sp.lead?.slice(0, 255) || null}
      batchFilter={sp.batch && UUID.test(sp.batch) ? sp.batch : null}
      timeOffsetDays={offset.ok ? offset.data.timeOffsetDays : 0}
    />
  );
}
