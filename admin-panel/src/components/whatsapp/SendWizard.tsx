"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import type {
  WhatsAppAudience,
  WhatsAppBatch,
  WhatsAppExclusion,
  WhatsAppExclusionCounts,
  WhatsAppSettings,
  WhatsAppStoreFilters,
  WhatsAppStoreRow,
  WhatsAppStoresResponse,
  WhatsAppTemplate,
} from "@/lib/types";
import { t, format } from "@/i18n";
import { formatDateTime } from "@/lib/format";
import { countryByDial } from "@/lib/phone";
import ConfirmDialog from "@/components/ConfirmDialog";
import Button from "@/components/ui/Button";
import Spinner from "@/components/ui/Spinner";
import { Icon } from "@/components/icons";
import BatchProgress from "./BatchProgress";
import PhonePreview from "./PhonePreview";
import WhatsAppStatus from "./WhatsAppStatus";
import { cleanFilters, errorMessage, waFetch } from "./wa-api";

const PAGE_SIZE = 50;
const EXCLUSION_ORDER: WhatsAppExclusion[] = ["opted_out", "invalid", "other_country", "duplicate", "demo"];

/**
 * Who is ticked. "all" is every store matching the filters on the SERVER (not just the rows shown)
 * minus the ones unticked; "ids" is exactly the ticked stores, kept across filter changes so a
 * selection can be built from several searches.
 */
type Selection = { mode: "all"; excludeIds: Set<string> } | { mode: "ids"; ids: Set<string> };

const EMPTY: Selection = { mode: "ids", ids: new Set() };

/** "12 excluded (8 opted out, 4 invalid)". */
export function excludedLine(counts: WhatsAppExclusionCounts): string | null {
  const parts = EXCLUSION_ORDER.filter((k) => counts[k] > 0).map((k) => format(t.whatsapp.reasons[k], { count: counts[k] }));
  const total = EXCLUSION_ORDER.reduce((sum, k) => sum + counts[k], 0);
  return total > 0 ? format(t.whatsapp.excludedLine, { count: total, reasons: parts.join(", ") }) : null;
}

function selectionBody(sel: Selection) {
  return sel.mode === "all" ? { mode: "all" as const, excludeIds: [...sel.excludeIds] } : { mode: "ids" as const, ids: [...sel.ids] };
}

