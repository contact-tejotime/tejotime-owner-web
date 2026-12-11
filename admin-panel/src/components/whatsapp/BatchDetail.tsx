"use client";

import { useState } from "react";
import Link from "next/link";
import type { WhatsAppBatch, WhatsAppMessage, WhatsAppMessageStatus } from "@/lib/types";
import { t } from "@/i18n";
import { formatDateTime } from "@/lib/format";
import { downloadCsv } from "@/lib/csv";
import Button from "@/components/ui/Button";
import BatchProgress from "./BatchProgress";
import WhatsAppStatus from "./WhatsAppStatus";

const STATUSES: WhatsAppMessageStatus[] = ["queued", "sent", "delivered", "read", "replied", "failed", "skipped", "cancelled"];

/** One batch: its progress (live while sending) and a row per store. */
export default function BatchDetail({ batch, messages }: { batch: WhatsAppBatch; messages: WhatsAppMessage[] }) {
  const [status, setStatus] = useState<WhatsAppMessageStatus | "">("");
  const rows = status ? messages.filter((m) => m.status === status) : messages;
  const counts = new Map<WhatsAppMessageStatus, number>();
  for (const m of messages) counts.set(m.status, (counts.get(m.status) ?? 0) + 1);

  function exportCsv() {
    downloadCsv(`${t.whatsapp.csv.batch}-${batch.createdAt.slice(0, 10)}.csv`, [
      [t.whatsapp.colStore, t.whatsapp.colPhone, t.whatsapp.colStatus, t.whatsapp.colTime, t.whatsapp.colCode, t.whatsapp.colError, t.whatsapp.colReply],
      ...rows.map((m) => [
        m.storeName,
        m.phoneDisplay,
        t.whatsapp.status[m.status],
        formatDateTime(m.at),
        m.errorCode ?? "",
        m.errorReason ?? "",
        m.replyText ?? "",
      ]),
    ]);
  }

  return (
    <>
      <BatchProgress initial={batch} showDetailsLink={false} refreshPage />
      <div className="section">
        <div className="filter-row">
          <select
            value={status}
            onChange={(e) => setStatus(e.target.value as WhatsAppMessageStatus | "")}
            aria-label={t.whatsapp.colStatus}
          >
            <option value="">
              {t.whatsapp.allMessageStatuses} ({messages.length})
            </option>
            {STATUSES.filter((s) => counts.has(s)).map((s) => (
              <option key={s} value={s}>
                {t.whatsapp.status[s]} ({counts.get(s)})
              </option>
            ))}
          </select>
          <span className="filter-count">
            <Button type="button" className="btn-ghost btn-small" onClick={exportCsv} disabled={rows.length === 0}>
              {t.common.exportCsv}
            </Button>
          </span>
        </div>
        <div className="table-wrap">
          <table className="store-table">
            <thead>
              <tr>
                <th>{t.whatsapp.colStore}</th>
                <th>{t.whatsapp.colPhone}</th>
                <th>{t.whatsapp.colStatus}</th>
                <th>{t.whatsapp.colTime}</th>
                <th>{t.whatsapp.colError}</th>
                <th>{t.whatsapp.colReply}</th>
              </tr>
            </thead>
            <tbody>
              {rows.length === 0 && (
                <tr>
                  <td colSpan={6} className="empty-note">
                    {t.common.noData}
                  </td>
                </tr>
              )}
              {rows.map((m) => (
                <tr key={m.id}>
                  <td className="nm">
                    {m.businessId ? (
                      <Link href={`/stores/${m.businessId}`}>{m.storeName || t.common.unnamed}</Link>
                    ) : (
                      <span className="wa-muted">{t.whatsapp.typedNumber}</span>
                    )}
                  </td>
                  <td style={{ whiteSpace: "nowrap" }}>{m.phoneDisplay}</td>
                  <td>
                    <WhatsAppStatus status={m.status} />
                  </td>
                  <td style={{ whiteSpace: "nowrap" }} suppressHydrationWarning>
                    {formatDateTime(m.at)}
                  </td>
                  <td className="wa-reason">
                    {m.errorReason ? (
                      <>
                        {m.errorCode && <code className="wa-code">{m.errorCode}</code>} {m.errorReason}
                      </>
                    ) : (
                      t.common.dash
                    )}
                  </td>
                  <td className="wa-reply">{m.replyText || t.common.dash}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </>
  );
}
