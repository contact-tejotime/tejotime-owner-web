"use client";

import { useRouter } from "next/navigation";
import Link from "next/link";
import type { WhatsAppBatch, WhatsAppTemplate } from "@/lib/types";
import { t, format } from "@/i18n";
import { formatDateTime } from "@/lib/format";
import { downloadCsv } from "@/lib/csv";
import Button from "@/components/ui/Button";
import WhatsAppFilters from "./WhatsAppFilters";

const STATUS_OPTIONS = (["sending", "completed", "cancelled", "with_failures"] as const).map((value) => ({
  value,
  label: t.whatsapp.batchStatus[value],
}));

/**
 * A WACRM broadcast or campaign send (docs/wacrm.md) goes through the same sender, so it is listed
 * here too: under its WACRM name, with a WACRM badge, and it opens on its WACRM page (a full page
 * load: WACRM is the other root layout). A campaign send opens its campaign, which is where it is
 * paused, cancelled and retried; WhatsApp Messaging's own Cancel would strand its stores.
 */
function batchHref(b: WhatsAppBatch): string {
  if (b.source === "wacrm") return `/wacrm/broadcasts/${b.id}`;
  if (b.source === "wacrm_campaign" && b.campaignId) return `/wacrm/campaigns/${b.campaignId}`;
  return `/whatsapp/batches/${b.id}`;
}

function isWacrm(b: WhatsAppBatch): boolean {
  return b.source === "wacrm" || b.source === "wacrm_campaign";
}

function batchLabel(b: WhatsAppBatch): string {
  return isWacrm(b) ? (b.name ?? b.templateLabel) : b.templateLabel;
}

/**
 * The History tab: one row per batch. Sent · Delivered · Read · Replied are a funnel — a read
 * message was also delivered and sent — and Failed is apart.
 */
export default function HistoryTable({
  batches,
  templates,
  filters,
}: {
  batches: WhatsAppBatch[];
  templates: WhatsAppTemplate[];
  filters: { template: string; from: string; to: string; status: string };
}) {
  const router = useRouter();

  function exportCsv() {
    downloadCsv(`${t.whatsapp.csv.history}.csv`, [
      [
        t.whatsapp.colDate,
        t.whatsapp.colTemplate,
        t.whatsapp.colSentBy,
        t.whatsapp.colRecipients,
        t.whatsapp.colSent,
        t.whatsapp.colDelivered,
        t.whatsapp.colRead,
        t.whatsapp.colReplied,
        t.whatsapp.colFailed,
        t.whatsapp.colStatus,
      ],
      ...batches.map((b) => [
        formatDateTime(b.createdAt),
        isWacrm(b) ? `${batchLabel(b)} (${t.whatsapp.wacrmBadge})` : b.templateLabel,
        b.createdBy ?? t.whatsapp.unknownAdmin,
        String(b.total),
        String(b.counts.sent),
        String(b.counts.delivered),
        String(b.counts.read),
        String(b.counts.replied),
        String(b.counts.failed),
        t.whatsapp.batchStatus[b.status],
      ]),
    ]);
  }

  return (
    <div className="section">
      <WhatsAppFilters templates={templates} values={filters} statusOptions={STATUS_OPTIONS} />
      <div className="table-wrap">
        <table className="store-table">
          <thead>
            <tr>
              <th>{t.whatsapp.colDate}</th>
              <th>{t.whatsapp.colTemplate}</th>
              <th>{t.whatsapp.colSentBy}</th>
              <th className="num">{t.whatsapp.colRecipients}</th>
              <th className="num">{t.whatsapp.colSent}</th>
              <th className="num">{t.whatsapp.colDelivered}</th>
              <th className="num">{t.whatsapp.colRead}</th>
              <th className="num">{t.whatsapp.colReplied}</th>
              <th className="num">{t.whatsapp.colFailed}</th>
            </tr>
          </thead>
          <tbody>
            {batches.length === 0 && (
              <tr>
                <td colSpan={9} className="empty-note">
                  {t.whatsapp.historyEmpty}
                </td>
              </tr>
            )}
            {batches.map((b) => (
              <tr key={b.id} className="clickable" onClick={() => router.push(batchHref(b))}>
                <td style={{ whiteSpace: "nowrap" }}>
                  <Link href={batchHref(b)} onClick={(e) => e.stopPropagation()} suppressHydrationWarning>
                    {formatDateTime(b.createdAt)}
                  </Link>
                </td>
                <td>
                  {batchLabel(b)}{" "}
                  {isWacrm(b) && (
                    <span className="badge badge-active" title={t.whatsapp.wacrmBadgeTitle}>
                      {t.whatsapp.wacrmBadge}
                    </span>
                  )}{" "}
                  {b.status !== "completed" && (
                    <span className={`badge ${b.status === "sending" ? "badge-vip" : "badge-inactive"}`}>
                      {t.whatsapp.batchStatus[b.status]}
                    </span>
                  )}{" "}
                  {b.retryOf && <span className="badge badge-amber">{t.whatsapp.retryBadge}</span>}{" "}
                  {b.testMode && <span className="badge badge-demo">{t.whatsapp.testBadge}</span>}
                </td>
                <td>{b.createdBy ?? t.whatsapp.unknownAdmin}</td>
                <td className="num">{b.total}</td>
                <td className="num">{b.counts.sent}</td>
                <td className="num">{b.counts.delivered}</td>
                <td className="num">{b.counts.read}</td>
                <td className="num">{b.counts.replied}</td>
                <td className="num" style={b.counts.failed > 0 ? { color: "var(--red-700)", fontWeight: 700 } : undefined}>
                  {b.counts.failed}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {batches.length > 0 && (
        <div style={{ marginTop: 12 }}>
          <Button type="button" className="btn-ghost btn-small" onClick={exportCsv}>
            {t.common.exportCsv}
          </Button>
          <span className="wa-muted" style={{ marginLeft: 10 }}>
            {batches.length === 1 ? t.whatsapp.batchCountOne : format(t.whatsapp.batchCount, { count: batches.length })}
          </span>
        </div>
      )}
    </div>
  );
}
