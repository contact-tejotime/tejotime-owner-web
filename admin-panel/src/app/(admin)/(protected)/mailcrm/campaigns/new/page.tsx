import NewCampaign from "@/components/mailcrm/NewCampaign";
import McUnavailable from "@/components/mailcrm/McUnavailable";
import type { Mailbox } from "@/components/mailcrm/types";
import { getMailcrm } from "@/lib/server-api";

export const dynamic = "force-dynamic";

/** MailCRM → Campaigns → New: name, mailboxes, sending days and window, and the options. */
export default async function NewCampaignPage() {
  const mailboxes = await getMailcrm<Mailbox[]>("mailboxes");
  if (!mailboxes.ok) return <McUnavailable read={mailboxes} />;
  return <NewCampaign mailboxes={mailboxes.data} />;
}
