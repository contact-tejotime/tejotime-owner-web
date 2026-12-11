import SettingsView from "@/components/mailcrm/SettingsView";
import McUnavailable from "@/components/mailcrm/McUnavailable";
import type {
  AiFeature,
  AiProviderInfo,
  ApiKey,
  ApiKeyArea,
  BackupConfig,
  BackupCopy,
  McpSetup,
  NotificationConfig,
  PreSendHookSettings,
  QueueEngine,
  ScheduleStatus,
  VerificationSettings,
  Webhook,
} from "@/components/mailcrm/types";
import { getMailcrm } from "@/lib/server-api";

export const dynamic = "force-dynamic";

/**
 * MailCRM → Settings, in Quickly's five tabs:
 * - General: scheduling strategy, the queue engine, known IPs, about.
 * - Setup: the Unibox sync interval, backups.
 * - Features: AI, the notifications card, email verification.
 * - Integrating: API keys, webhooks, the pre-send hook, MCP.
 * - Dev (development mode only): test mode, the time offset.
 * ?section= opens the tab holding that section and scrolls to it (Health's "Fix it" links); a read
 * that fails leaves its section out, or shows it as unavailable.
 */
export default async function SettingsPage({ searchParams }: { searchParams: Promise<{ section?: string }> }) {
  const [status, hasLeads, hook, engine, unibox, notifications, ai, providers, verification, webhooks, events, apiKeys, keyAreas, mcp, about, backup, copies, sp] = await Promise.all([
    getMailcrm<ScheduleStatus>("schedule/status"),
    getMailcrm<{ hasLeads: boolean }>("campaigns/has-leads"),
    getMailcrm<PreSendHookSettings>("settings/pre-send-hook"),
    getMailcrm<QueueEngine>("settings/queue-engine"),
    getMailcrm<{ syncIntervalMinutes: number }>("settings/unibox"),
    getMailcrm<NotificationConfig>("notifications/config"),
    getMailcrm<{ features: AiFeature[] }>("settings/ai"),
    getMailcrm<{ providers: AiProviderInfo[] }>("settings/ai/providers"),
    getMailcrm<VerificationSettings>("settings/email-verification"),
    getMailcrm<Webhook[]>("settings/webhooks"),
    getMailcrm<{ events: string[] }>("settings/webhooks/events"),
    getMailcrm<ApiKey[]>("settings/api-keys"),
    getMailcrm<{ areas: ApiKeyArea[] }>("settings/api-keys/scopes"),
    getMailcrm<McpSetup>("settings/mcp-setup"),
    getMailcrm<{ version: string; mode: "production" | "development" }>("settings/about"),
    getMailcrm<BackupConfig>("settings/backup/config"),
    getMailcrm<BackupCopy[]>("settings/backup/copies"),
    searchParams,
  ]);
  if (!status.ok) return <McUnavailable read={status} />;
  const section = /^[a-z][a-z-]{0,40}$/.test(sp.section ?? "") ? (sp.section as string) : null;
  return (
    <SettingsView
      status={status.data}
      hasLeads={hasLeads.ok ? hasLeads.data.hasLeads : true}
      hook={hook.ok ? hook.data : null}
      engine={engine.ok ? engine.data : null}
      unibox={unibox.ok ? unibox.data : null}
      notifications={notifications.ok ? { enabled: notifications.data.enabled } : null}
      ai={ai.ok && providers.ok ? { features: ai.data.features, providers: providers.data.providers } : null}
      verification={verification.ok ? verification.data : null}
      webhooks={webhooks.ok && events.ok ? { list: webhooks.data, events: events.data.events } : null}
      apiKeys={apiKeys.ok && keyAreas.ok ? { list: apiKeys.data, areas: keyAreas.data.areas } : null}
      mcp={mcp.ok ? mcp.data : null}
      about={about.ok ? about.data : null}
      backup={backup.ok ? { config: backup.data, copies: copies.ok ? copies.data : null } : null}
      section={section}
    />
  );
}
