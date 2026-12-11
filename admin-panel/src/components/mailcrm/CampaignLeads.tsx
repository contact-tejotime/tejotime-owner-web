"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { t, format, plural } from "@/i18n";
import { Icon } from "@/components/icons";
import Button from "@/components/ui/Button";
import { mcFetch, mcUploadCsv, mcUrl, errorMessage } from "./mc-api";
import { useMcToast } from "./McToast";
import { dateTime, useVisibleInterval } from "./hooks";
import McModal from "./McModal";
import McConfirm from "./McConfirm";
import FilterPill from "./FilterPill";
import { enrollmentBadge, providerBadge, verifyBadge } from "./campaign-utils";
import { ENROLLMENT_STATUSES, LEAD_INTERESTS } from "./types";
import type {
  AddPreview,
  AddResult,
  Campaign,
  CampaignLead,
  CampaignLeadPage,
  LeadFilterCounts,
  NewLead,
  Step,
  VerificationSettings,
  VerificationSummary,
  VerifyLeadsResult,
} from "./types";

const PAGE_SIZE = 100;
/** Files above this go through the background import, which survives a restart and reports progress. */
const ASYNC_IMPORT_BYTES = 1_000_000;
const MAX_IMPORT_BYTES = 25 * 1024 * 1024;

type YesNo = "all" | "yes" | "no";
interface Filters {
  status: string;
  interest: string;
  opened: YesNo;
  clicked: YesNo;
  replied: YesNo;
  /** A verification status, "unverified" (never checked) or "all". */
  verification: string;
}
const NO_FILTERS: Filters = { status: "all", interest: "all", opened: "all", clicked: "all", replied: "all", verification: "all" };

/** Quickly's order for the Verified pills (after "All"). */
const VERIFY_FILTERS = ["valid", "invalid", "risky", "catch_all", "unknown", "pending", "unverified"] as const;
const VERIFY_POLL_MS = 5000;

function verifyName(status: string): string {
  return status === "unverified" ? t.mailcrm.leads.verify.unverified : ((t.mailcrm.verifyStatus as Record<string, string>)[status] ?? status);
}

/** Who is selected: a list of ids, or "everything matching the filters" minus some. */
interface Selection {
  all: boolean;
  ids: Set<string>;
  excluded: Set<string>;
}
const NONE: Selection = { all: false, ids: new Set(), excluded: new Set() };

type Review =
  | { kind: "manual"; preview: AddPreview; leads: NewLead[] }
  | { kind: "csv"; preview: AddPreview & { totalRows?: number }; file: File }
  | null;

/**
 * A campaign's Leads tab: add leads (one, a pasted list, or a CSV), check what would be added
 * first, and manage who is in. Filters and search run on the server, so "select all" means every
 * matching lead, not just this page. While email verification is on: "Verify all emails", and
 * "Verify emails after adding". A check under way is followed every 5 seconds, with a toast per
 * result, also when the tab is opened during one. Fixes: Quickly stopped following a re-check
 * at once (its leads are never pending), and lost track of a check when the tab was reopened.
 */
