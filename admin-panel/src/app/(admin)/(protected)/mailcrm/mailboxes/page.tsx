import MailboxesManager from "@/components/mailcrm/MailboxesManager";
import McUnavailable from "@/components/mailcrm/McUnavailable";
import type { Mailbox, ServerInfo } from "@/components/mailcrm/types";
import { getMailcrm } from "@/lib/server-api";

export const dynamic = "force-dynamic";

/**
 * MailCRM → Mailboxes: the Zoho Mail addresses campaigns send from (listed in the backend's
 * MAILCRM_MAILBOXES), their limits, warm-up, tracking and health. ?mailbox= opens one. The owner check
 * is the layout's. The server details only explain the tracking options, so the page loads without them.
 */
export default async function MailboxesPage({ searchParams }: { searchParams: Promise<{ mailbox?: string }> }) {
  const [mailboxes, info, sp] = await Promise.all([getMailcrm<Mailbox[]>("mailboxes"), getMailcrm<ServerInfo>("settings/server-info"), searchParams]);
  if (!mailboxes.ok) return <McUnavailable read={mailboxes} />;
  const open = sp.mailbox?.slice(0, 64) ?? null;
  // Keyed by ?mailbox=, so following a second link from Health or Notifications selects that mailbox.
  return <MailboxesManager key={open ?? ""} initial={mailboxes.data} open={open} serverInfo={info.ok ? info.data : null} />;
}
