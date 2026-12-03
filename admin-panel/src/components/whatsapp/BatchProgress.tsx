"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import type { WhatsAppBatch } from "@/lib/types";
import { t, format } from "@/i18n";
import ConfirmDialog from "@/components/ConfirmDialog";
import { errorMessage, waFetch } from "./wa-api";

const POLL_MS = 2000;

/**
 * A batch's live progress: sent / failed / remaining, polled every 2s while it is sending. The
 * sending itself happens on the server (the background sender), so closing this changes nothing.
 */
export default function BatchProgress({
  initial,
  showDetailsLink = true,
  refreshPage = false,
  onDone,
}: {
  initial: WhatsAppBatch;
  showDetailsLink?: boolean;
  /** Also re-render the server page every ~10s while sending (the batch page's per-store table). */
  refreshPage?: boolean;
  onDone?: (batch: WhatsAppBatch) => void;
}) {
  const router = useRouter();
  const [batch, setBatch] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const [confirmStop, setConfirmStop] = useState(false);
  const [stopping, setStopping] = useState(false);
  const sending = batch.status === "sending";

  useEffect(() => {
    if (!sending) return;
    let cancelled = false;
    let polls = 0;
    const timer = setInterval(async () => {
      try {
        const next = await waFetch<WhatsAppBatch>(`batches/${batch.id}`);
        if (cancelled) return;
        setBatch(next);
        setError(null);
        polls += 1;
        if (refreshPage && next.status === "sending" && polls % 5 === 0) router.refresh();
        if (next.status !== "sending") {
          onDone?.(next);
          // The badge and the tables on the page behind this card are server-rendered.
          router.refresh();
        }
      } catch (e) {
        if (!cancelled) setError(errorMessage(e));
      }
    }, POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [batch.id, sending, onDone, router, refreshPage]);

  async function stop() {
    setStopping(true);
    try {
      const next = await waFetch<WhatsAppBatch>(`batches/${batch.id}/cancel`, { method: "POST", body: {} });
      setBatch(next);
      onDone?.(next);
      router.refresh();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setStopping(false);
      setConfirmStop(false);
    }
  }

  const { sent, failed, pending, skipped } = batch.counts;
  const processed = batch.total - pending;
  const pct = batch.total > 0 ? Math.round((processed / batch.total) * 100) : 100;
  const title =
    batch.status === "sending" ? t.whatsapp.progressTitle : batch.status === "cancelled" ? t.whatsapp.progressCancelled : t.whatsapp.progressDone;

  return (
    <div className="section" aria-live="polite">
      <h2>{format(title, { template: batch.templateLabel })}</h2>
      <div className="wa-progress">
        <div
          className="progress"
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={batch.total}
          aria-valuenow={processed}
        >
          <div className={`progress-fill ${sending ? "" : "done"}`} style={{ width: `${pct}%` }} />
        </div>
        <strong>{pct}%</strong>
      </div>
      <p style={{ margin: "0 0 6px" }}>
        {format(t.whatsapp.progressCounts, { sent, failed, remaining: pending })}
        {skipped > 0 ? ` · ${skipped} ${t.whatsapp.status.skipped.toLowerCase()}` : ""}
      </p>
      {sending && batch.waiting && <div className="alert warn">{t.whatsapp.waiting[batch.waiting]}</div>}
      {sending && <p className="wa-muted">{t.whatsapp.progressLeave}</p>}
      {error && <div className="alert err">{format(t.whatsapp.actionFailed, { message: error })}</div>}
      <div className="wa-actions" style={{ marginTop: 8 }}>
        {showDetailsLink && (
          <Link className="btn-ghost btn-small" href={`/whatsapp/batches/${batch.id}`}>
            {t.whatsapp.viewBatch}
          </Link>
        )}
        {sending && (
          <button type="button" className="btn-ghost btn-small" onClick={() => setConfirmStop(true)} disabled={stopping}>
            {t.whatsapp.stopBatch}
          </button>
        )}
      </div>
      {confirmStop && (
        <ConfirmDialog
          title={t.whatsapp.stopConfirmTitle}
          body={t.whatsapp.stopConfirmBody}
          confirmLabel={t.whatsapp.stopConfirm}
          danger
          busy={stopping}
          onConfirm={stop}
          onCancel={() => setConfirmStop(false)}
        />
      )}
    </div>
  );
}
