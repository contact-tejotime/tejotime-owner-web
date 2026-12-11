"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { t, format, plural } from "@/i18n";
import { Icon } from "@/components/icons";
import Button from "@/components/ui/Button";
import { mcFetch, mcUploadCsv, mcUrl, errorMessage } from "./mc-api";
import { useMcToast } from "./McToast";
import { useInBrowser } from "./hooks";
import McConfirm from "./McConfirm";
import FilterPill from "./FilterPill";
import { enrollmentBadge, verifyBadge, verifyLabel } from "./campaign-utils";
import { ENROLLMENT_STATUSES, LEAD_INTERESTS } from "./types";
import type { LeadCounts, LeadListItem, LeadPage, RecoverResult } from "./types";

const PAGE_SIZE = 100;
const MAX_IMPORT_BYTES = 25 * 1024 * 1024;
/** What "Apply enrollment" offers (Quickly's list: "Needs custom email" is set by MailCRM itself). */
const BULK_STATUSES = ["active", "contacted", "completed", "bounced", "unsubscribed", "wrong_person"] as const;

export type LeadsTab = "all" | "bad";

/** Who is selected: a list of ids, or "everything matching the filters" minus some. */
interface Selection {
  all: boolean;
  ids: Set<string>;
  excluded: Set<string>;
}
const NONE: Selection = { all: false, ids: new Set(), excluded: new Set() };

type Asking =
  | { kind: "delete" }
  | { kind: "status"; status: string }
  | { kind: "reenroll"; items: { leadId: string; email: string }[] }
  | { kind: "recoverCsv"; file: File }
  | null;

/** A lead that bounced or whose address failed the check: the ones a corrected address can bring back. */
function isRecoverable(x: LeadListItem): boolean {
  return x.verificationStatus === "invalid" || x.campaigns.some((c) => c.status === "bounced");
}

/**
 * MailCRM → Leads (docs/mailcrm.md §Leads): every lead across campaigns. Search and filters run on
 * the server, so "select all" acts on every matching lead. The Bounced & invalid tab is for
 * fixing addresses: edit the email in the row, then Save & recover puts the lead back into every
 * campaign it was in.
 */
