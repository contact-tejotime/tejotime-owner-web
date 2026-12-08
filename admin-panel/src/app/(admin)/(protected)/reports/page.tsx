import Link from "next/link";
import DateRangeFilter from "@/components/DateRangeFilter";
import ReportsExplorer, { type RevenueReportRow, type VisitReportRow } from "@/components/ReportsExplorer";
import { listBusinesses, listStoreVisits } from "@/lib/server-api";
import { t } from "@/i18n";

export const dynamic = "force-dynamic";

function isoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/**
 * Reports — real, filterable, exportable views over revenue and visits across
 * all stores. Tab + date range live in the querystring (server refetch); the
 * search and store filter are client-side in ReportsExplorer. No customer list, names
 * or phones, on purpose (docs/admin-customer-data.md).
 */
export default async function ReportsPage({
  searchParams,
}: {
  searchParams: Promise<{ report?: string; from?: string; to?: string }>;
}) {
  const sp = await searchParams;
  const report = sp.report === "visits" ? ("visits" as const) : ("revenue" as const);

  // Both reports default to the last 30 days, shown in the date inputs so the
  // covered window is always visible.
  let from = sp.from ?? "";
  let to = sp.to ?? "";
  if (!from && !to) {
    const now = new Date();
    to = isoDate(now);
    from = isoDate(new Date(now.getTime() - 30 * 86_400_000));
  }

  const stores = await listBusinesses();

  let revenueRows: RevenueReportRow[] = [];
  let visitRows: VisitReportRow[] = [];
  let visitsTruncated = false;

  // Both reports need the per-store visits fetch (its summary is range-accurate
  // even when the row list is truncated).
  const perStore = await Promise.all(
    stores.map(async (s) => ({ store: s, res: await listStoreVisits(s.id, from || undefined, to || undefined) })),
  );

  if (report === "revenue") {
    revenueRows = perStore
      .flatMap(({ store, res }) =>
        res
          ? [{ storeId: store.id, storeName: store.name || t.common.unnamed, visits: res.summary.visits, revenue: res.summary.revenue }]
          : [],
      )
      .sort((a, b) => b.revenue.amount - a.revenue.amount);
  } else {
    // A store's visit rows are capped by the backend; flag it so the table can
    // say the export/list may be incomplete (the revenue summary stays accurate).
    visitsTruncated = perStore.some(({ res }) => res != null && res.meta.total > res.meta.shown);

    visitRows = perStore
      .flatMap(({ store, res }) =>
        (res?.data ?? []).map((v) => ({
          id: v.id,
          storeId: store.id,
          storeName: store.name || t.common.unnamed,
          completedAt: v.completedAt,
          serviceName: v.serviceName,
          amount: v.amount,
        })),
      )
      .sort((a, b) => b.completedAt.localeCompare(a.completedAt));
  }

  const dateQs = `${from ? `&from=${from}` : ""}${to ? `&to=${to}` : ""}`;

  return (
    <div className="wrap">
      <div className="page-head">
        <h1>{t.reports.title}</h1>
        <p>{t.reports.subtitle}</p>
      </div>

      <div className="filter-row">
        <div className="range-toggle">
          <Link href={`/reports?report=revenue${dateQs}`} className={report === "revenue" ? "active" : ""}>
            {t.reports.tabRevenue}
          </Link>
          <Link href={`/reports?report=visits${dateQs}`} className={report === "visits" ? "active" : ""}>
            {t.reports.tabVisits}
          </Link>
        </div>
      </div>

      {/* Keyed so the draft inputs re-sync when the applied range changes (the
          component keeps its drafts in state, which survives client navigations). */}
      <DateRangeFilter key={`${from}|${to}`} from={from} to={to} />

      <ReportsExplorer
        report={report}
        revenue={revenueRows}
        visits={visitRows}
        stores={stores}
        visitsTruncated={visitsTruncated}
      />
    </div>
  );
}
