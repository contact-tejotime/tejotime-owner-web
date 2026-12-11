import { redirect } from "next/navigation";

/**
 * The old Mailboxes page. The owner moved it into Settings → Mailbox on 2026-12-11, since MailCRM
 * sends from one address. This address stays so bookmarks and older links still land: it sends
 * them to the tab, keeping ?mailbox=<id>.
 */
export default async function MailboxesPage({ searchParams }: { searchParams: Promise<{ mailbox?: string }> }) {
  const sp = await searchParams;
  const id = sp.mailbox?.slice(0, 64);
  redirect(id ? `/mailcrm/settings?section=mailbox&mailbox=${encodeURIComponent(id)}` : "/mailcrm/settings?section=mailbox");
}