export default function LeadsView({ initialTab, initialPage, initialCounts }: { initialTab: LeadsTab; initialPage: LeadPage; initialCounts: LeadCounts }) {
  const l = t.mailcrm.leadsPage;
  const toast = useMcToast();
  const inBrowser = useInBrowser();
  const [tab, setTab] = useState<LeadsTab>(initialTab);
  const [status, setStatus] = useState("all");
  const [interest, setInterest] = useState("all");
  const [query, setQuery] = useState("");
  const [search, setSearch] = useState("");
  const [pageNo, setPageNo] = useState(1);
  const [page, setPage] = useState<LeadPage>(initialPage);
  const [counts, setCounts] = useState<LeadCounts>(initialCounts);
  const [error, setError] = useState<string | null>(null);
  const [selection, setSelection] = useState<Selection>(NONE);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [bulkStatus, setBulkStatus] = useState<string>("active");
  const [asking, setAsking] = useState<Asking>(null);
  const [busy, setBusy] = useState(false);
  const [rowBusy, setRowBusy] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  // Search waits for a pause in typing; a new search starts at page 1 with nothing selected.
  const searchRef = useRef("");
  useEffect(() => {
    const id = setTimeout(() => {
      const next = query.trim();
      if (next === searchRef.current) return;
      searchRef.current = next;
      setSearch(next);
      setPageNo(1);
      setSelection(NONE);
    }, 350);
    return () => clearTimeout(id);
  }, [query]);

  // The same filters build the list, the export and a "select all" (Quickly's buildLeadsQueryParams).
  const filters = useMemo(
    () => ({
      q: search || undefined,
      status: tab === "all" && status !== "all" ? status : undefined,
      badOnly: tab === "bad",
      interest: interest !== "all" ? interest : undefined,
    }),
    [search, tab, status, interest],
  );

  // Loading = the rows shown are not yet those of the current filters and page.
  const requestKey = JSON.stringify([filters, pageNo]);
  const [loadedKey, setLoadedKey] = useState(requestKey);
  const loading = loadedKey !== requestKey;
  // An answer for filters or a page that have since changed is dropped.
  const currentKey = useRef(requestKey);
  useEffect(() => {
    currentKey.current = requestKey;
  });

  // State is set only in the promise's callbacks: this runs from an effect.
  const load = useCallback(() => {
    const key = JSON.stringify([filters, pageNo]);
    return Promise.all([
      mcFetch<LeadPage>("leads/page", { query: { ...filters, badOnly: filters.badOnly || undefined, page: pageNo, pageSize: PAGE_SIZE } }),
      mcFetch<LeadCounts>("leads/counts"),
    ])
      .then(([p, c]) => {
        if (key !== currentKey.current) return;
        setPage(p);
        setCounts(c);
        setError(null);
      })
      .catch((e) => {
        if (key === currentKey.current) setError(errorMessage(e));
      })
      .finally(() => {
        if (key === currentKey.current) setLoadedKey(key);
      });
  }, [filters, pageNo]);

  useEffect(() => {
    if (requestKey !== loadedKey) void load();
  }, [requestKey, loadedKey, load]);

  const changeView = (patch: { tab?: LeadsTab; status?: string; interest?: string }) => {
    if (patch.tab !== undefined) {
      setTab(patch.tab);
      window.history.replaceState(null, "", patch.tab === "bad" ? "/mailcrm/leads?tab=bad" : "/mailcrm/leads");
    }
    if (patch.status !== undefined) setStatus(patch.status);
    if (patch.interest !== undefined) setInterest(patch.interest);
    setPageNo(1);
    setSelection(NONE);
  };

  const reload = async () => {
    setSelection(NONE);
    await load();
  };

  // ---- Selection ----

  const items = page.items;
  const total = page.total;
  const isSelected = (id: string) => (selection.all ? !selection.excluded.has(id) : selection.ids.has(id));
  const selectedCount = selection.all ? Math.max(0, total - selection.excluded.size) : selection.ids.size;
  const pageAllSelected = items.length > 0 && items.every((x) => isSelected(x.id));

  const toggleOne = (id: string) =>
    setSelection((s) => {
      const key = s.all ? "excluded" : "ids";
      const next = new Set(s[key]);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return { ...s, [key]: next };
    });
  const togglePage = () =>
    setSelection((s) => {
      if (s.all) {
        const excluded = new Set(s.excluded);
        items.forEach((x) => (pageAllSelected ? excluded.add(x.id) : excluded.delete(x.id)));
        return { ...s, excluded };
      }
      const ids = new Set(s.ids);
      items.forEach((x) => (pageAllSelected ? ids.delete(x.id) : ids.add(x.id)));
      return { ...s, ids };
    });

  const selectionBody = () => ({
    allSelected: selection.all,
    leadIds: selection.all ? [] : [...selection.ids],
    excludedIds: selection.all ? [...selection.excluded] : [],
    filters: { q: filters.q, status: filters.status, badOnly: filters.badOnly, interest: filters.interest },
  });

  const draftOf = (x: LeadListItem) => drafts[x.id] ?? x.email;

  // ---- Actions ----

  function askReenroll() {
    if (selection.all) {
      // Each lead needs its own corrected address, which can't be given for leads nobody looked at.
      toast.info(l.reenrollNeedsRows);
      return;
    }
    const targets = items.filter((x) => selection.ids.has(x.id) && isRecoverable(x));
    if (!targets.length) {
      toast.info(l.reenrollNone);
      return;
    }
    const list = targets.map((x) => ({ leadId: x.id, email: draftOf(x).trim() })).filter((x) => x.email);
    if (!list.length) {
      toast.err(l.reenrollNoEmail);
      return;
    }
    setAsking({ kind: "reenroll", items: list });
  }

  async function confirmAsking() {
    if (!asking) return;
    setBusy(true);
    try {
      if (asking.kind === "delete") {
        const r = await mcFetch<{ deleted: number }>("leads/bulk-delete-selection", { method: "POST", body: selectionBody() });
        toast.ok(plural(r.deleted, l.deletedOne, l.deleted));
      } else if (asking.kind === "status") {
        const r = await mcFetch<{ updated: number }>("leads/bulk-status", { method: "POST", body: { ...selectionBody(), enrollmentStatus: asking.status } });
        toast.ok(plural(r.updated, l.statusSetOne, l.statusSet));
      } else if (asking.kind === "reenroll") {
        const r = await mcFetch<RecoverResult>("leads/bulk-recover", { method: "POST", body: { items: asking.items, verifyEmail: true } });
        recoveredToast(r);
      } else {
        const r = await mcUploadCsv<RecoverResult>("leads/recover-import", asking.file, { verifyEmails: true });
        recoveredToast(r);
      }
      setAsking(null);
      await reload();
    } catch (e) {
      toast.err(errorMessage(e));
      if (asking.kind === "recoverCsv") setAsking(null);
    } finally {
      setBusy(false);
    }
  }

  function recoveredToast(r: RecoverResult) {
    const msg = plural(r.recovered, l.recoveredOne, l.recovered);
    const skipped = r.errors.length ? ` ${plural(r.errors.length, l.skippedOne, l.skipped)} ${skippedWhy(r.errors)}` : "";
    const verify = r.verificationQueued ? ` ${l.verifying}` : "";
    if (r.errors.length) toast.warn(msg + skipped + verify);
    else toast.ok(msg + verify);
  }

  async function recoverOne(x: LeadListItem) {
    const email = draftOf(x).trim();
    if (!email) {
      toast.err(l.needEmail);
      return;
    }
    setRowBusy(x.id);
    try {
      await mcFetch(`leads/${x.id}/recover`, { method: "POST", body: { email, verifyEmail: true } });
      toast.ok(format(l.recoveredLead, { email }));
      setDrafts((d) => {
        const next = { ...d };
        delete next[x.id];
        return next;
      });
      await reload();
    } catch (e) {
      toast.err(errorMessage(e));
    } finally {
      setRowBusy(null);
    }
  }

  async function activeOnly(x: LeadListItem) {
    setRowBusy(x.id);
    try {
      await mcFetch(`leads/${x.id}`, { method: "PATCH", body: { enrollmentStatus: "active" } });
      toast.ok(format(l.activeDone, { email: x.email }));
      await reload();
    } catch (e) {
      toast.err(errorMessage(e));
    } finally {
      setRowBusy(null);
    }
  }

  function pickCsv(file: File) {
    if (file.size > MAX_IMPORT_BYTES) {
      toast.err(l.csvTooBig);
      return;
    }
    setAsking({ kind: "recoverCsv", file });
  }

  const lastPage = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const exportHref = mcUrl("leads/export", { ...filters, badOnly: filters.badOnly || undefined });
  const filtered = !!search || status !== "all" || interest !== "all";
  const bad = tab === "bad";

  const askingText = (() => {
    if (!asking) return null;
    if (asking.kind === "delete") return { title: plural(selectedCount, l.deleteTitleOne, l.deleteTitle), body: l.deleteBody, label: l.deleteConfirm, danger: true };
    if (asking.kind === "status")
      return {
        title: format(l.statusTitle, { status: t.mailcrm.leadStatus[asking.status as keyof typeof t.mailcrm.leadStatus] ?? asking.status }),
        body: plural(selectedCount, l.statusBodyOne, l.statusBody),
        label: l.statusConfirm,
        danger: false,
      };
    if (asking.kind === "reenroll") return { title: plural(asking.items.length, l.reenrollTitleOne, l.reenrollTitle), body: l.reenrollBody, label: l.reenrollConfirm, danger: false };
    return { title: l.csvTitle, body: format(l.csvBody, { file: asking.file.name }), label: l.csvConfirm, danger: false };
  })();

  return (
    <div className="mc-leads">
      <nav className="tab-nav mc-subtabs" aria-label={l.tabsLabel}>
        <button type="button" className={`tab-link ${!bad ? "active" : ""}`} aria-current={!bad ? "page" : undefined} onClick={() => changeView({ tab: "all" })}>
          {l.tabAll} ({counts.total})
        </button>
        <button type="button" className={`tab-link ${bad ? "active" : ""}`} aria-current={bad ? "page" : undefined} onClick={() => changeView({ tab: "bad" })}>
          {l.tabBad} ({counts.bad})
        </button>
      </nav>

      <div className="mc-toolbar">
        {total > 0 ? (
          <a className="btn-ghost btn-small" href={exportHref} download>
            {filtered || bad ? l.exportFiltered : l.export}
          </a>
        ) : (
          <button type="button" className="btn-ghost btn-small" disabled>
            {filtered || bad ? l.exportFiltered : l.export}
          </button>
        )}
        <Button type="button" className="btn-ghost btn-small" loading={busy && asking?.kind === "recoverCsv"} onClick={() => fileRef.current?.click()}>
          {l.importRecovery}
        </Button>
        <input
          ref={fileRef}
          type="file"
          accept=".csv,text/csv,text/plain"
          hidden
          onChange={(e) => {
            const f = e.target.files?.[0];
            e.target.value = "";
            if (f) pickCsv(f);
          }}
        />
        <span className="hint mc-toolbar-end">{l.importHint}</span>
      </div>

      {bad && <div className="alert info">{l.badNote}</div>}

      <div className="mc-filter-bar">
        <div className="search-box">
          <Icon name="search" size={14} />
          <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder={l.search} aria-label={l.search} />
        </div>
        {!bad && (
          <div className="chip-row" role="group" aria-label={l.statusLabel}>
            <FilterPill on={status === "all"} onClick={() => changeView({ status: "all" })} label={l.allStatuses} n={counts.total} />
            {ENROLLMENT_STATUSES.map((s) => (
              <FilterPill
                key={s}
                on={status === s}
                onClick={() => changeView({ status: s })}
                label={t.mailcrm.leadStatus[s]}
                n={counts.byStatus[s] ?? 0}
                hideZero={s === "needs_custom_email"}
              />
            ))}
            <FilterPill on={status === "invalid"} onClick={() => changeView({ status: "invalid" })} label={l.statusInvalid} n={counts.byStatus.invalid ?? 0} />
            <FilterPill on={status === "replied"} onClick={() => changeView({ status: "replied" })} label={l.statusReplied} n={counts.byStatus.replied ?? 0} />
          </div>
        )}
        <div className="chip-row" role="group" aria-label={l.interestLabel}>
          <FilterPill on={interest === "all"} onClick={() => changeView({ interest: "all" })} label={l.allInterest} />
          <FilterPill on={interest === "unset"} onClick={() => changeView({ interest: "unset" })} label={l.noInterest} n={counts.byInterest.unset ?? 0} />
          {LEAD_INTERESTS.map((i) => (
            <FilterPill key={i} on={interest === i} onClick={() => changeView({ interest: i })} label={t.mailcrm.leadInterest[i]} n={counts.byInterest[i] ?? 0} />
          ))}
        </div>
        {filtered && (
          <button
            type="button"
            className="btn-link"
            onClick={() => {
              setQuery("");
              changeView({ status: "all", interest: "all" });
            }}
          >
            {l.clearFilters}
          </button>
        )}
      </div>

      {selectedCount > 0 && (
        <div className="bulk-bar">
          <span className="count">{plural(selectedCount, l.selectedOne, l.selected)}</span>
          <button type="button" className="btn-danger btn-small" onClick={() => setAsking({ kind: "delete" })}>
            {l.delete}
          </button>
          <span className="mc-bulk-group">
            <select className="mc-select-sm" value={bulkStatus} onChange={(e) => setBulkStatus(e.target.value)} aria-label={l.enrollmentLabel}>
              {BULK_STATUSES.map((s) => (
                <option key={s} value={s}>
                  {t.mailcrm.leadStatus[s]}
                </option>
              ))}
            </select>
            <button type="button" className="btn-ghost btn-small" onClick={() => setAsking({ kind: "status", status: bulkStatus })}>
              {l.applyEnrollment}
            </button>
          </span>
          <button type="button" className="btn-primary btn-small" onClick={askReenroll} title={l.reenrollHint}>
            {l.reenroll}
          </button>
          <button type="button" className="btn-ghost btn-small" onClick={() => setSelection(NONE)}>
            {l.clearSelection}
          </button>
        </div>
      )}
      {pageAllSelected && !selection.all && total > items.length && (
        <div className="alert info mc-select-all">
          {format(l.pageSelected, { n: items.length })}{" "}
          <button type="button" className="btn-link" onClick={() => setSelection({ all: true, ids: new Set(), excluded: new Set() })}>
            {format(l.selectAllMatching, { n: total })}
          </button>
        </div>
      )}
      {selection.all && (
        <div className="alert info mc-select-all">
          {format(l.allSelected, { n: selectedCount, total })}{" "}
          <button type="button" className="btn-link" onClick={() => setSelection(NONE)}>
            {l.clearSelection}
          </button>
        </div>
      )}

      {error && <div className="alert err">{error}</div>}

      {!loading && items.length === 0 ? (
        <p className="empty-note">{filtered || bad ? l.noMatch : l.empty}</p>
      ) : (
        <div className={`table-wrap ${loading ? "mc-stale" : ""}`}>
          <table className="store-table mc-leads-table">
            <thead>
              <tr>
                <th className="mc-col-check">
                  <input type="checkbox" checked={pageAllSelected} onChange={togglePage} aria-label={l.selectPage} />
                </th>
                <th>{l.cols.email}</th>
                <th>{l.cols.name}</th>
                <th>{l.cols.status}</th>
                <th>{l.cols.campaigns}</th>
                <th>{l.cols.mailbox}</th>
                <th>{l.cols.enrolled}</th>
                {bad && <th>{l.cols.newEmail}</th>}
                {bad && <th aria-label={l.cols.actions} />}
              </tr>
            </thead>
            <tbody>
              {items.map((x) => (
                <tr key={x.id} className={isSelected(x.id) ? "selected" : undefined}>
                  <td className="mc-col-check">
                    <input type="checkbox" checked={isSelected(x.id)} onChange={() => toggleOne(x.id)} aria-label={format(l.selectLead, { email: x.email })} />
                  </td>
                  <td>
                    <Link href={`/mailcrm/leads/${x.id}`} className="btn-link mc-mono">
                      {x.email}
                    </Link>
                  </td>
                  <td>{x.name || <span className="mc-muted">—</span>}</td>
                  <td>
                    <span className="mc-badges">
                      {x.verificationStatus && (
                        <span className={`badge ${verifyBadge(x.verificationStatus)}`} title={l.verifyHint}>
                          {verifyLabel(x.verificationStatus)}
                        </span>
                      )}
                      {x.campaigns.slice(0, 3).map((c) => (
                        <span
                          key={c.campaignId}
                          className={`badge ${enrollmentBadge(c.status)}`}
                          title={`${c.campaignName}: ${statusLabel(c.status)}${c.interest ? ` · ${t.mailcrm.leadInterest[c.interest]}` : ""}`}
                        >
                          {statusLabel(c.status)}
                        </span>
                      ))}
                      {x.campaigns.length > 3 && <span className="mc-muted">+{x.campaigns.length - 3}</span>}
                      {x.campaigns.length === 0 && !x.verificationStatus && <span className="mc-muted">—</span>}
                    </span>
                  </td>
                  <td>
                    <span className="mc-badges">
                      {x.campaigns.map((c) => (
                        <Link
                          key={c.campaignId}
                          href={`/mailcrm/campaigns/${c.campaignId}?tab=leads`}
                          className="mc-chip-link"
                          title={c.interest ? `${c.campaignName} · ${t.mailcrm.leadInterest[c.interest]}` : c.campaignName}
                        >
                          {c.campaignName}
                        </Link>
                      ))}
                      {x.campaigns.length === 0 && <span className="mc-muted">—</span>}
                    </span>
                  </td>
                  <td>
                    <span className="mc-stack">
                      {x.campaigns.map((c) => (
                        <span key={c.campaignId} className="mc-mono mc-small" title={c.fromMailboxEmail ? format(l.sentFrom, { campaign: c.campaignName, email: c.fromMailboxEmail }) : undefined}>
                          {c.fromMailboxEmail ?? <span className="mc-muted">—</span>}
                        </span>
                      ))}
                      {x.campaigns.length === 0 && <span className="mc-muted">—</span>}
                    </span>
                  </td>
                  <td className="mc-nowrap mc-muted">{inBrowser ? earliestEnrolled(x) : ""}</td>
                  {bad && (
                    <td>
                      <input
                        className="mc-cell-input mc-new-email"
                        type="email"
                        value={draftOf(x)}
                        onChange={(e) => setDrafts((d) => ({ ...d, [x.id]: e.target.value }))}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") void recoverOne(x);
                        }}
                        aria-label={format(l.newEmailFor, { email: x.email })}
                      />
                    </td>
                  )}
                  {bad && (
                    <td className="mc-nowrap">
                      <Button type="button" className="btn-primary btn-small" loading={rowBusy === x.id} onClick={() => void recoverOne(x)}>
                        {l.saveRecover}
                      </Button>{" "}
                      <button type="button" className="btn-ghost btn-small" disabled={rowBusy === x.id} onClick={() => void activeOnly(x)} title={l.activeOnlyHint}>
                        {l.activeOnly}
                      </button>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {total > 0 && (
        <div className="mc-pager">
          <button type="button" className="btn-ghost btn-small" disabled={pageNo <= 1 || loading} onClick={() => setPageNo(pageNo - 1)}>
            {t.mailcrm.common.previous}
          </button>
          <span>{format(t.mailcrm.common.pageOf, { page: pageNo, pages: lastPage })}</span>
          <button type="button" className="btn-ghost btn-small" disabled={!page.hasMore || loading} onClick={() => setPageNo(pageNo + 1)}>
            {t.mailcrm.common.next}
          </button>
          <span className="mc-muted">{plural(total, l.countOne, l.count)}</span>
        </div>
      )}

      {asking && askingText && (
        <McConfirm
          title={askingText.title}
          body={askingText.body}
          confirmLabel={askingText.label}
          danger={askingText.danger}
          busy={busy}
          onConfirm={() => void confirmAsking()}
          onCancel={() => setAsking(null)}
        />
      )}
    </div>
  );
}

function statusLabel(s: string): string {
  return (t.mailcrm.leadStatus as Record<string, string>)[s] ?? s;
}

/** The earliest enrollment, as a date in the browser's zone (Quickly's "Enrolled" column). */
function earliestEnrolled(x: LeadListItem): string {
  const times = x.campaigns.map((c) => new Date(c.enrolledAt).getTime()).filter(Number.isFinite);
  if (!times.length) return "—";
  return new Date(Math.min(...times)).toLocaleDateString("en-IN", { day: "numeric", month: "short", year: "numeric" });
}

function skippedWhy(errors: RecoverResult["errors"]): string {
  const l = t.mailcrm.leadsPage;
  const why = new Map<string, number>();
  errors.forEach((e) => why.set(e.detail, (why.get(e.detail) ?? 0) + 1));
  return `(${[...why].map(([k, n]) => `${l.skipReason[k as keyof typeof l.skipReason] ?? k}: ${n}`).join(", ")})`;
}