export default function CampaignLeads({
  campaign,
  steps,
  onChanged,
  onShowQueue,
}: {
  campaign: Campaign;
  steps: Step[];
  onChanged: () => void;
  onShowQueue: (email: string) => void;
}) {
  const l = t.mailcrm.leads;
  const toast = useMcToast();
  const [page, setPage] = useState<CampaignLeadPage | null>(null);
  const [counts, setCounts] = useState<LeadFilterCounts | null>(null);
  const [pageNo, setPageNo] = useState(1);
  const [filters, setFilters] = useState<Filters>(NO_FILTERS);
  const [query, setQuery] = useState("");
  const [search, setSearch] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [selection, setSelection] = useState<Selection>(NONE);
  const [skipDuplicates, setSkipDuplicates] = useState(true);
  const [adding, setAdding] = useState(false);
  const [review, setReview] = useState<Review>(null);
  const [busy, setBusy] = useState(false);
  const [removing, setRemoving] = useState<CampaignLead | "selection" | null>(null);
  const [importing, setImporting] = useState<{ jobId: string; done: number; verify: boolean } | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const [verifyOn, setVerifyOn] = useState(false);
  const [verifyEmails, setVerifyEmails] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [watching, setWatching] = useState(false);
  const [waiting, setWaiting] = useState(0);
  /** "Check them again?": how many leads already have a result. */
  const [reverifyAsk, setReverifyAsk] = useState<number | null>(null);
  /** The verification counts last seen, to say what changed since. */
  const seen = useRef<Record<string, number>>({});
  const polling = useRef(false);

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
    }, 400);
    return () => clearTimeout(id);
  }, [query]);

  const filterQuery = useMemo(() => ({ q: search, ...filters }), [search, filters]);
  // Loading = the rows shown are not yet those of the current filters and page.
  const requestKey = JSON.stringify([filterQuery, pageNo]);
  const [loadedKey, setLoadedKey] = useState<string | null>(null);
  const loading = loadedKey !== requestKey;

  // State is set only in the promise's callbacks: this runs from an effect.
  const load = useCallback(() => {
    const key = JSON.stringify([filterQuery, pageNo]);
    return Promise.all([
      mcFetch<CampaignLeadPage>(`campaigns/${campaign.id}/leads/page`, { query: { ...filterQuery, page: pageNo, pageSize: PAGE_SIZE } }),
      mcFetch<LeadFilterCounts>(`campaigns/${campaign.id}/leads/counts`),
    ])
      .then(([p, c]) => {
        setPage(p);
        setCounts(c);
        setError(null);
      })
      .catch((e) => setError(errorMessage(e)))
      .finally(() => setLoadedKey(key));
  }, [campaign.id, filterQuery, pageNo]);

  useEffect(() => {
    void load();
  }, [load]);

  // The verification controls show only while it is on (Quickly read this when the tab opened).
  useEffect(() => {
    void mcFetch<VerificationSettings>("settings/email-verification")
      .then((v) => setVerifyOn(v.enabled))
      .catch(() => undefined);
  }, []);

  /** Follow a check that is queued or under way: when the tab opens, and after adding leads to check. */
  const followVerification = useCallback(() => {
    void mcFetch<VerificationSummary>(`campaigns/${campaign.id}/leads/verification-status`)
      .then((s) => {
        seen.current = s.statuses;
        const left = s.statuses.pending ?? 0;
        setWaiting(left);
        if (s.running || left > 0) setWatching(true);
      })
      .catch(() => undefined);
  }, [campaign.id]);

  useEffect(() => {
    followVerification();
  }, [followVerification]);

  // A new filter or search is a new set of leads: start at page 1 with nothing selected.
  const changeFilters = (patch: Partial<Filters>) => {
    setFilters((f) => ({ ...f, ...patch }));
    setPageNo(1);
    setSelection(NONE);
  };

  const afterChange = async () => {
    setSelection(NONE);
    await load();
    onChanged();
  };

  // ---- Adding ----

  async function checkManual(leads: NewLead[], skipDuplicates: boolean) {
    setBusy(true);
    try {
      const preview = await mcFetch<AddPreview>(`campaigns/${campaign.id}/leads`, {
        method: "POST",
        query: { confirmOnly: true, skipDuplicates },
        body: leads,
      });
      setReview({ kind: "manual", preview, leads });
    } catch (e) {
      toast.err(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  async function checkCsv(file: File) {
    if (file.size > MAX_IMPORT_BYTES) {
      toast.err(l.import.tooBig);
      return;
    }
    setBusy(true);
    try {
      const preview = await mcUploadCsv<AddPreview & { totalRows?: number }>(`campaigns/${campaign.id}/leads/import`, file, { confirmOnly: true });
      setReview({ kind: "csv", preview, file });
    } catch (e) {
      toast.err(errorMessage(e));
    } finally {
      setBusy(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  }

  async function confirmReview() {
    if (!review) return;
    setBusy(true);
    try {
      const verify = verifyOn && verifyEmails;
      let follow = false;
      if (review.kind === "manual") {
        const r = await mcFetch<AddResult>(`campaigns/${campaign.id}/leads`, {
          method: "POST",
          query: { skipDuplicates, verifyEmails: verify },
          body: review.leads,
        });
        toast.ok(addedText(r.added, r.alreadyEnrolled, r.errors));
        setAdding(false);
        follow = verify && r.added > 0;
      } else if (review.file.size > ASYNC_IMPORT_BYTES) {
        const r = await mcUploadCsv<{ jobId: string }>(`campaigns/${campaign.id}/leads/import/async`, review.file, {
          skipDuplicates,
          verifyEmails: verify,
          filename: review.file.name,
        });
        setImporting({ jobId: r.jobId, done: 0, verify });
        toast.info(l.import.started);
      } else {
        const r = await mcUploadCsv<AddResult>(`campaigns/${campaign.id}/leads/import`, review.file, { skipDuplicates, verifyEmails: verify });
        toast.ok(addedText(r.added, r.alreadyEnrolled, r.errors));
        follow = verify && r.added > 0;
      }
      setReview(null);
      await afterChange();
      if (follow) followVerification();
    } catch (e) {
      toast.err(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  // A background import: poll until it finishes, then show the result.
  useEffect(() => {
    if (!importing) return;
    const id = setInterval(async () => {
      try {
        const s = await mcFetch<{ status: string; rowOffset: number; added: number; alreadyEnrolled: number; errors: number; error: string }>(
          `campaigns/${campaign.id}/leads/import/${importing.jobId}`,
        );
        if (s.status === "completed") {
          setImporting(null);
          toast.ok(addedText(s.added, s.alreadyEnrolled, s.errors));
          await afterChange();
          if (importing.verify && s.added > 0) followVerification();
        } else if (s.status === "failed") {
          setImporting(null);
          toast.err(format(l.import.failed, { error: s.error || "?" }));
          await afterChange();
        } else {
          setImporting((x) => (x ? { ...x, done: s.rowOffset } : x));
        }
      } catch (e) {
        setImporting(null);
        toast.err(errorMessage(e));
      }
    }, 2000);
    return () => clearInterval(id);
    // afterChange and toast are stable enough for a poll; re-running would restart it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [importing?.jobId, campaign.id]);

  // ---- Verification ----

  /**
   * Verify all: the leads never checked, or, after "Check them again?", every lead. The counts
   * are read first, so each result that comes in can be told apart from those already there.
   */
  async function verifyAll(reverify: boolean) {
    setReverifyAsk(null);
    setVerifying(true);
    try {
      const before = await mcFetch<VerificationSummary>(`campaigns/${campaign.id}/leads/verification-status`);
      const r = await mcFetch<VerifyLeadsResult>(`campaigns/${campaign.id}/leads/verify`, {
        method: "POST",
        query: { reverify: reverify || undefined },
      });
      if (r.queued === 0 && r.needsReverify && !reverify) {
        setReverifyAsk(r.totalVerified);
      } else if (r.queued === 0) {
        toast.info(l.verify.nothing);
      } else {
        toast.ok(plural(r.queued, l.verify.queuedOne, l.verify.queued));
        seen.current = before.statuses;
        setWaiting(reverify ? 0 : r.queued);
        setWatching(true);
        void load();
      }
    } catch (e) {
      toast.err(errorMessage(e));
    } finally {
      setVerifying(false);
    }
  }

  /** One look at a check under way: a toast per new result, and the table once it is done. */
  function pollVerification() {
    if (polling.current) return;
    polling.current = true;
    void mcFetch<VerificationSummary>(`campaigns/${campaign.id}/leads/verification-status`)
      .then((s) => {
        let changed = false;
        for (const [status, n] of Object.entries(s.statuses)) {
          const delta = n - (seen.current[status] ?? 0);
          if (delta !== 0) changed = true;
          if (delta <= 0 || status === "pending" || status === "unverified") continue;
          const text = plural(delta, l.verify.deltaOne, l.verify.delta, { status: verifyName(status) });
          if (status === "invalid" || status === "risky") toast.warn(text);
          else toast.ok(text);
        }
        seen.current = s.statuses;
        const left = s.statuses.pending ?? 0;
        setWaiting(left);
        if (left === 0 && !s.running) {
          setWatching(false);
          toast.info(l.verify.done);
          void load();
          onChanged();
        } else if (changed) {
          void load();
        }
      })
      .catch(() => undefined)
      .finally(() => {
        polling.current = false;
      });
  }
  useVisibleInterval(pollVerification, VERIFY_POLL_MS, watching);

  // ---- Editing a row ----

  /** Save one custom field in place. The lead's other fields are sent unchanged: the edit replaces the whole set. */
  async function saveCustom(lead: CampaignLead, key: string, value: string) {
    try {
      await mcFetch(`leads/${lead.leadId}`, { method: "PATCH", body: { customData: { ...(lead.customData ?? {}), [key]: value } } });
      toast.ok(format(l.fieldSaved, { field: key, email: lead.email }));
      await load();
    } catch (e) {
      toast.err(errorMessage(e));
      throw e;
    }
  }

  async function patchRow(lead: CampaignLead, patch: { sendingPaused?: boolean; interest?: string | null }) {
    try {
      await mcFetch(`campaigns/${campaign.id}/leads/${lead.leadId}`, { method: "PATCH", body: patch });
      await load();
      onChanged();
    } catch (e) {
      toast.err(errorMessage(e));
    }
  }

  async function confirmRemove() {
    if (!removing) return;
    setBusy(true);
    try {
      if (removing === "selection") {
        const r = await mcFetch<{ removed: number }>(`campaigns/${campaign.id}/leads/bulk-remove`, {
          method: "POST",
          body: {
            allSelected: selection.all,
            leadIds: [...selection.ids],
            excludedIds: [...selection.excluded],
            filters: filterQuery,
          },
        });
        toast.ok(plural(r.removed, l.removedOne, l.removed));
      } else {
        await mcFetch(`campaigns/${campaign.id}/leads/${removing.leadId}`, { method: "DELETE" });
        toast.ok(format(l.removedLead, { email: removing.email }));
      }
      setRemoving(null);
      await afterChange();
    } catch (e) {
      toast.err(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  // ---- Selection ----

  const items = useMemo(() => page?.items ?? [], [page]);
  const total = page?.total ?? 0;
  const isSelected = (id: string) => (selection.all ? !selection.excluded.has(id) : selection.ids.has(id));
  const selectedCount = selection.all ? total - selection.excluded.size : selection.ids.size;
  const pageAllSelected = items.length > 0 && items.every((x) => isSelected(x.leadId));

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
        items.forEach((x) => (pageAllSelected ? excluded.add(x.leadId) : excluded.delete(x.leadId)));
        return { ...s, excluded };
      }
      const ids = new Set(s.ids);
      items.forEach((x) => (pageAllSelected ? ids.delete(x.leadId) : ids.add(x.leadId)));
      return { ...s, ids };
    });

  const customKeys = useMemo(() => {
    const keys = new Set<string>();
    items.forEach((x) => Object.keys(x.customData ?? {}).forEach((k) => keys.add(k)));
    return [...keys].sort();
  }, [items]);

  const lastPage = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const exportHref = mcUrl(`campaigns/${campaign.id}/leads/export`, filterQuery);
  const filtered = search || Object.entries(filters).some(([k, v]) => v !== NO_FILTERS[k as keyof Filters]);

  return (
    <div
      className={`mc-leads ${dragOver ? "mc-drop" : ""}`}
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes("Files")) {
          e.preventDefault();
          setDragOver(true);
        }
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setDragOver(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setDragOver(false);
        const f = e.dataTransfer.files?.[0];
        if (f) void checkCsv(f);
      }}
    >
      <div className="mc-toolbar">
        <button type="button" className="btn-primary btn-small" onClick={() => setAdding((x) => !x)} aria-expanded={adding}>
          <Icon name="plus" size={14} /> {l.add}
        </button>
        <Button type="button" className="btn-ghost btn-small" loading={busy && !review && !adding} onClick={() => fileRef.current?.click()}>
          {l.import.button}
        </Button>
        <input
          ref={fileRef}
          type="file"
          accept=".csv,text/csv,text/plain"
          hidden
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) void checkCsv(f);
          }}
        />
        <a className="btn-ghost btn-small" href={exportHref} download>
          {filtered ? l.exportFiltered : l.export}
        </a>
        {verifyOn && (
          <Button type="button" className="btn-ghost btn-small" loading={verifying} disabled={watching} onClick={() => void verifyAll(false)}>
            {verifying || watching ? l.verify.running : l.verify.all}
          </Button>
        )}
        <span className="hint mc-toolbar-end">{l.import.dropHint}</span>
      </div>

      {steps.some((s) => s.sequenceType === "personalized") && campaign.customSequenceMode === "wait_for_all" && (
        <div className="alert info">{l.personalizedNote}</div>
      )}
      {importing && (
        <div className="alert info">
          {format(l.import.running, { n: importing.done })}
        </div>
      )}
      {watching && waiting > 0 && (
        <div className="alert info" role="status">
          {format(l.verify.waiting, { n: waiting })}
        </div>
      )}

      {adding && (
        <AddLeadsCard
          busy={busy}
          skipDuplicates={skipDuplicates}
          onSkipDuplicates={setSkipDuplicates}
          verifyOn={verifyOn}
          verifyEmails={verifyEmails}
          onVerifyEmails={setVerifyEmails}
          onCheck={checkManual}
          onClose={() => setAdding(false)}
        />
      )}

      <div className="mc-filter-bar">
        <div className="search-box">
          <Icon name="search" size={14} />
          <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder={l.search} aria-label={l.search} />
        </div>
        <div className="chip-row" role="group" aria-label={l.filters.status}>
          <FilterPill on={filters.status === "all"} onClick={() => changeFilters({ status: "all" })} label={l.filters.all} n={counts?.total} />
          {ENROLLMENT_STATUSES.map((s) => (
            <FilterPill
              key={s}
              on={filters.status === s}
              onClick={() => changeFilters({ status: s })}
              label={t.mailcrm.leadStatus[s]}
              n={counts?.status[s] ?? 0}
              hideZero
            />
          ))}
        </div>
        {counts && (
          <div className="chip-row" role="group" aria-label={l.verify.filter}>
            <span className="mc-chip-label">{l.verify.filter}</span>
            <FilterPill on={filters.verification === "all"} onClick={() => changeFilters({ verification: "all" })} label={l.filters.all} />
            {VERIFY_FILTERS.map((v) => (
              <FilterPill
                key={v}
                on={filters.verification === v}
                onClick={() => changeFilters({ verification: v })}
                label={verifyName(v)}
                n={counts.verification[v] ?? 0}
                hideZero
              />
            ))}
          </div>
        )}
        <div className="mc-filter-selects">
          <label className="mc-inline-field">
            <span>{l.filters.interest}</span>
            <select value={filters.interest} onChange={(e) => changeFilters({ interest: e.target.value })}>
              <option value="all">{l.filters.any}</option>
              <option value="unset">{format(l.filters.withCount, { label: l.filters.none, n: counts?.interest.unset ?? 0 })}</option>
              {LEAD_INTERESTS.map((i) => (
                <option key={i} value={i}>
                  {format(l.filters.withCount, { label: t.mailcrm.leadInterest[i], n: counts?.interest[i] ?? 0 })}
                </option>
              ))}
            </select>
          </label>
          {(["opened", "clicked", "replied"] as const).map((k) => (
            <label key={k} className="mc-inline-field">
              <span>{format(l.filters.withCount, { label: l.filters[k], n: counts?.[k] ?? 0 })}</span>
              <select value={filters[k]} onChange={(e) => changeFilters({ [k]: e.target.value as YesNo })}>
                <option value="all">{l.filters.any}</option>
                <option value="yes">{l.filters.yes}</option>
                <option value="no">{l.filters.no}</option>
              </select>
            </label>
          ))}
          {filtered && (
            <button
              type="button"
              className="btn-link"
              onClick={() => {
                setQuery("");
                changeFilters(NO_FILTERS);
              }}
            >
              {l.filters.clear}
            </button>
          )}
        </div>
      </div>

      {selectedCount > 0 && (
        <div className="bulk-bar">
          <span className="count">{plural(selectedCount, l.selectedOne, l.selected)}</span>
          <button type="button" className="btn-danger btn-small" onClick={() => setRemoving("selection")}>
            {l.removeSelected}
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
      {selection.all && <div className="alert info mc-select-all">{format(l.allSelected, { n: selectedCount })}</div>}

      {error && <div className="alert err">{error}</div>}

      {!loading && items.length === 0 ? (
        <p className="empty-note">{filtered ? l.noMatch : l.empty}</p>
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
                <th>{l.cols.stage}</th>
                <th>{l.cols.mailbox}</th>
                <th>{l.cols.provider}</th>
                {customKeys.map((k) => (
                  <th key={k}>{k}</th>
                ))}
                <th>{l.cols.enrolled}</th>
                <th>{l.cols.sending}</th>
                <th>{l.cols.interest}</th>
                <th aria-label={l.cols.actions} />
              </tr>
            </thead>
            <tbody>
              {items.map((x) => (
                <tr key={x.leadId} className={isSelected(x.leadId) ? "selected" : undefined}>
                  <td className="mc-col-check">
                    <input type="checkbox" checked={isSelected(x.leadId)} onChange={() => toggleOne(x.leadId)} aria-label={format(l.selectLead, { email: x.email })} />
                  </td>
                  <td className="mc-nowrap">
                    <button type="button" className="btn-link mc-mono" onClick={() => onShowQueue(x.email)} title={l.showQueue}>
                      {x.email}
                    </button>
                  </td>
                  <td>{x.name || <span className="mc-muted">—</span>}</td>
                  <td className="mc-nowrap">
                    <span className={`badge ${enrollmentBadge(x.status)}`}>{t.mailcrm.leadStatus[x.status]}</span>
                    {x.verificationStatus && (
                      <span
                        className={`badge ${verifyBadge(x.verificationStatus)} mc-badge-gap`}
                        title={format(l.verify.badgeTitle, { status: verifyName(x.verificationStatus) })}
                      >
                        {verifyName(x.verificationStatus)}
                      </span>
                    )}
                    <span className="mc-flags">
                      {x.opened && <span title={l.flags.opened}>👁</span>}
                      {x.clicked && <span title={l.flags.clicked}>🔗</span>}
                      {x.replied && <span title={l.flags.replied}>↩</span>}
                    </span>
                  </td>
                  <td className="mc-nowrap">
                    {x.stage === "complete" ? l.stage.complete : x.stage === "step" && x.stageStep ? format(l.stage.step, { n: x.stageStep }) : "—"}
                  </td>
                  <td className="mc-nowrap mc-muted">{x.fromMailboxEmail ?? "—"}</td>
                  <td className="mc-nowrap">
                    {x.provider ? (
                      <span className={`badge ${providerBadge(x.provider)}`} title={l.providerHint}>
                        {x.provider}
                      </span>
                    ) : (
                      <span className="mc-muted">—</span>
                    )}
                  </td>
                  {customKeys.map((k) => (
                    <td key={k} className="mc-cell-custom">
                      <CustomCell
                        value={x.customData?.[k]}
                        label={format(l.editField, { field: k, email: x.email })}
                        onSave={(v) => saveCustom(x, k, v)}
                      />
                    </td>
                  ))}
                  <td className="mc-nowrap mc-muted">{dateTime(x.enrolledAt)}</td>
                  <td>
                    <button
                      type="button"
                      className={`switch sm ${x.sendingPaused ? "" : "on"}`}
                      role="switch"
                      aria-checked={!x.sendingPaused}
                      aria-label={format(x.sendingPaused ? l.resumeLead : l.pauseLead, { email: x.email })}
                      title={x.pausedByMailbox ? l.pausedByMailbox : undefined}
                      onClick={() => void patchRow(x, { sendingPaused: !x.sendingPaused })}
                    >
                      <span className="knob" />
                    </button>
                  </td>
                  <td>
                    <select
                      className="mc-select-sm"
                      value={x.interest ?? ""}
                      onChange={(e) => void patchRow(x, { interest: e.target.value || null })}
                      aria-label={format(l.interestFor, { email: x.email })}
                    >
                      <option value="">—</option>
                      {LEAD_INTERESTS.map((i) => (
                        <option key={i} value={i}>
                          {t.mailcrm.leadInterest[i]}
                        </option>
                      ))}
                    </select>
                  </td>
                  <td>
                    <button type="button" className="mc-icon-btn" aria-label={format(l.removeLead, { email: x.email })} onClick={() => setRemoving(x)}>
                      <Icon name="trash" size={14} />
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {lastPage > 1 && (
        <div className="mc-pager">
          <button type="button" className="btn-ghost btn-small" disabled={pageNo <= 1 || loading} onClick={() => setPageNo(pageNo - 1)}>
            {t.mailcrm.common.previous}
          </button>
          <span>{format(t.mailcrm.common.pageOf, { page: pageNo, pages: lastPage })}</span>
          <button type="button" className="btn-ghost btn-small" disabled={pageNo >= lastPage || loading} onClick={() => setPageNo(pageNo + 1)}>
            {t.mailcrm.common.next}
          </button>
          <span className="mc-muted">{plural(total, l.countOne, l.count)}</span>
        </div>
      )}

      {review && (
        <ReviewDialog
          review={review}
          busy={busy}
          skipDuplicates={skipDuplicates}
          onSkipDuplicates={setSkipDuplicates}
          verifyOn={verifyOn}
          verifyEmails={verifyEmails}
          onVerifyEmails={setVerifyEmails}
          onConfirm={() => void confirmReview()}
          onClose={() => setReview(null)}
        />
      )}

      {reverifyAsk !== null && (
        <McConfirm
          title={l.verify.againTitle}
          body={plural(reverifyAsk, l.verify.againBodyOne, l.verify.againBody)}
          confirmLabel={l.verify.againConfirm}
          busy={verifying}
          onConfirm={() => void verifyAll(true)}
          onCancel={() => setReverifyAsk(null)}
        />
      )}

      {removing && (
        <McConfirm
          title={removing === "selection" ? plural(selectedCount, l.removeTitleOne, l.removeTitle) : format(l.removeOneTitle, { email: removing.email })}
          body={l.removeBody}
          confirmLabel={l.removeConfirm}
          danger
          busy={busy}
          onConfirm={() => void confirmRemove()}
          onCancel={() => setRemoving(null)}
        />
      )}
    </div>
  );
}

function addedText(added: number, already: number, errors: number): string {
  const l = t.mailcrm.leads;
  let s = plural(added, l.addedOne, l.added);
  if (already) s += ` · ${format(l.alreadyIn, { n: already })}`;
  if (errors) s += ` · ${format(l.addErrors, { n: errors })}`;
  return s;
}

/**
 * A custom field in the table, edited where it is: click it, then Enter or leaving the field
 * saves and Escape puts the old value back. A failed save keeps the edit open.
 */
function CustomCell({ value, label, onSave }: { value: unknown; label: string; onSave: (v: string) => Promise<void> }) {
  const text = cellText(value);
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  // Escape removes the input, and a browser may report that as leaving it: don't save then.
  const cancelled = useRef(false);

  async function commit() {
    if (draft === null || saving || cancelled.current) return;
    if (draft === text) {
      setDraft(null);
      return;
    }
    setSaving(true);
    try {
      await onSave(draft);
      setDraft(null);
    } catch {
      // The toast says why; the edit stays open to try again.
    } finally {
      setSaving(false);
    }
  }

  if (draft === null) {
    return (
      <button
        type="button"
        className="mc-cell-edit"
        title={text || undefined}
        aria-label={label}
        onClick={() => {
          cancelled.current = false;
          setDraft(text);
        }}
      >
        {text ? <span className="mc-cell-text">{text}</span> : <span className="mc-cell-empty">{t.mailcrm.leads.emptyField}</span>}
      </button>
    );
  }
  return (
    <input
      autoFocus
      className="mc-cell-input"
      value={draft}
      disabled={saving}
      aria-label={label}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={() => void commit()}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          void commit();
        } else if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          cancelled.current = true;
          setDraft(null);
        }
      }}
    />
  );
}

function cellText(v: unknown): string {
  if (v === null || v === undefined) return "";
  return typeof v === "object" ? JSON.stringify(v) : String(v);
}

/**
 * Split a pasted list into leads. One lead per line; columns split on tab, comma or semicolon.
 * A first line naming an "email" column is a header, and its other columns become custom fields;
 * without one, the columns are email then name.
 */
export function parsePasted(text: string): { leads: NewLead[]; header: boolean } {
  const lines = text.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
  if (!lines.length) return { leads: [], header: false };
  const sep = (line: string) => (line.includes("\t") ? "\t" : line.includes(";") && !line.includes(",") ? ";" : ",");
  const split = (line: string) => line.split(sep(line)).map((c) => c.trim().replace(/^"(.*)"$/, "$1"));
  const first = split(lines[0]).map((c) => c.toLowerCase());
  const header = first.includes("email") && !first.some((c) => c.includes("@"));
  const cols = header ? split(lines[0]) : ["email", "name"];
  const emailAt = header ? first.indexOf("email") : 0;
  const nameAt = header ? first.indexOf("name") : 1;
  const leads = (header ? lines.slice(1) : lines).map((line) => {
    const cells = split(line);
    const lead: NewLead = { email: cells[emailAt] ?? "" };
    if (nameAt >= 0 && cells[nameAt]) lead.name = cells[nameAt];
    const custom: Record<string, string> = {};
    cols.forEach((c, i) => {
      if (i !== emailAt && i !== nameAt && header && c && cells[i]) custom[c] = cells[i];
    });
    if (Object.keys(custom).length) lead.customData = custom;
    return lead;
  });
  return { leads, header };
}

function AddLeadsCard({
  busy,
  skipDuplicates,
  onSkipDuplicates,
  verifyOn,
  verifyEmails,
  onVerifyEmails,
  onCheck,
  onClose,
}: {
  busy: boolean;
  skipDuplicates: boolean;
  onSkipDuplicates: (v: boolean) => void;
  verifyOn: boolean;
  verifyEmails: boolean;
  onVerifyEmails: (v: boolean) => void;
  onCheck: (leads: NewLead[], skipDuplicates: boolean) => void;
  onClose: () => void;
}) {
  const a = t.mailcrm.leads.addCard;
  const [mode, setMode] = useState<"single" | "bulk">("single");
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [custom, setCustom] = useState("");
  const [pasted, setPasted] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [showHelp, setShowHelp] = useState(false);
  const parsed = useMemo(() => parsePasted(pasted), [pasted]);

  function submit() {
    setError(null);
    if (mode === "single") {
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
        setError(a.badEmail);
        return;
      }
      let customData: NewLead["customData"];
      if (custom.trim()) {
        try {
          const v = JSON.parse(custom);
          if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error();
          customData = v;
        } catch {
          setError(a.badJson);
          return;
        }
      }
      onCheck([{ email: email.trim(), ...(name.trim() ? { name: name.trim() } : {}), ...(customData ? { customData } : {}) }], skipDuplicates);
    } else {
      if (!parsed.leads.length) {
        setError(a.nothingPasted);
        return;
      }
      onCheck(parsed.leads, skipDuplicates);
    }
  }

  return (
    <section className="section mc-add-card">
      <div className="mc-row-between">
        <div className="chip-row" role="group" aria-label={a.mode}>
          {(["single", "bulk"] as const).map((m) => (
            <button key={m} type="button" className={`pill-choice ${mode === m ? "selected" : ""}`} aria-pressed={mode === m} onClick={() => setMode(m)}>
              {a.modes[m]}
            </button>
          ))}
        </div>
        <button type="button" className="btn-link" onClick={() => setShowHelp((x) => !x)} aria-expanded={showHelp}>
          {a.formatHelp}
        </button>
      </div>
      {showHelp && (
        <div className="alert info mc-format-help">
          <p>{a.help1}</p>
          <pre className="mc-pre">{"email,name,company\nana@acme.com,Ana,Acme\nraj@globex.in,Raj,Globex"}</pre>
          <p>{a.help2}</p>
        </div>
      )}
      {error && <div className="alert err">{error}</div>}
      {mode === "single" ? (
        <div className="grid">
          <div className="field">
            <label htmlFor="mc-add-email">{a.email}</label>
            <input id="mc-add-email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="ana@acme.com" />
          </div>
          <div className="field">
            <label htmlFor="mc-add-name">{a.name}</label>
            <input id="mc-add-name" value={name} onChange={(e) => setName(e.target.value)} />
          </div>
          <div className="field full">
            <label htmlFor="mc-add-custom">{a.custom}</label>
            <textarea id="mc-add-custom" rows={3} value={custom} onChange={(e) => setCustom(e.target.value)} placeholder={'{"company": "Acme"}'} spellCheck={false} />
            <div className="hint">{a.customHint}</div>
          </div>
        </div>
      ) : (
        <div className="field">
          <label htmlFor="mc-add-paste">{a.paste}</label>
          <textarea id="mc-add-paste" rows={8} value={pasted} onChange={(e) => setPasted(e.target.value)} placeholder={"ana@acme.com, Ana\nraj@globex.in, Raj"} spellCheck={false} />
          <div className="hint">
            {pasted.trim() ? format(parsed.header ? a.parsedHeader : a.parsed, { n: parsed.leads.length }) : a.pasteHint}
          </div>
        </div>
      )}
      <label className="mc-check">
        <input type="checkbox" checked={skipDuplicates} onChange={(e) => onSkipDuplicates(e.target.checked)} />
        {a.skipDuplicates}
      </label>
      <p className="hint mc-hint-tight">{a.skipDuplicatesHint}</p>
      {verifyOn && <VerifyAfterAdding checked={verifyEmails} onChange={onVerifyEmails} />}
      <div className="actions">
        <Button type="button" className="btn-primary btn-small" loading={busy} onClick={submit}>
          {a.check}
        </Button>
        <button type="button" className="btn-ghost btn-small" onClick={onClose} disabled={busy}>
          {t.mailcrm.common.cancel}
        </button>
      </div>
    </section>
  );
}

/** What an add or import would do, before it is done: valid count, providers, and what was rejected. */
function ReviewDialog({
  review,
  busy,
  skipDuplicates,
  onSkipDuplicates,
  verifyOn,
  verifyEmails,
  onVerifyEmails,
  onConfirm,
  onClose,
}: {
  review: NonNullable<Review>;
  busy: boolean;
  skipDuplicates: boolean;
  onSkipDuplicates: (v: boolean) => void;
  verifyOn: boolean;
  verifyEmails: boolean;
  onVerifyEmails: (v: boolean) => void;
  onConfirm: () => void;
  onClose: () => void;
}) {
  const r = t.mailcrm.leads.review;
  const p = review.preview;
  const providers = Object.entries(p.providers ?? {}).sort((a, b) => b[1] - a[1]);
  return (
    <McModal
      title={review.kind === "csv" ? format(r.titleCsv, { file: review.file.name }) : r.title}
      size="md"
      busy={busy}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn-ghost btn-small" onClick={onClose} disabled={busy}>
            {t.mailcrm.common.cancel}
          </button>
          <Button type="button" className="btn-primary btn-small" loading={busy} onClick={onConfirm} disabled={p.totalValid === 0}>
            {plural(p.totalValid, r.confirmOne, r.confirm)}
          </Button>
        </>
      }
    >
      <dl className="mc-kv">
        <dt>{r.valid}</dt>
        <dd>
          <b>{p.totalValid}</b>
        </dd>
        {p.flagged.invalidFormatCount > 0 && (
          <>
            <dt>{r.invalid}</dt>
            <dd className="mc-err-text">{p.flagged.invalidFormatCount}</dd>
          </>
        )}
        {p.flagged.duplicatesInBatch > 0 && (
          <>
            <dt>{r.duplicates}</dt>
            <dd className="mc-warn-text">{p.flagged.duplicatesInBatch}</dd>
          </>
        )}
      </dl>
      {providers.length > 0 && (
        <div className="mc-block">
          <h4 className="mc-subhead">{r.providers}</h4>
          <ul className="mc-provider-list">
            {providers.map(([name, n]) => (
              <li key={name}>
                <span>{name}</span> <b>{n}</b>
              </li>
            ))}
          </ul>
        </div>
      )}
      {p.flagged.invalidFormat.length > 0 && (
        <details className="mc-block">
          <summary>{format(r.invalidList, { n: p.flagged.invalidFormat.length })}</summary>
          <pre className="mc-pre">{p.flagged.invalidFormat.join("\n")}</pre>
        </details>
      )}
      <label className="mc-check">
        <input type="checkbox" checked={skipDuplicates} onChange={(e) => onSkipDuplicates(e.target.checked)} />
        {t.mailcrm.leads.addCard.skipDuplicates}
      </label>
      {verifyOn && <VerifyAfterAdding checked={verifyEmails} onChange={onVerifyEmails} />}
      {review.kind === "csv" && review.file.size > ASYNC_IMPORT_BYTES && <p className="hint">{r.background}</p>}
    </McModal>
  );
}

/** "Verify emails after adding": the new leads wait for their check before they are emailed. */
function VerifyAfterAdding({ checked, onChange }: { checked: boolean; onChange: (v: boolean) => void }) {
  const v = t.mailcrm.leads.verify;
  return (
    <div className="mc-verify-after">
      <label className="mc-check">
        <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />
        {v.afterAdding}
      </label>
      <p className="hint mc-hint-tight">{v.afterAddingHint}</p>
    </div>
  );
}
