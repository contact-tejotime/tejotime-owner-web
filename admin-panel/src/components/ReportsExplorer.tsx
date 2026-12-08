"use client";

import { useMemo, useState } from "react";
import type { Money, StoreListItem } from "@/lib/types";
import { downloadCsv } from "@/lib/csv";
import { formatCount, formatDateTime, formatMoney, moneyToDecimalString } from "@/lib/format";
import { t, format } from "@/i18n";
import { SearchIcon } from "@/components/icons";

export interface VisitReportRow {
  id: string;
  storeId: string;
  storeName: string;
  completedAt: string;
  serviceName: string | null;
  amount: Money;
}

export interface RevenueReportRow {
  storeId: string;
  storeName: string;
  visits: number;
  revenue: Money;
}

/**
 * Client half of the Reports page: search + store filter over the
 * server-fetched rows (per-store revenue totals or visits), and a
 * CSV export of exactly what's filtered. The report tab and date range live in
 * the querystring (server refetch).
 */
export default function ReportsExplorer({
  report,
  revenue,
  visits,
  stores,
  visitsTruncated = false,
}: {
  report: "revenue" | "visits";
  revenue: RevenueReportRow[];
  visits: VisitReportRow[];
  stores: StoreListItem[];
  /** True when at least one store's visit rows were capped by the backend. */
  visitsTruncated?: boolean;
}) {
  const [search, setSearch] = useState("");
  const [storeId, setStoreId] = useState("");

  const revenueRows = useMemo(() => {
    const q = search.trim().toLowerCase();
    return revenue.filter((r) => {
      if (storeId && r.storeId !== storeId) return false;
      return !q || r.storeName.toLowerCase().includes(q);
    });
  }, [revenue, storeId, search]);

  const visitRows = useMemo(() => {
    const q = search.trim().toLowerCase();
    return visits.filter((v) => {
      if (storeId && v.storeId !== storeId) return false;
      if (!q) return true;
      return v.storeName.toLowerCase().includes(q) || (v.serviceName ?? "").toLowerCase().includes(q);
    });
  }, [visits, storeId, search]);

  const count = report === "revenue" ? revenueRows.length : visitRows.length;
  const total = report === "revenue" ? revenue.length : visits.length;

  function exportCsv() {
    if (report === "revenue") {
      downloadCsv(t.reports.csvRevenueFile, [
        [t.reports.csvStore, t.reports.csvRevenue, t.reports.csvVisits, t.reports.csvCurrency],
        ...revenueRows.map((r) => [
          r.storeName,
          moneyToDecimalString(r.revenue),
          String(r.visits),
          r.revenue.currency,
        ]),
      ]);
    } else {
      downloadCsv(t.reports.csvVisitFile, [
        [t.reports.csvStore, t.reports.csvVisitDatetime, t.reports.csvService, t.reports.csvAmount, t.reports.csvCurrency],
        ...visitRows.map((v) => [
          v.storeName,
          v.completedAt,
          v.serviceName ?? "",
          moneyToDecimalString(v.amount),
          v.amount.currency,
        ]),
      ]);
    }
  }

  return (
    <div className="section">
      <div className="filter-row">
        <div className="search-box">
          <SearchIcon />
          <input
            type="search"
            placeholder={report === "revenue" ? t.reports.searchStore : t.reports.searchStoreService}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
        <select value={storeId} onChange={(e) => setStoreId(e.target.value)}>
          <option value="">{t.reports.allStores}</option>
          {stores.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name || t.common.unnamed}
            </option>
          ))}
        </select>
        <span className="filter-count">
          {format(total === 1 ? t.reports.rowCountOne : t.reports.rowCount, {
            shown: formatCount(count),
            total: formatCount(total),
          })}
        </span>
        <button type="button" className="btn-primary" style={{ padding: "9px 16px", fontSize: 14 }} onClick={exportCsv} disabled={count === 0}>
          {t.common.exportCsv}
        </button>
      </div>

      {report === "visits" && visitsTruncated && (
        <div className="table-note" role="note" style={{ marginBottom: 8 }}>
          {t.reports.truncatedVisits}
        </div>
      )}

      <div className="table-wrap">
        {report === "revenue" ? (
          <table className="store-table">
            <thead>
              <tr>
                <th>{t.reports.colStore}</th>
                <th className="num">{t.reports.colRevenue}</th>
                <th className="num">{t.reports.colVisits}</th>
              </tr>
            </thead>
            <tbody>
              {revenueRows.length === 0 && (
                <tr>
                  <td colSpan={3} className="empty-note">
                    {t.reports.emptyRevenue}
                  </td>
                </tr>
              )}
              {revenueRows.map((r) => (
                <tr key={r.storeId}>
                  <td className="nm">{r.storeName}</td>
                  <td className="num">{formatMoney(r.revenue)}</td>
                  <td className="num">{formatCount(r.visits)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <table className="store-table">
            <thead>
              <tr>
                <th>{t.reports.colStore}</th>
                <th>{t.reports.colVisitDatetime}</th>
                <th>{t.reports.colService}</th>
                <th className="num">{t.reports.colAmount}</th>
              </tr>
            </thead>
            <tbody>
              {visitRows.length === 0 && (
                <tr>
                  <td colSpan={4} className="empty-note">
                    {t.reports.emptyVisits}
                  </td>
                </tr>
              )}
              {visitRows.map((v) => (
                <tr key={v.id}>
                  <td className="nm">{v.storeName}</td>
                  <td>{formatDateTime(v.completedAt)}</td>
                  <td>{v.serviceName || t.common.unknown}</td>
                  <td className="num">{formatMoney(v.amount)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
