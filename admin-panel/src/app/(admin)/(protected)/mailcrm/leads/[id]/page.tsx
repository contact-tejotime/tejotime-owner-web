import { notFound } from "next/navigation";
import LeadDetailView from "@/components/mailcrm/LeadDetailView";
import McUnavailable from "@/components/mailcrm/McUnavailable";
import type { LeadDetail } from "@/components/mailcrm/types";
import { getMailcrm } from "@/lib/server-api";

export const dynamic = "force-dynamic";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** MailCRM → one lead: its campaigns, custom fields and every email with it. */
export default async function LeadPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!UUID.test(id)) notFound();
  const lead = await getMailcrm<LeadDetail>(`leads/${id}`);
  if (!lead.ok && lead.status === 404) notFound();
  if (!lead.ok) return <McUnavailable read={lead} />;
  return <LeadDetailView key={id} lead={lead.data} />;
}
