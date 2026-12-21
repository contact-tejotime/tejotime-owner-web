"use client";

import { useCallback, useEffect, useState } from "react";
import { t, format, plural } from "@/i18n";
import Button from "@/components/ui/Button";
import { SkeletonText } from "@/components/ui/skeletons/Skeleton";
import { Icon } from "@/components/icons";
import { mcFetch, errorMessage } from "./mc-api";
import { useMcToast } from "./McToast";
import { useVisibleInterval } from "./hooks";
import McModal from "./McModal";
import McConfirm from "./McConfirm";
import { dayHeading } from "./campaign-utils";
import type { BatchStatus, Campaign, CampaignBatch, CampaignBatches as BatchList } from "./types";

const STATUS_BADGE: Record<BatchStatus, string> = {
  scheduled: "badge-blue",
  manual: "badge-inactive",
  sending: "badge-purple",
  done: "badge-active",
  paused: "badge-amber",
};

/** An instant as its date key and 24-hour clock in `zone`: the batch times are written that way. */
function localParts(iso: string, zone: string): { date: string; time: string } {
  const opts: Intl.DateTimeFormatOptions = {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  };
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat("en-CA", {
      ...opts,
      timeZone: zone,
    }).formatToParts(new Date(iso));
  } catch {
    parts = new Intl.DateTimeFormat("en-CA", {
      ...opts,
      timeZone: "UTC",
    }).formatToParts(new Date(iso));
  }
  const p = (type: string) => parts.find((x) => x.type === type)?.value ?? "00";
  return {
    date: `${p("year")}-${p("month")}-${p("day")}`,
    time: `${p("hour")}:${p("minute")}`,
  };
}

const when = (date: string, time: string) => format(t.mailcrm.batches.when, { date: dayHeading(date), time });

/**
 * A campaign's Batches tab (0060, owner 2026-12-14; docs/mailcrm.md §5A.7). The campaign's leads are
 * cut into batches of its batch size as they are added; each batch has a date and time, or none
 * (Manual: it waits for Send now). A batch's time is when its leads may get their first email; they
 * then go at the mailbox's pace. Everything shown is worked out by the API, so there is no copy of
 * the rules here.
 *
 * With automatic batches (0064, owner 2026-12-21; §5A.8) the API sizes and times every batch so a
 * day's first emails and follow-ups stay within the daily limit: the header says what the size comes
 * from, and times can't be edited (Send now still can).
 */
