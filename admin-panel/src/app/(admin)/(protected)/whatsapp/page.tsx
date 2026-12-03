import Link from "next/link";
import { notFound } from "next/navigation";
import FailedTable from "@/components/whatsapp/FailedTable";
import HistoryTable from "@/components/whatsapp/HistoryTable";
import SendWizard from "@/components/whatsapp/SendWizard";
import TemplateCards from "@/components/whatsapp/TemplateCards";
import { getMe, getWhatsAppFailedCount, getWhatsAppTemplates, listWhatsAppBatches, listWhatsAppFailed } from "@/lib/server-api";
import { t, format } from "@/i18n";

export const dynamic = "force-dynamic";

const TABS = ["send", "templates", "history", "failed"] as const;
type Tab = (typeof TABS)[number];

const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";

/**
 * WhatsApp Messaging: the platform owner's template messages to stores (docs/whatsapp-marketing.md).
 *
 * Owner-only. An employee is answered 403 by src/proxy.ts before this runs (the spec asks for a
 * real 403, and once (protected)/loading.tsx streams, a page can no longer set its status). The
 * notFound() below is the backstop if the proxy could not ask the backend. Neither is the gate for
 * the data: the backend 403s every /admin/whatsapp endpoint for anyone but the owner.
 */
export default async function WhatsAppPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const me = await getMe();
  if (me?.role !== "owner") notFound();

  const sp = await searchParams;
  const tab: Tab = (TABS as readonly string[]).includes(one(sp.tab)) ? (one(sp.tab) as Tab) : "send";
  const filters = { template: one(sp.template), from: one(sp.from), to: one(sp.to), status: one(sp.status) };

  const [templates, failedCount] = await Promise.all([getWhatsAppTemplates(), getWhatsAppFailedCount()]);
  if (!templates) {
    return (
      <div className="wrap wide">
        <div className="alert err">{t.whatsapp.loadError}</div>
      </div>
    );
  }

  const tabs: { key: Tab; label: string }[] = [
    { key: "send", label: t.whatsapp.tabSend },
    { key: "templates", label: t.whatsapp.tabTemplates },
    { key: "history", label: t.whatsapp.tabHistory },
    { key: "failed", label: failedCount > 0 ? format(t.whatsapp.tabFailedCount, { count: failedCount }) : t.whatsapp.tabFailed },
  ];

  return (
    <div className="wrap wide">
      <div className="page-head">
        <h1>{t.whatsapp.title}</h1>
        <p>{t.whatsapp.subtitle}</p>
      </div>

      {!templates.settings.enabled && <div className="alert warn">{t.whatsapp.sendingOff}</div>}
      {templates.settings.testMode && (
        <div className="alert info">{format(t.whatsapp.testModeOn, { number: templates.settings.testTo ?? "" })}</div>
      )}

      <nav className="tab-nav" aria-label={t.whatsapp.title}>
        {tabs.map((tb) => (
          <Link
            key={tb.key}
            href={tb.key === "send" ? "/whatsapp" : `/whatsapp?tab=${tb.key}`}
            className={`tab-link ${tab === tb.key ? "active" : ""}`}
            aria-current={tab === tb.key ? "page" : undefined}
          >
            {tb.label}
          </Link>
        ))}
      </nav>

      {tab === "send" && <SendWizard templates={templates.data} settings={templates.settings} />}
      {tab === "templates" && <TemplateCards templates={templates.data} />}
      {tab === "history" && (
        <HistoryTable
          batches={await listWhatsAppBatches(filters)}
          templates={templates.data}
          filters={filters}
        />
      )}
      {tab === "failed" && (
        <FailedTable
          rows={await listWhatsAppFailed({ template: filters.template, from: filters.from, to: filters.to })}
          templates={templates.data}
          filters={{ template: filters.template, from: filters.from, to: filters.to }}
        />
      )}
    </div>
  );
}
