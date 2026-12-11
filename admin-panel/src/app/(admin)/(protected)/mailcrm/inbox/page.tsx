import UniboxView from "@/components/mailcrm/UniboxView";
import McUnavailable from "@/components/mailcrm/McUnavailable";
import type { UniboxList, UniboxSyncStatus } from "@/components/mailcrm/types";
import { getMailcrm } from "@/lib/server-api";

export const dynamic = "force-dynamic";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * MailCRM → Inbox: every mailbox's conversations, lead replies first in mind. `?thread=` opens one.
 * Quickly calls it the Unibox, and the code and API still do (UniboxView, `/admin/mailcrm/unibox/*`).
 * The owner renamed the screen on 2026-12-11; next.config.ts sends the old /mailcrm/unibox address here.
 */
export default async function UniboxPage({ searchParams }: { searchParams: Promise<{ thread?: string }> }) {
  const sp = await searchParams;
  const [list, status] = await Promise.all([
    getMailcrm<UniboxList>("unibox?page=1&pageSize=25&leadsOnly=true"),
    getMailcrm<UniboxSyncStatus>("unibox/status"),
  ]);
  if (!list.ok) return <McUnavailable read={list} />;
  if (!status.ok) return <McUnavailable read={status} />;
  const thread = sp.thread && UUID.test(sp.thread) ? sp.thread : null;
  return <UniboxView initialList={list.data} initialStatus={status.data} initialThreadId={thread} />;
}
