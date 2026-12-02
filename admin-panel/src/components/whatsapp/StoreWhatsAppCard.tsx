"use client";

import { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import type { StoreWhatsApp } from "@/lib/types";
import { t, format } from "@/i18n";
import { formatDateTime } from "@/lib/format";
import WhatsAppNumberDialog from "./WhatsAppNumberDialog";
import WhatsAppStatus from "./WhatsAppStatus";
import { errorMessage, waFetch } from "./wa-api";

/**
 * The small WhatsApp card on a store's admin Overview (owner only): where its messages go, its
 * flags, and its last few messages. Editing the number and undoing "invalid" happen right here.
 */
export default function StoreWhatsAppCard({ data }: { data: StoreWhatsApp }) {
  const router = useRouter();
  const { store, data: messages } = data;
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function setInvalid(invalid: boolean) {
    setBusy(true);
    setError(null);
    try {
      await waFetch(`stores/${store.id}/invalid`, { method: "PUT", body: { invalid } });
      router.refresh();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="section">
      <div className="wa-card-head">
        <h2>{t.whatsapp.cardTitle}</h2>
        <Link href="/whatsapp" className="wa-muted">
          {t.whatsapp.cardOpen} →
        </Link>
      </div>

      <p style={{ margin: "0 0 8px" }}>
        {store.phone ? format(t.whatsapp.cardTo, { phone: store.phoneDisplay }) : t.whatsapp.cardNoNumber}
        {store.whatsappPhone && (
          <span className="wa-muted">
            {" "}
            · {format(t.whatsapp.cardOverride, { phone: store.businessPhone ? `+${store.businessPhone}` : t.common.dash })}
          </span>
        )}
      </p>

      <div className="wa-card-flags">
        {store.optedOut && <span className="badge badge-red">{t.whatsapp.exclusion.opted_out}</span>}
        {store.invalid && <span className="badge badge-red">{t.whatsapp.exclusion.invalid}</span>}
        {!store.invalid && store.problem === "invalid" && <span className="badge badge-red">{t.whatsapp.exclusion.invalid}</span>}
        {store.problem === "other_country" && <span className="badge badge-amber">{t.whatsapp.exclusion.other_country}</span>}
        {store.interested && <span className="badge badge-active">{t.whatsapp.interested}</span>}
        <button type="button" className="btn-link" onClick={() => setEditing(true)} disabled={busy}>
          {t.whatsapp.editNumber}
        </button>
        {store.invalid ? (
          <button type="button" className="btn-link" onClick={() => setInvalid(false)} disabled={busy}>
            {t.whatsapp.undoInvalid}
          </button>
        ) : (
          <button type="button" className="btn-link" onClick={() => setInvalid(true)} disabled={busy}>
            {t.whatsapp.markInvalid}
          </button>
        )}
      </div>
      {error && <div className="alert err">{format(t.whatsapp.actionFailed, { message: error })}</div>}

      {messages.length === 0 ? (
        <p className="hint" style={{ margin: 0 }}>
          {t.whatsapp.cardEmpty}
        </p>
      ) : (
        <div className="table-wrap">
          <table className="store-table">
            <thead>
              <tr>
                <th>{t.whatsapp.colTemplate}</th>
                <th>{t.whatsapp.colStatus}</th>
                <th>{t.whatsapp.colTime}</th>
                <th>{t.whatsapp.colReply}</th>
              </tr>
            </thead>
            <tbody>
              {messages.map((m) => (
                <tr key={m.id}>
                  <td>
                    <Link href={`/whatsapp/batches/${m.batchId}`}>{m.templateLabel}</Link>
                  </td>
                  <td>
                    <WhatsAppStatus status={m.status} />
                    {m.errorReason && <div className="wa-muted">{m.errorReason}</div>}
                  </td>
                  <td style={{ whiteSpace: "nowrap" }} suppressHydrationWarning>
                    {formatDateTime(m.at)}
                  </td>
                  <td className="wa-reply">{m.replyText || t.common.dash}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {editing && (
        <WhatsAppNumberDialog
          storeId={store.id}
          storeName={store.name}
          businessPhone={store.businessPhone}
          current={store.whatsappPhone}
          onCancel={() => setEditing(false)}
          onSaved={() => {
            setEditing(false);
            router.refresh();
          }}
        />
      )}
    </section>
  );
}