export default function SendWizard({ templates, settings }: { templates: WhatsAppTemplate[]; settings: WhatsAppSettings }) {
  // ---- Step 1: the template ----
  const [templateName, setTemplateName] = useState(templates[0]?.name ?? "");
  const template = templates.find((tpl) => tpl.name === templateName) ?? null;

  // ---- Step 2: filters, stores, selection ----
  const [filters, setFilters] = useState<WhatsAppStoreFilters>({});
  // The last finished store load, tagged with the filters it was for: "loading" is simply "the
  // filters on screen are not the ones the rows are for", so no effect has to flip a flag first.
  const [storesState, setStoresState] = useState<{
    key: string;
    data: WhatsAppStoresResponse | null;
    error: string | null;
  } | null>(null);
  const [selection, setSelection] = useState<Selection>(EMPTY);
  const [visible, setVisible] = useState(PAGE_SIZE);

  // "Already got this template" is about the template chosen in step 1.
  const apiFilters = useMemo(
    () => cleanFilters({ ...filters, template: filters.receivedTemplate ? templateName : "" }),
    [filters, templateName],
  );
  const filterKey = JSON.stringify(apiFilters);

  useEffect(() => {
    let alive = true;
    const timer = setTimeout(async () => {
      try {
        const qs = new URLSearchParams(JSON.parse(filterKey) as Record<string, string>).toString();
        const data = await waFetch<WhatsAppStoresResponse>(`stores${qs ? `?${qs}` : ""}`);
        if (!alive) return;
        setStoresState({ key: filterKey, data, error: null });
        setVisible(PAGE_SIZE);
      } catch (e) {
        // Keep the last rows on screen; say what went wrong above them.
        if (alive) setStoresState((prev) => ({ key: filterKey, data: prev?.data ?? null, error: errorMessage(e) }));
      }
    }, 300);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [filterKey]);

  const stores = storesState?.data ?? null;
  const storesLoading = storesState?.key !== filterKey;
  const storesError = storesState?.key === filterKey ? storesState.error : null;
  const rows = useMemo(() => stores?.data ?? [], [stores]);
  // Stores keep their country as a calling code; show it by name ("India (+91)"), A to Z. +1 is
  // shared by the US, Canada and others, so it reads as the US (lib/phone.ts countryByDial).
  const countryOptions = useMemo(
    () =>
      (stores?.options.countries ?? [])
        .map((code) => ({
          code,
          label: format(t.whatsapp.countryOption, { name: countryByDial(code)?.name ?? t.common.unknown, code }),
        }))
        .sort((a, b) => a.label.localeCompare(b.label)),
    [stores],
  );
  const matchingIds = useMemo(() => new Set(rows.map((r) => r.id)), [rows]);
  const isSelected = (id: string) =>
    selection.mode === "all" ? matchingIds.has(id) && !selection.excludeIds.has(id) : selection.ids.has(id);
  const selectedCount =
    selection.mode === "all"
      ? (stores?.total ?? 0) - [...selection.excludeIds].filter((id) => matchingIds.has(id)).length
      : selection.ids.size;
  const shown = rows.slice(0, visible);
  const allShownSelected = shown.length > 0 && shown.every((r) => isSelected(r.id));
  const someShownSelected = shown.some((r) => isSelected(r.id)) && !allShownSelected;
  const headerBox = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (headerBox.current) headerBox.current.indeterminate = someShownSelected;
  }, [someShownSelected]);

  function toggle(id: string) {
    setSelection((prev) => {
      if (prev.mode === "all") {
        const next = new Set(prev.excludeIds);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return { mode: "all", excludeIds: next };
      }
      const next = new Set(prev.ids);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return { mode: "ids", ids: next };
    });
  }

  /** The header box: every row shown on this page. */
  function toggleShown() {
    setSelection((prev) => {
      if (prev.mode === "all") {
        const next = new Set(prev.excludeIds);
        for (const r of shown) {
          if (allShownSelected) next.add(r.id);
          else next.delete(r.id);
        }
        return { mode: "all", excludeIds: next };
      }
      const next = new Set(prev.ids);
      for (const r of shown) {
        if (allShownSelected) next.delete(r.id);
        else next.add(r.id);
      }
      return { mode: "ids", ids: next };
    });
  }

  function setFilter<K extends keyof WhatsAppStoreFilters>(key: K, value: WhatsAppStoreFilters[K]) {
    setFilters((prev) => ({ ...prev, [key]: value }));
  }

  // ---- The audience: who a send would reach, worked out by the server ----
  const hasSelection = selection.mode === "all" ? (stores?.total ?? 0) > 0 : selection.ids.size > 0;
  const selectionKey = JSON.stringify(selectionBody(selection));
  // "All" follows the filters; a list of ids does not.
  const audienceFilterKey = selection.mode === "all" ? filterKey : "{}";
  const audienceKey = `${templateName}|${selectionKey}|${audienceFilterKey}`;
  const [audienceState, setAudienceState] = useState<{
    key: string;
    data: WhatsAppAudience | null;
    error: string | null;
  } | null>(null);

  useEffect(() => {
    if (!templateName || !hasSelection) return;
    let alive = true;
    const timer = setTimeout(async () => {
      try {
        const data = await waFetch<WhatsAppAudience>("audience", {
          method: "POST",
          body: { templateName, filters: JSON.parse(audienceFilterKey), selection: JSON.parse(selectionKey) },
        });
        if (alive) setAudienceState({ key: audienceKey, data, error: null });
      } catch (e) {
        if (alive) setAudienceState({ key: audienceKey, data: null, error: errorMessage(e) });
      }
    }, 400);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [templateName, hasSelection, audienceFilterKey, selectionKey, audienceKey]);

  // The last answer stays on screen while a newer one loads; Send waits for the current one.
  const audience = hasSelection ? (audienceState?.data ?? null) : null;
  const audienceLoading = hasSelection && audienceState?.key !== audienceKey;
  const audienceError = hasSelection && audienceState?.key === audienceKey ? audienceState.error : null;

  /** One click on the 7-day warning: leave those stores out. */
  function excludeRecent() {
    const ids = (audience?.recentSameTemplate ?? []).map((r) => r.businessId);
    setSelection((prev) => {
      if (prev.mode === "all") return { mode: "all", excludeIds: new Set([...prev.excludeIds, ...ids]) };
      const next = new Set(prev.ids);
      for (const id of ids) next.delete(id);
      return { mode: "ids", ids: next };
    });
  }

  // ---- Step 3: test, confirm, send ----
  const [testBusy, setTestBusy] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [batch, setBatch] = useState<WhatsAppBatch | null>(null);
  // One id per confirmed send: a double click or a retried request returns the same batch.
  const requestId = useRef<string | null>(null);

  async function sendTest() {
    setTestBusy(true);
    setTestResult(null);
    try {
      const res = await waFetch<{ to: string }>("test", {
        method: "POST",
        body: { templateName, ...(audience?.firstStore ? { businessId: audience.firstStore.id } : {}) },
      });
      setTestResult({ ok: true, text: format(t.whatsapp.testSent, { to: res.to }) });
    } catch (e) {
      setTestResult({ ok: false, text: format(t.whatsapp.actionFailed, { message: errorMessage(e) }) });
    } finally {
      setTestBusy(false);
    }
  }

  async function send() {
    setSending(true);
    setSendError(null);
    requestId.current ??= crypto.randomUUID();
    try {
      const created = await waFetch<WhatsAppBatch>("batches", {
        method: "POST",
        body: { templateName, filters: apiFilters, selection: selectionBody(selection), requestId: requestId.current },
      });
      setBatch(created);
      setConfirming(false);
    } catch (e) {
      setSendError(errorMessage(e));
      setConfirming(false);
    } finally {
      setSending(false);
    }
  }

  const startOver = useCallback(() => {
    setBatch(null);
    setSelection(EMPTY);
    setAudienceState(null);
    setTestResult(null);
    setSendError(null);
    requestId.current = null;
  }, []);

  if (batch) {
    return (
      <>
        <BatchProgress initial={batch} />
        <button type="button" className="btn-ghost" onClick={startOver}>
          {t.whatsapp.sendAnother}
        </button>
      </>
    );
  }

  if (templates.length === 0) return <div className="dashed-note">{t.whatsapp.noTemplates}</div>;

  const recipients = audience?.recipients ?? 0;
  const excluded = audience ? excludedLine(audience.excluded) : null;
  const recent = audience?.recentSameTemplate ?? [];

  return (
    <>
      {/* ---- Step 1 ---- */}
      <section className="section">
        <h2>{t.whatsapp.step1}</h2>
        <div className="wa-layout">
          <div>
            <label htmlFor="wa-template">{t.whatsapp.templateLabel}</label>
            <select id="wa-template" value={templateName} onChange={(e) => setTemplateName(e.target.value)}>
              {templates.map((tpl) => (
                <option key={tpl.name} value={tpl.name}>
                  {tpl.label} · {t.whatsapp.lang[tpl.language]} · {t.whatsapp.cat[tpl.category]}
                </option>
              ))}
            </select>
            {template && (
              <p className="hint">
                {t.whatsapp.metaName} <code className="wa-code">{template.name}</code>
              </p>
            )}
          </div>
          <PhonePreview preview={template?.preview ?? null} caption={t.whatsapp.previewSample} />
        </div>
      </section>

      {/* ---- Step 2 ---- */}
      <section className="section">
        <h2>{t.whatsapp.step2}</h2>
        <div className="filter-row">
          <input
            type="search"
            placeholder={t.whatsapp.searchPlaceholder}
            value={filters.q ?? ""}
            onChange={(e) => setFilter("q", e.target.value)}
            aria-label={t.whatsapp.searchPlaceholder}
          />
          <select
            value={filters.country ?? ""}
            onChange={(e) => setFilter("country", e.target.value)}
            aria-label={t.whatsapp.colCountry}
          >
            <option value="">{t.whatsapp.allCountries}</option>
            {countryOptions.map((o) => (
              <option key={o.code} value={o.code}>
                {o.label}
              </option>
            ))}
          </select>
          <select value={filters.city ?? ""} onChange={(e) => setFilter("city", e.target.value)} aria-label={t.whatsapp.colCity}>
            <option value="">{t.whatsapp.allCities}</option>
            {(stores?.options.cities ?? []).map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
          <select value={filters.area ?? ""} onChange={(e) => setFilter("area", e.target.value)} aria-label={t.whatsapp.colArea}>
            <option value="">{t.whatsapp.allAreas}</option>
            {(stores?.options.areas ?? []).map((a) => (
              <option key={a} value={a}>
                {a}
              </option>
            ))}
          </select>
          <select
            value={filters.category ?? ""}
            onChange={(e) => setFilter("category", e.target.value)}
            aria-label={t.whatsapp.colCategory}
          >
            <option value="">{t.whatsapp.allCategories}</option>
            {(stores?.options.categories ?? []).map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
          <select
            value={filters.active ?? ""}
            onChange={(e) => setFilter("active", e.target.value as WhatsAppStoreFilters["active"])}
            aria-label={t.whatsapp.colStatus}
          >
            <option value="">{t.whatsapp.anyActive}</option>
            <option value="true">{t.whatsapp.active}</option>
            <option value="false">{t.whatsapp.inactive}</option>
          </select>
        </div>
        <div className="filter-row">
          <label className="wa-inline">
            {t.whatsapp.createdFrom}
            <input
              type="date"
              value={filters.createdFrom ?? ""}
              max={filters.createdTo || undefined}
              onChange={(e) => setFilter("createdFrom", e.target.value)}
            />
          </label>
          <label className="wa-inline">
            {t.whatsapp.createdTo}
            <input
              type="date"
              value={filters.createdTo ?? ""}
              min={filters.createdFrom || undefined}
              onChange={(e) => setFilter("createdTo", e.target.value)}
            />
          </label>
          <select
            value={filters.messaged ?? ""}
            onChange={(e) => setFilter("messaged", e.target.value as WhatsAppStoreFilters["messaged"])}
            aria-label={t.whatsapp.anyMessaged}
          >
            <option value="">{t.whatsapp.anyMessaged}</option>
            <option value="never">{t.whatsapp.neverMessaged}</option>
            <option value="notInDays">{t.whatsapp.notMessagedIn}</option>
          </select>
          {filters.messaged === "notInDays" && (
            <label className="wa-inline">
              <input
                className="wa-days"
                type="number"
                min={1}
                max={3650}
                value={filters.days ?? ""}
                placeholder="30"
                onChange={(e) => setFilter("days", e.target.value)}
              />
              {t.whatsapp.days}
            </label>
          )}
          <select
            value={filters.receivedTemplate ?? ""}
            onChange={(e) => setFilter("receivedTemplate", e.target.value as WhatsAppStoreFilters["receivedTemplate"])}
            aria-label={t.whatsapp.anyReceived}
          >
            <option value="">{t.whatsapp.anyReceived}</option>
            <option value="include">{t.whatsapp.receivedInclude}</option>
            <option value="exclude">{t.whatsapp.receivedExclude}</option>
          </select>
          <select
            value={filters.lastStatus ?? ""}
            onChange={(e) => setFilter("lastStatus", e.target.value)}
            aria-label={t.whatsapp.anyLastStatus}
          >
            <option value="">{t.whatsapp.anyLastStatus}</option>
            {(["sent", "delivered", "read", "replied", "failed"] as const).map((s) => (
              <option key={s} value={s}>
                {format(t.whatsapp.lastStatusIs, { status: t.whatsapp.status[s] })}
              </option>
            ))}
          </select>
          <button type="button" className="btn-link" onClick={() => setFilters({})}>
            {t.whatsapp.clearFilters}
          </button>
          <span className="filter-count">
            {storesLoading ? (
              <>
                <Spinner size={12} /> {t.whatsapp.loadingStores}
              </>
            ) : (
              format(stores?.total === 1 ? t.whatsapp.matchCountOne : t.whatsapp.matchCount, { count: stores?.total ?? 0 })
            )}
          </span>
        </div>

        {storesError && <div className="alert err">{format(t.whatsapp.storesError, { message: storesError })}</div>}
        {stores?.truncated && <div className="alert warn">{t.whatsapp.truncated}</div>}

        <div className="wa-select-banner">
          {selection.mode === "all" ? (
            <span className="count">{format(t.whatsapp.allMatchingSelected, { count: stores?.total ?? 0 })}</span>
          ) : (
            <span className="count">
              {format(selectedCount === 1 ? t.whatsapp.selectedCountOne : t.whatsapp.selectedCount, { count: selectedCount })}
            </span>
          )}
          {selection.mode === "all" && selection.excludeIds.size > 0 && (
            <span>{format(selectedCount === 1 ? t.whatsapp.selectedCountOne : t.whatsapp.selectedCount, { count: selectedCount })}</span>
          )}
          {selection.mode === "ids" && (stores?.total ?? 0) > 0 && !stores?.truncated && (
            <button type="button" className="btn-link" onClick={() => setSelection({ mode: "all", excludeIds: new Set() })}>
              {format(t.whatsapp.selectAllMatching, { count: stores?.total ?? 0 })}
            </button>
          )}
          {(selection.mode === "all" || selection.ids.size > 0) && (
            <button type="button" className="btn-link" onClick={() => setSelection(EMPTY)}>
              {t.whatsapp.clearSelection}
            </button>
          )}
          {audience && excluded && <span className="wa-excluded-line">{excluded}</span>}
        </div>

        <div className="table-wrap">
          <table className="store-table">
            <thead>
              <tr>
                <th>
                  <input
                    ref={headerBox}
                    type="checkbox"
                    aria-label={t.whatsapp.selectAll}
                    checked={allShownSelected}
                    onChange={toggleShown}
                    style={{ width: "auto" }}
                  />
                </th>
                <th>{t.whatsapp.colStore}</th>
                <th>{t.whatsapp.colCategory}</th>
                <th>{t.whatsapp.colArea}</th>
                <th>{t.whatsapp.colCity}</th>
                <th>{t.whatsapp.colPhone}</th>
                <th>{t.whatsapp.colStatus}</th>
                <th>{t.whatsapp.colLastWhatsApp}</th>
              </tr>
            </thead>
            <tbody>
              {!storesLoading && rows.length === 0 && (
                <tr>
                  <td colSpan={8} className="empty-note">
                    {t.whatsapp.noStoresMatch}
                  </td>
                </tr>
              )}
              {shown.map((r) => (
                <StoreRow key={r.id} row={r} checked={isSelected(r.id)} onToggle={() => toggle(r.id)} />
              ))}
            </tbody>
          </table>
        </div>
        {rows.length > visible && (
          <div className="table-note" style={{ display: "flex", alignItems: "center", gap: 12 }}>
            {format(t.whatsapp.showingOf, { shown: visible, total: rows.length })}
            <button type="button" className="btn-ghost btn-small" onClick={() => setVisible((v) => v + PAGE_SIZE)}>
              {t.whatsapp.showMore}
            </button>
          </div>
        )}
      </section>

      {/* ---- Step 3 ---- */}
      <section className={`section ${hasSelection ? "" : "wa-step-muted"}`}>
        <h2>{t.whatsapp.step3}</h2>
        {!hasSelection ? (
          <p className="hint">{t.whatsapp.reviewEmpty}</p>
        ) : (
          <div className="wa-layout">
            <div>
              {audienceError && <div className="alert err">{format(t.whatsapp.actionFailed, { message: audienceError })}</div>}
              <div className="wa-summary">
                <div>
                  <div className="lbl">{t.whatsapp.summaryTemplate}</div>
                  <div className="val" style={{ fontSize: 15 }}>
                    {template?.label}
                  </div>
                  <div className="sub">
                    {template ? `${t.whatsapp.lang[template.language]} · ${t.whatsapp.cat[template.category]}` : ""}
                  </div>
                </div>
                <div>
                  <div className="lbl">{t.whatsapp.summaryRecipients}</div>
                  <div className="val">{audienceLoading && !audience ? <Spinner size={14} /> : recipients}</div>
                  <div className="sub">{excluded ?? ""}</div>
                </div>
                <div>
                  <div className="lbl">{t.whatsapp.summaryCost}</div>
                  <div className="val">{audience ? format(t.whatsapp.costTotal, { total: audience.cost.totalInr.toFixed(2) }) : "—"}</div>
                  <div className="sub">
                    {audience
                      ? format(t.whatsapp.costLine, {
                          count: audience.cost.recipients,
                          rate: audience.cost.rateInr,
                          subtotal: audience.cost.subtotalInr.toFixed(2),
                          gst: audience.cost.gstPercent,
                          gstAmount: audience.cost.gstInr.toFixed(2),
                        })
                      : ""}
                  </div>
                </div>
              </div>
              <p className="wa-muted" style={{ marginTop: -6 }}>
                {t.whatsapp.costNote}
              </p>

              {recent.length > 0 && (
                <div className="alert warn" style={{ display: "flex", flexWrap: "wrap", gap: 10, alignItems: "center" }}>
                  <span>
                    {recent.length === 1 ? t.whatsapp.recentWarningOne : format(t.whatsapp.recentWarning, { count: recent.length })}{" "}
                    <span className="wa-muted">
                      ({recent.slice(0, 5).map((r) => r.name).join(", ")}
                      {recent.length > 5 ? ", …" : ""})
                    </span>
                  </span>
                  <button type="button" className="btn-ghost btn-small" onClick={excludeRecent}>
                    {t.whatsapp.excludeRecent}
                  </button>
                </div>
              )}

              {audience && recipients === 0 && <div className="alert warn">{t.whatsapp.nobodyToSend}</div>}
              {sendError && <div className="alert err">{format(t.whatsapp.actionFailed, { message: sendError })}</div>}
              {testResult && <div className={`alert ${testResult.ok ? "ok" : "err"}`}>{testResult.text}</div>}

              <div className="wa-actions">
                <Button
                  type="button"
                  className="btn-ghost"
                  onClick={sendTest}
                  loading={testBusy}
                  disabled={!settings.enabled || !template}
                >
                  <Icon name="send" size={15} style={{ display: "inline-block", verticalAlign: "-2px", marginRight: 6 }} />
                  {t.whatsapp.sendTest}
                </Button>
                <button
                  type="button"
                  className="btn-primary"
                  onClick={() => setConfirming(true)}
                  disabled={!settings.enabled || !audience || recipients === 0 || audienceLoading}
                >
                  {recipients === 1 ? t.whatsapp.sendButtonOne : format(t.whatsapp.sendButton, { count: recipients })}
                </button>
                {audienceLoading && (
                  <span className="wa-muted">
                    <Spinner size={12} /> {t.whatsapp.checking}
                  </span>
                )}
              </div>
            </div>
            <PhonePreview
              preview={audience?.preview ?? template?.preview ?? null}
              caption={
                audience?.firstStore ? format(t.whatsapp.previewFirst, { name: audience.firstStore.name }) : t.whatsapp.previewSample
              }
            />
          </div>
        )}
      </section>

      {confirming && audience && template && (
        <ConfirmDialog
          title={format(recipients === 1 ? t.whatsapp.confirmTitleOne : t.whatsapp.confirmTitle, {
            template: template.label,
            count: recipients,
          })}
          body={format(t.whatsapp.confirmBody, {
            minutes: Math.max(1, Math.ceil(recipients / 60)),
            total: audience.cost.totalInr.toFixed(2),
          })}
          confirmLabel={t.whatsapp.confirmSend}
          busy={sending}
          onConfirm={send}
          onCancel={() => setConfirming(false)}
        />
      )}
    </>
  );
}

function StoreRow({ row: r, checked, onToggle }: { row: WhatsAppStoreRow; checked: boolean; onToggle: () => void }) {
  return (
    <tr className={checked ? "sel" : undefined}>
      <td>
        <input
          type="checkbox"
          aria-label={format(t.whatsapp.selectOne, { name: r.name || t.common.unnamed })}
          checked={checked}
          onChange={onToggle}
          style={{ width: "auto" }}
        />
      </td>
      <td className="nm">
        <Link href={`/stores/${r.id}`}>{r.name || t.common.unnamed}</Link>
        {r.interested && (
          <>
            {" "}
            <span className="badge badge-active">{t.whatsapp.interested}</span>
          </>
        )}
      </td>
      <td>{r.category || t.common.dash}</td>
      <td>{r.area || t.common.dash}</td>
      <td>{r.city || t.common.dash}</td>
      <td style={{ whiteSpace: "nowrap" }}>{r.phoneDisplay || t.common.dash}</td>
      <td>
        <span className={`badge ${r.isActive ? "badge-active" : "badge-inactive"}`}>
          {r.isActive ? t.whatsapp.active : t.whatsapp.inactive}
        </span>
        {r.exclusion && (
          <>
            {" "}
            <span className={`badge ${r.exclusion === "duplicate" || r.exclusion === "demo" ? "badge-amber" : "badge-red"}`}>
              {t.whatsapp.exclusion[r.exclusion]}
            </span>
          </>
        )}
      </td>
      <td>
        {r.lastMessageAt ? (
          <>
            <WhatsAppStatus status={r.lastStatus} />
            <div className="wa-muted" suppressHydrationWarning>
              {formatDateTime(r.lastMessageAt)}
            </div>
          </>
        ) : (
          <span className="wa-muted">{t.whatsapp.never}</span>
        )}
      </td>
    </tr>
  );
}