export default function CampaignBatches({
  campaign,
  onShowLeads,
  onShowSettings,
  onChanged,
}: {
  campaign: Campaign;
  onShowLeads: (batchId: string) => void;
  onShowSettings: () => void;
  onChanged: () => void;
}) {
  const b = t.mailcrm.batches;
  const toast = useMcToast();
  const [data, setData] = useState<BatchList | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState<CampaignBatch | null>(null);
  const [editing, setEditing] = useState<CampaignBatch | null>(null);
  const [busy, setBusy] = useState(false);

  // State is set only in the promise's callbacks: this runs from an effect.
  const load = useCallback(
    () =>
      mcFetch<BatchList>(`campaigns/${campaign.id}/batches`)
        .then((d) => {
          setData(d);
          setError(null);
        })
        .catch((e) => setError(errorMessage(e))),
    [campaign.id],
  );

  // The campaign's own changes (Start, Pause, a new batch size) show at once.
  useEffect(() => {
    void load();
  }, [load, campaign.updatedAt]);
  // A batch goes by itself at its time, so the statuses move without a click.
  useVisibleInterval(() => void load(), 30_000);

  async function sendNow() {
    if (!sending) return;
    setBusy(true);
    try {
      const r = await mcFetch<BatchList>(`campaigns/${campaign.id}/batches/${sending.id}/send`, { method: "POST" });
      setData(r);
      toast.ok(plural(r.queued ?? 0, b.sentOne, b.sent, { n: sending.number }));
      setSending(null);
      onChanged();
    } catch (e) {
      toast.err(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  if (!data) {
    return error ? <div className="alert err">{error}</div> : <SkeletonText lines={4} />;
  }

  const zone = data.timezone;
  const running = data.campaignState === "running";
  const next = data.next ? data.batches.find((x) => x.id === data.next!.id) : undefined;
  // Automatic batches (0064): the API sizes and times them, so no time is edited here.
  const auto = data.auto?.on ? data.auto : null;

  return (
    <div className="mc-batches">
      <div className="mc-batch-head">
        <p>
          {auto
            ? plural(auto.emailsPerLead, b.sizeAutoOne, b.sizeAuto, {
                n: auto.batchSize.toLocaleString("en-IN"),
                limit: auto.dailyLimit.toLocaleString("en-IN"),
                zone,
              })
            : format(b.size, { n: data.batchSize, zone })}{" "}
          <button type="button" className="btn-link" onClick={onShowSettings}>
            {auto ? b.autoSettings : b.changeSize}
          </button>
        </p>
        {next && (
          <p className="mc-batch-next">
            {next.date && next.time
              ? format(b.next, {
                  n: next.number,
                  when: when(next.date, next.time),
                })
              : format(b.nextManual, { n: next.number })}
          </p>
        )}
      </div>

      {data.campaignState === "not_started" && data.batches.length > 0 && <div className="alert info">{b.notStarted}</div>}
      {data.campaignState === "paused" && data.batches.length > 0 && <div className="alert warn">{b.paused}</div>}
      {error && <div className="alert err">{error}</div>}
      {auto && auto.emailsPerLead === 0 && <div className="alert warn">{b.autoNoSteps}</div>}
      {auto && auto.emailsPerLead > 0 && auto.dailyLimit === 0 && <div className="alert warn">{b.autoNoCapacity}</div>}

      {data.batches.length === 0 ? (
        <p className="empty-note">{auto ? b.emptyAuto : format(b.empty, { n: data.batchSize })}</p>
      ) : (
        <div className="table-wrap mc-table-scroll">
          <table className="store-table mc-batch-table">
            <thead>
              <tr>
                <th>{b.cols.batch}</th>
                <th className="num">{b.cols.leads}</th>
                <th>{b.cols.goes}</th>
                <th>{b.cols.status}</th>
                <th className="num">{b.cols.firstSent}</th>
                <th aria-label={b.cols.actions} />
              </tr>
            </thead>
            <tbody>
              {data.batches.map((x) => {
                const open = x.releasedAt === null;
                return (
                  <tr key={x.id}>
                    <td className="mc-nowrap">
                      <b>{format(b.batchN, { n: x.number })}</b>
                    </td>
                    <td className="num">{x.leads.toLocaleString("en-IN")}</td>
                    <td className="mc-nowrap">
                      <Goes batch={x} zone={zone} />
                    </td>
                    <td>
                      <span className={`badge ${STATUS_BADGE[x.status]}`}>{b.status[x.status]}</span>
                    </td>
                    <td className="num mc-nowrap">
                      {format(b.firstOf, {
                        n: x.firstSent.toLocaleString("en-IN"),
                        of: x.leads.toLocaleString("en-IN"),
                      })}
                    </td>
                    <td>
                      <div className="mc-batch-actions">
                        {open && (
                          <>
                            <button
                              type="button"
                              className="btn-primary btn-small"
                              disabled={!running}
                              title={running ? undefined : data.campaignState === "paused" ? b.sendNeedsResume : b.sendNeedsStart}
                              onClick={() => setSending(x)}
                            >
                              <Icon name="send" size={13} /> {b.sendNow}
                            </button>
                            {!auto && (
                              <button
                                type="button"
                                className="mc-icon-btn"
                                aria-label={format(b.changeTimeFor, {
                                  n: x.number,
                                })}
                                title={b.changeTime}
                                onClick={() => setEditing(x)}
                              >
                                <Icon name="edit" size={14} />
                              </button>
                            )}
                          </>
                        )}
                        <button type="button" className="btn-link" onClick={() => onShowLeads(x.id)}>
                          {b.viewLeads}
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {data.batches.length > 0 && <p className="hint">{auto ? b.howItWorksAuto : b.howItWorks}</p>}

      {sending && (
        <McConfirm
          title={format(b.confirmSend.title, { n: sending.number })}
          body={plural(sending.leads, b.confirmSend.bodyOne, b.confirmSend.body, { n: sending.leads.toLocaleString("en-IN") })}
          confirmLabel={b.sendNow}
          busy={busy}
          onConfirm={() => void sendNow()}
          onCancel={() => setSending(null)}
        />
      )}
      {editing && (
        <BatchTimeDialog
          campaignId={campaign.id}
          batch={editing}
          zone={zone}
          laterOpen={data.batches.filter((x) => x.number > editing.number && x.releasedAt === null).length}
          onSaved={(d) => {
            setData(d);
            setEditing(null);
            onChanged();
          }}
          onClose={() => setEditing(null)}
        />
      )}
    </div>
  );
}

/** When a batch goes, or how it went. */
function Goes({ batch, zone }: { batch: CampaignBatch; zone: string }) {
  const b = t.mailcrm.batches;
  if (batch.releasedAt) {
    if (batch.releasedBy === "existing") return <span className="mc-muted">{b.went.existing}</span>;
    const at = localParts(batch.releasedAt, zone);
    return (
      <span>
        {format(batch.releasedBy === "manual" ? b.went.manual : b.went.time, {
          when: when(at.date, at.time),
        })}
      </span>
    );
  }
  if (batch.date && batch.time) return <span>{when(batch.date, batch.time)}</span>;
  return <span className="mc-muted">{b.manual}</span>;
}

/**
 * A batch's date and time, or Manual. "Save and reschedule the rest" also puts every later batch not
 * yet sent on the next sending days after this one, one a day, at this time.
 */
function BatchTimeDialog({
  campaignId,
  batch,
  zone,
  laterOpen,
  onSaved,
  onClose,
}: {
  campaignId: string;
  batch: CampaignBatch;
  zone: string;
  laterOpen: number;
  onSaved: (d: BatchList) => void;
  onClose: () => void;
}) {
  const b = t.mailcrm.batches;
  const e = b.editTime;
  const toast = useMcToast();
  const start = batch.date && batch.time ? { date: batch.date, time: batch.time } : batch.suggested;
  const [date, setDate] = useState(start?.date ?? "");
  const [time, setTime] = useState(start?.time ?? "");
  const [manual, setManual] = useState(batch.date === null);
  const [busy, setBusy] = useState<"save" | "rest" | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function save(rest: boolean) {
    if (!manual && (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(time))) {
      setError(e.invalid);
      return;
    }
    setBusy(rest ? "rest" : "save");
    setError(null);
    try {
      const body = manual ? { date: null, time: null } : { date, time, rest };
      const d = await mcFetch<BatchList>(`campaigns/${campaignId}/batches/${batch.id}`, { method: "PATCH", body });
      toast.ok(format(rest ? e.savedRest : e.saved, { n: batch.number }));
      onSaved(d);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }

  return (
    <McModal
      title={format(e.title, { n: batch.number })}
      size="sm"
      busy={busy !== null}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn-ghost btn-small" onClick={onClose} disabled={busy !== null}>
            {t.mailcrm.common.cancel}
          </button>
          {!manual && laterOpen > 0 && (
            <Button
              type="button"
              className="btn-ghost btn-small"
              loading={busy === "rest"}
              disabled={busy === "save"}
              onClick={() => void save(true)}
            >
              {e.saveRest}
            </Button>
          )}
          <Button
            type="button"
            className="btn-primary btn-small"
            loading={busy === "save"}
            disabled={busy === "rest"}
            onClick={() => void save(false)}
          >
            {e.save}
          </Button>
        </>
      }
    >
      {error && <div className="alert err">{error}</div>}
      <div className="grid">
        <div className="field">
          <label htmlFor="mc-batch-date">{e.date}</label>
          <input id="mc-batch-date" type="date" value={date} disabled={manual} onChange={(ev) => setDate(ev.target.value)} />
        </div>
        <div className="field">
          <label htmlFor="mc-batch-time">{e.time}</label>
          <input id="mc-batch-time" type="time" value={time} disabled={manual} onChange={(ev) => setTime(ev.target.value)} />
        </div>
      </div>
      <p className="hint">{format(e.zone, { zone })}</p>
      <label className="mc-check mc-gap-top">
        <input type="checkbox" checked={manual} onChange={(ev) => setManual(ev.target.checked)} />
        <span>{e.manual}</span>
      </label>
      {!manual && laterOpen > 0 && <p className="hint">{plural(laterOpen, e.restHintOne, e.restHint)}</p>}
    </McModal>
  );
}
