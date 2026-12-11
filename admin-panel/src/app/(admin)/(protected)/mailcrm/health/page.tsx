import HealthView from "@/components/mailcrm/HealthView";
import McUnavailable from "@/components/mailcrm/McUnavailable";
import type { HealthPayload } from "@/components/mailcrm/types";
import { getMailcrm } from "@/lib/server-api";

export const dynamic = "force-dynamic";

/** MailCRM → Health: is everything MailCRM depends on working, and where to fix what is not. */
export default async function HealthPage() {
  const health = await getMailcrm<HealthPayload>("health");
  if (!health.ok) return <McUnavailable read={health} />;
  return <HealthView initial={health.data} />;
}
