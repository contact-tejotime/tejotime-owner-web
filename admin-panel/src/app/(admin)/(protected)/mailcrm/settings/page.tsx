import SettingsView from "@/components/mailcrm/SettingsView";
import McUnavailable from "@/components/mailcrm/McUnavailable";
import type { ApiKey, ApiKeyArea, Mailbox, PreSendHookSettings, QueueEngine, ScheduleStatus, ServerInfo } from "@/components/mailcrm/types";
import { getMailcrm } from "@/lib/server-api";

export const dynamic = "force-dynamic";

/**
 * MailCRM → Settings, in Quickly's tabs plus Mailbox (first, the default):
 * - Mailbox: what was the Mailboxes page until 2026-12-11; ?mailbox=<id> opens one (Health, notifications).
 * - General: scheduling strategy, the queue engine, about.
 * - Setup: the Unibox sync interval.
 * - Integrating: API keys, the pre-send hook.
 * Webhooks, MCP, Known IPs, Backups, the Dev tab and the Features tab (AI, the notification emails,
 * email verification) are not shown (owner, 2026-12-11), so their settings are not read here.
 * ?section= opens the tab holding that section and scrolls to it (Health's "Fix it" links); a read
 * that fails leaves its section out, or shows it as unavailable.
 */
export default async function SettingsPage({ searchParams }: { searchParams: Promise<{ section?: string; mailbox?: string }> }) {
  const [status, hasLeads, hook, engine, unibox, apiKeys, keyAreas, about, mailboxes, serverInfo, sp] = await Promise.all([
    getMailcrm<ScheduleStatus>("schedule/status"),
    getMailcrm<{ hasLeads: boolean }>("campaigns/has-leads"),
    getMailcrm<PreSendHookSettings>("settings/pre-send-hook"),
    getMailcrm<QueueEngine>("settings/queue-engine"),
    getMailcrm<{ syncIntervalMinutes: number }>("settings/unibox"),
    getMailcrm<ApiKey[]>("settings/api-keys"),
    getMailcrm<{ areas: ApiKeyArea[] }>("settings/api-keys/scopes"),
    getMailcrm<{ version: string; mode: "production" | "development" }>("settings/about"),
    getMailcrm<Mailbox[]>("mailboxes"),
    // The Edit form's tracking options and the API keys' examples; the rest shows without it.
    getMailcrm<ServerInfo>("settings/server-info"),
    searchParams,
  ]);
  if (!status.ok) return <McUnavailable read={status} />;
  const open = sp.mailbox?.slice(0, 64) || null;
  // A ?mailbox= link without ?section= still means the Mailbox tab.
  const section = /^[a-z][a-z-]{0,40}$/.test(sp.section ?? "") ? (sp.section as string) : open ? "mailbox" : null;
  // The API keys' address: the backend's own base, as its MCP setup gave it (`<base>/api/v1/mailcrm-api`).
  const apiBaseUrl = serverInfo.ok ? `${serverInfo.data.baseUrl.replace(/\/+$/, "")}/api/v1/mailcrm-api` : null;
  return (
    <SettingsView
      status={status.data}
      hasLeads={hasLeads.ok ? hasLeads.data.hasLeads : true}
      hook={hook.ok ? hook.data : null}
      engine={engine.ok ? engine.data : null}
      unibox={unibox.ok ? unibox.data : null}
      apiKeys={apiKeys.ok && keyAreas.ok ? { list: apiKeys.data, areas: keyAreas.data.areas, apiBaseUrl } : null}
      about={about.ok ? about.data : null}
      mailboxes={mailboxes.ok ? { list: mailboxes.data, serverInfo: serverInfo.ok ? serverInfo.data : null, open } : null}
      section={section}
    />
  );
}
