"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { t, format } from "@/i18n";
import { Icon } from "@/components/icons";
import Button from "@/components/ui/Button";
import { mcFetch, errorMessage } from "./mc-api";
import { useMcToast } from "./McToast";
import McModal from "./McModal";
import McConfirm from "./McConfirm";
import RichTextEditor from "./RichTextEditor";
import { looksLikeHtml, stepLabel } from "./campaign-utils";
import type { Campaign, CampaignLead, CampaignLeadPage, Step } from "./types";

type Filter = "needs_writing" | "written" | "all";
const PAGE_SIZE = 100;
const TERMINAL = new Set(["bounced", "unsubscribed", "wrong_person", "completed"]);

/**
 * A personalized step's "Custom emails per lead": who still needs one, a writer for each, and
 * "Use fallback for remaining", which gives every lead still waiting the step's fallback.
 * Leads with some personalized steps written but not all are listed first.
 */
export default function PersonalizedSection({
  campaign,
  step,
  personalizedSteps,
  leadsCount,
  onChanged,
}: {
  campaign: Campaign;
  step: Step;
  personalizedSteps: Step[];
  leadsCount: number;
  onChanged: () => void;
}) {
  const p = t.mailcrm.personalized;
  const toast = useMcToast();
  const [leads, setLeads] = useState<CampaignLead[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [filter, setFilter] = useState<Filter>("needs_writing");
  const [query, setQuery] = useState("");
  const [search, setSearch] = useState("");
  const [writing, setWriting] = useState<CampaignLead | null>(null);
  const [askFallback, setAskFallback] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const id = setTimeout(() => setSearch(query.trim()), 400);
    return () => clearTimeout(id);
  }, [query]);

  // Called from an effect, so it sets state only once the answer is in; "Load more" sets
  // `loading` itself before calling.
  const load = useCallback(
    (n: number, append: boolean) =>
      mcFetch<CampaignLeadPage>(`campaigns/${campaign.id}/leads/page`, { query: { page: n, pageSize: PAGE_SIZE, q: search } })
        .then((r) => {
          setLeads((xs) => (append ? [...xs, ...r.items] : r.items));
          setTotal(r.total);
          setHasMore(r.hasMore);
          setPage(n);
        })
        .catch((e) => toast.err(errorMessage(e)))
        .finally(() => {
          setLoading(false);
          setLoaded(true);
        }),
    [campaign.id, search, toast],
  );

  useEffect(() => {
    void load(1, false);
  }, [load]);

  const stateOf = (l: CampaignLead) => l.personalized.find((x) => x.stepId === step.id);
  const writtenHere = (l: CampaignLead) => !!stateOf(l)?.written;

  const rows = useMemo(() => {
    const partial = (l: CampaignLead) => {
      const w = l.personalized.filter((x) => x.written).length;
      return w > 0 && w < l.personalized.length;
    };
    const list = leads.filter((l) => (filter === "all" ? true : filter === "written" ? writtenHere(l) : !writtenHere(l) && !TERMINAL.has(l.status)));
    return [...list].sort((a, b) => Number(partial(b)) - Number(partial(a)));
    // writtenHere reads only `step.id`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [leads, filter, step.id]);

  const writtenCount = leads.filter(writtenHere).length;
  const mode = campaign.customSequenceMode;

  async function applyFallback() {
    const needsSubject = step.position === 0 && !(step.fallbackSubject ?? "").trim();
    if (needsSubject || !(step.fallbackBody ?? "").trim()) {
      setAskFallback(false);
      toast.err(needsSubject ? p.fallbackNeedsSubject : p.fallbackNeedsBody);
      return;
    }
    setBusy(true);
    try {
      const r = await mcFetch<{ applied: number }>(`campaigns/${campaign.id}/steps/${step.id}/use-fallback`, { method: "POST", body: {} });
      toast.ok(format(p.fallbackApplied, { n: r.applied }));
      setAskFallback(false);
      await load(1, false);
      onChanged();
    } catch (e) {
      toast.err(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mc-block mc-personalized">
      <h4 className="mc-subhead">{p.title}</h4>
      <div className="alert info">
        <b>{mode === "asap" ? p.modeAsap : p.modeWaitAll}</b> {mode === "asap" ? p.modeAsapHint : p.modeWaitAllHint}
      </div>

      <div className="mc-toolbar">
        <div className="chip-row" role="group" aria-label={p.filterLabel}>
          {(["needs_writing", "written", "all"] as const).map((f) => (
            <button key={f} type="button" className={`pill-choice ${filter === f ? "selected" : ""}`} aria-pressed={filter === f} onClick={() => setFilter(f)}>
              {p.filters[f]}
            </button>
          ))}
        </div>
        <div className="search-box">
          <Icon name="search" size={14} />
          <input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder={p.search} aria-label={p.search} />
        </div>
        <div className="mc-toolbar-end">
          <span className="mc-muted">{format(hasMore ? p.writtenOfLoaded : p.writtenOf, { written: writtenCount, total: hasMore ? leads.length : total })}</span>
          <button type="button" className="btn-ghost btn-small" onClick={() => setAskFallback(true)} disabled={leadsCount === 0}>
            {p.useFallback}
          </button>
        </div>
      </div>

      {rows.length === 0 ? (
        <p className="empty-note">{!loaded ? t.common.loadingLabel : leadsCount === 0 ? p.noLeads : p.nothingHere}</p>
      ) : (
        <div className="table-wrap">
          <table className="store-table">
            <thead>
              <tr>
                <th>{p.cols.lead}</th>
                {personalizedSteps.length > 1 && <th>{p.cols.steps}</th>}
                <th>{p.cols.state}</th>
                <th aria-label={p.cols.actions} />
              </tr>
            </thead>
            <tbody>
              {rows.map((l) => {
                const st = stateOf(l);
                const terminal = TERMINAL.has(l.status);
                return (
                  <tr key={l.leadId}>
                    <td>
                      <span className="mc-mono">{l.email}</span> {l.name && <span className="mc-muted">({l.name})</span>}
                    </td>
                    {personalizedSteps.length > 1 && (
                      <td>
                        <span className="mc-dots">
                          {personalizedSteps.map((ps) => {
                            const x = l.personalized.find((y) => y.stepId === ps.id);
                            const label = x?.alreadySent ? p.dot.sent : x?.written ? p.dot.written : p.dot.needs;
                            return (
                              <span
                                key={ps.id}
                                className={`mc-dot ${x?.written ? "done" : "todo"} ${ps.id === step.id ? "current" : ""}`}
                                title={`${stepLabel(ps.position)}: ${label}`}
                              />
                            );
                          })}
                        </span>
                      </td>
                    )}
                    <td>
                      {st?.alreadySent ? (
                        <span className="badge badge-active">{p.state.sent}</span>
                      ) : terminal ? (
                        <span className="badge badge-inactive">{t.mailcrm.leadStatus[l.status]}</span>
                      ) : st?.written ? (
                        <span className="badge badge-active">{p.state.written}</span>
                      ) : (
                        <span className="badge badge-purple">{p.state.needs}</span>
                      )}
                    </td>
                    <td className="mc-num">
                      {!st?.alreadySent && !terminal && (
                        <button type="button" className="btn-ghost btn-small" onClick={() => setWriting(l)}>
                          {st?.written ? p.edit : p.write}
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {hasMore && (
        <Button type="button" className="btn-ghost btn-small mc-gap-top" loading={loading}
          onClick={() => {
            setLoading(true);
            void load(page + 1, true);
          }}
        >
          {t.mailcrm.common.loadMore}
        </Button>
      )}

      {writing && (
        <CustomEmailDialog
          campaign={campaign}
          step={step}
          lead={writing}
          onClose={() => setWriting(null)}
          onSaved={async () => {
            setWriting(null);
            await load(1, false);
            onChanged();
          }}
        />
      )}

      {askFallback && (
        <McConfirm
          title={p.fallbackTitle}
          body={format(p.fallbackBody, { step: stepLabel(step.position) })}
          confirmLabel={p.useFallback}
          busy={busy}
          onConfirm={() => void applyFallback()}
          onCancel={() => setAskFallback(false)}
        />
      )}
    </div>
  );
}

/**
 * One lead's email for a personalized step. A field left empty falls back to the step's fallback,
 * so a field is required only when the fallback has nothing for it (the first email's subject
 * and every body).
 */
function CustomEmailDialog({
  campaign,
  step,
  lead,
  onClose,
  onSaved,
}: {
  campaign: Campaign;
  step: Step;
  lead: CampaignLead;
  onClose: () => void;
  onSaved: () => void | Promise<void>;
}) {
  const p = t.mailcrm.personalized;
  const toast = useMcToast();
  const st = lead.personalized.find((x) => x.stepId === step.id);
  const [subject, setSubject] = useState(st?.subject ?? "");
  const [body, setBody] = useState(st?.body ?? "");
  const isHtml = st?.isHtml ?? step.isHtml ?? looksLikeHtml(st?.body ?? step.fallbackBody ?? "");
  const [errors, setErrors] = useState<{ subject?: string; body?: string }>({});
  const [saving, setSaving] = useState(false);

  async function save() {
    const e: { subject?: string; body?: string } = {};
    if (step.position === 0 && !subject.trim() && !(step.fallbackSubject ?? "").trim()) e.subject = p.errors.subject;
    if (!body.replace(/<[^>]+>/g, "").trim() && !(step.fallbackBody ?? "").trim()) e.body = p.errors.body;
    setErrors(e);
    if (e.subject || e.body) return;
    setSaving(true);
    try {
      const r = await mcFetch<{ leadTransitionedToActive: boolean }>(`campaigns/${campaign.id}/leads/${lead.leadId}/custom-email/${step.id}`, {
        method: "PATCH",
        body: { subject: subject.trim() || null, body: body.trim() ? body : null, isHtml },
      });
      toast.ok(r.leadTransitionedToActive ? format(p.savedReady, { email: lead.email }) : format(p.saved, { email: lead.email }));
      await onSaved();
    } catch (err) {
      toast.err(errorMessage(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <McModal
      title={format(p.dialogTitle, { step: stepLabel(step.position), email: lead.email })}
      size="lg"
      busy={saving}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn-ghost btn-small" onClick={onClose} disabled={saving}>
            {t.mailcrm.common.cancel}
          </button>
          <Button type="button" className="btn-primary btn-small" loading={saving} onClick={() => void save()}>
            {t.mailcrm.common.save}
          </Button>
        </>
      }
    >
      <div className="field">
        <label htmlFor="mc-ce-subject">{t.mailcrm.sequences.subject}</label>
        <input
          id="mc-ce-subject"
          value={subject}
          onChange={(e) => setSubject(e.target.value)}
          placeholder={step.fallbackSubject ? format(p.fallbackPlaceholder, { v: step.fallbackSubject }) : step.position > 0 ? t.mailcrm.sequences.subjectFollowUp : ""}
        />
        {errors.subject && <div className="hint mc-err-text">{errors.subject}</div>}
      </div>
      <div className="field">
        <label htmlFor="mc-ce-body">{t.mailcrm.sequences.body}</label>
        {isHtml ? (
          <RichTextEditor id="mc-ce-body" value={body} onChange={setBody} placeholder={step.fallbackBody ? p.bodyFallbackPlaceholder : ""} invalid={!!errors.body} />
        ) : (
          <textarea
            id="mc-ce-body"
            className="mc-body-text"
            rows={12}
            value={body}
            onChange={(e) => setBody(e.target.value)}
            placeholder={step.fallbackBody ? p.bodyFallbackPlaceholder : ""}
          />
        )}
        {errors.body && <div className="hint mc-err-text">{errors.body}</div>}
        <p className="hint">{p.variablesHint}</p>
      </div>
    </McModal>
  );
}
