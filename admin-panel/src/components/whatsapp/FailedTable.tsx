"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import type { WhatsAppBatch, WhatsAppFailedMessage, WhatsAppTemplate } from "@/lib/types";
import { t, format } from "@/i18n";
import { formatDateTime } from "@/lib/format";
import { downloadCsv } from "@/lib/csv";
import ConfirmDialog from "@/components/ConfirmDialog";
import Button from "@/components/ui/Button";
import { Icon } from "@/components/icons";
import WhatsAppFilters from "./WhatsAppFilters";
import WhatsAppNumberDialog from "./WhatsAppNumberDialog";
import { errorMessage, waFetch } from "./wa-api";

/**
 * The Failed messages tab: every failure not dealt with yet, from the send itself or from Meta's
 * later "failed" report, with Meta's code and a plain reason. Retry makes a new batch (to each
 * store's CURRENT number); "Mark number invalid" keeps the store out of every future send.
 */
export default function FailedTable({
  rows,
  templates,
  filters,
}: {
  rows: WhatsAppFailedMessage[];
  templates: WhatsAppTemplate[];
  filters: { template: string; from: string; to: string };
}) {
  const router = useRouter();
  const [ticked, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState<"retry" | "invalid" | null>(null);
  const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);
  const [confirmInvalid, setConfirmInvalid] = useState(false);
  const [editing, setEditing] = useState<WhatsAppFailedMessage | null>(null);

  // A refresh after an action replaces the rows: a tick on a row that has gone (retried, marked
  // invalid) no longer counts.
  const selected = useMemo(() => {
    const ids = new Set(rows.map((r) => r.id));
    return new Set([...ticked].filter((id) => ids.has(id)));
  }, [rows, ticked]);

  const allSelected = rows.length > 0 && rows.every((r) => selected.has(r.id));
  const someSelected = rows.some((r) => selected.has(r.id)) && !allSelected;
  const headerBox = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (headerBox.current) headerBox.current.indeterminate = someSelected;
  }, [someSelected]);

  function toggle(id: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  const selectedRows = rows.filter((r) => selected.has(r.id));
  const selectedStores = [...new Set(selectedRows.map((r) => r.businessId))];

  async function retry() {
    setBusy("retry");
    setNotice(null);
    try {
      const res = await waFetch<{ batches: WhatsAppBatch[]; retried: number }>("failed/retry", {
        method: "POST",
        body: { messageIds: [...selected] },
      });
      setNotice({
        ok: true,
        text:
          res.retried === 0
            ? t.whatsapp.retriedNone
            : res.retried === 1
              ? t.whatsapp.retriedOne
              : format(t.whatsapp.retried, { count: res.retried }),
      });
      setSelected(new Set());
      router.refresh();
    } catch (e) {
      setNotice({ ok: false, text: format(t.whatsapp.actionFailed, { message: errorMessage(e) }) });
    } finally {
      setBusy(null);
    }
  }

  async function markInvalid() {
    setBusy("invalid");
    setNotice(null);
    try {
      for (const id of selectedStores) {
        await waFetch(`stores/${id}/invalid`, { method: "PUT", body: { invalid: true } });
      }
      setNotice({ ok: true, text: t.whatsapp.markedInvalid });
      setSelected(new Set());
      router.refresh();
    } catch (e) {
      setNotice({ ok: false, text: format(t.whatsapp.actionFailed, { message: errorMessage(e) }) });
    } finally {
      setBusy(null);
      setConfirmInvalid(false);
    }
  }

  function exportCsv() {
    downloadCsv(`${t.whatsapp.csv.failed}.csv`, [
      [t.whatsapp.colStore, t.whatsapp.colPhone, t.whatsapp.colTemplate, t.whatsapp.colDate, t.whatsapp.colCode, t.whatsapp.colError],
      ...rows.map((r) => [
        r.storeName,
        r.phoneDisplay,
        r.templateLabel,
        formatDateTime(r.failedAt ?? r.createdAt),
        r.errorCode ?? "",
        r.errorReason ?? "",
      ]),
    ]);
  }

  return (
    <div className="section">
      <p className="hint" style={{ marginTop: 0 }}>
        {t.whatsapp.failedHint}
      </p>
      <WhatsAppFilters templates={templates} values={filters} />

      {selected.size > 0 && (
        <div className="bulk-bar">
          <span className="count">
            {format(selected.size === 1 ? t.whatsapp.selectedCountOne : t.whatsapp.selectedCount, { count: selected.size })}
          </span>
          <button type="button" onClick={retry} disabled={busy !== null}>
            <Icon name="rotateCcw" size={13} /> {t.whatsapp.retrySelected}
          </button>
          <button type="button" onClick={() => setConfirmInvalid(true)} disabled={busy !== null}>
            {t.whatsapp.markInvalid}
          </button>
          <button type="button" className="clear" onClick={() => setSelected(new Set())} disabled={busy !== null}>
            <Icon name="x" size={13} /> {t.whatsapp.clearSelection}
          </button>
        </div>
      )}
      {notice && <div className={`alert ${notice.ok ? "ok" : "err"}`}>{notice.text}</div>}

      <div className="table-wrap">
        <table className="store-table">
          <thead>
            <tr>
              <th>
                <input
                  ref={headerBox}
                  type="checkbox"
                  aria-label={t.whatsapp.selectAll}
                  checked={allSelected}
                  onChange={() => setSelected(allSelected ? new Set() : new Set(rows.map((r) => r.id)))}
                  style={{ width: "auto" }}
                />
              </th>
              <th>{t.whatsapp.colStore}</th>
              <th>{t.whatsapp.colPhone}</th>
              <th>{t.whatsapp.colTemplate}</th>
              <th>{t.whatsapp.colDate}</th>
              <th>{t.whatsapp.colCode}</th>
              <th>{t.whatsapp.colError}</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 && (
              <tr>
                <td colSpan={8} className="empty-note">
                  {t.whatsapp.failedEmpty}
                </td>
              </tr>
            )}
            {rows.map((r) => (
              <tr key={r.id} className={selected.has(r.id) ? "sel" : undefined}>
                <td>
                  <input
                    type="checkbox"
                    aria-label={format(t.whatsapp.selectOne, { name: r.storeName || t.common.unnamed })}
                    checked={selected.has(r.id)}
                    onChange={() => toggle(r.id)}
                    style={{ width: "auto" }}
                  />
                </td>
                <td className="nm">
                  <Link href={`/stores/${r.businessId}`}>{r.storeName || t.common.unnamed}</Link>
                  {r.store.invalid && (
                    <>
                      {" "}
                      <span className="badge badge-red">{t.whatsapp.exclusion.invalid}</span>
                    </>
                  )}
                  {r.store.optedOut && (
                    <>
                      {" "}
                      <span className="badge badge-red">{t.whatsapp.exclusion.opted_out}</span>
                    </>
                  )}
                </td>
                <td style={{ whiteSpace: "nowrap" }}>{r.phoneDisplay}</td>
                <td>{r.templateLabel}</td>
                <td style={{ whiteSpace: "nowrap" }} suppressHydrationWarning>
                  {formatDateTime(r.failedAt ?? r.createdAt)}
                </td>
                <td>{r.errorCode ? <code className="wa-code">{r.errorCode}</code> : t.common.dash}</td>
                <td className="wa-reason">{r.errorReason ?? t.common.dash}</td>
                <td style={{ whiteSpace: "nowrap" }}>
                  <button type="button" className="btn-link" onClick={() => setEditing(r)}>
                    {t.whatsapp.editNumber}
                  </button>
                  <div>
                    <Link className="wa-muted" href={`/stores/${r.businessId}/settings`}>
                      {t.whatsapp.storeSettings}
                    </Link>
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {rows.length > 0 && (
        <div style={{ marginTop: 12 }}>
          <Button type="button" className="btn-ghost btn-small" onClick={exportCsv}>
            {t.common.exportCsv}
          </Button>
        </div>
      )}

      {confirmInvalid && (
        <ConfirmDialog
          title={
            selectedStores.length === 1
              ? t.whatsapp.markInvalidTitleOne
              : format(t.whatsapp.markInvalidTitle, { count: selectedStores.length })
          }
          body={t.whatsapp.markInvalidBody}
          confirmLabel={t.whatsapp.markInvalid}
          danger
          busy={busy === "invalid"}
          onConfirm={markInvalid}
          onCancel={() => setConfirmInvalid(false)}
        />
      )}

      {/* The Failed list is WhatsApp Messaging's own batches: always a store (never a typed number). */}
      {editing?.businessId && (
        <WhatsAppNumberDialog
          storeId={editing.businessId}
          storeName={editing.storeName}
          businessPhone={editing.store.businessPhone}
          current={editing.store.whatsappPhone}
          onCancel={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            setNotice({ ok: true, text: t.whatsapp.numberSaved });
            router.refresh();
          }}
        />
      )}
    </div>
  );
}
