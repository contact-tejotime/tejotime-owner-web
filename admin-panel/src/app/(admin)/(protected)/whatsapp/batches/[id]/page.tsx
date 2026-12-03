import Link from "next/link";
import { notFound } from "next/navigation";
import BatchDetail from "@/components/whatsapp/BatchDetail";
import { getMe, getWhatsAppBatch, listWhatsAppBatchMessages } from "@/lib/server-api";
import { t, format } from "@/i18n";
import { formatDateTime } from "@/lib/format";

export const dynamic = "force-dynamic";

/** One WhatsApp Messaging batch: its progress and a row per store. Owner-only, like its list. */
export default async function WhatsAppBatchPage({ params }: { params: Promise<{ id: string }> }) {
  const me = await getMe();
  if (me?.role !== "owner") notFound();

  const { id } = await params;
  const [batch, messages] = await Promise.all([getWhatsAppBatch(id), listWhatsAppBatchMessages(id)]);
  if (!batch) notFound();

  return (
    <div className="wrap wide">
      <p style={{ margin: "0 0 8px" }}>
        <Link href="/whatsapp?tab=history">← {t.whatsapp.backToHistory}</Link>
      </p>
      <div className="page-head">
        <h1>
          {format(t.whatsapp.batchTitle, { template: batch.templateLabel })}{" "}
          {batch.retryOf && <span className="badge badge-amber">{t.whatsapp.retryBadge}</span>}{" "}
          {batch.testMode && <span className="badge badge-demo">{t.whatsapp.testBadge}</span>}
        </h1>
        <p>
          <code className="wa-code">{batch.templateName}</code> ·{" "}
          {format(t.whatsapp.batchMeta, {
            date: formatDateTime(batch.createdAt),
            by: batch.createdBy ?? t.whatsapp.unknownAdmin,
            count: batch.total,
          })}
        </p>
      </div>
      <BatchDetail batch={batch} messages={messages} />
    </div>
  );
}
