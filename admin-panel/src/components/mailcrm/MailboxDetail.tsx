"use client";

import { useState } from "react";
import { t, format } from "@/i18n";
import { Icon } from "@/components/icons";
import Button from "@/components/ui/Button";
import ConfirmDialog from "@/components/ConfirmDialog";
import { mcFetch, errorMessage } from "./mc-api";
import { dateTime, timeAgo, useInBrowser } from "./hooks";
import { useMcToast } from "./McToast";
import { MailboxMark, StatusBadges } from "./MailboxCard";
import { DeleteDialog, PauseDialog, SavedDiagnose, SendTestDialog } from "./MailboxDialogs";
import type { ConnectionTest, Mailbox } from "./types";

const mb = () => t.mailcrm.mailboxes;

type Dialog = "pause" | "resume" | "delete" | "sendTest" | "diagnose" | null;

/**
 * One mailbox's details and actions: status banners, today's sending against its limit, its
 * settings and warm-up, and Edit / Pause / Resume / Test / Send test / Diagnose / Delete. Delete is
 * only for a mailbox taken out of MAILCRM_MAILBOXES: one still in env would come back on restart.
 */
export default function MailboxDetail({
  mailbox: b,
  onChanged,
  onDeleted,
  onEdit,
}: {
  mailbox: Mailbox;
  onChanged: (mailbox: Mailbox) => void;
  onDeleted: (id: string) => void;
  onEdit: () => void;
}) {
  const toast = useMcToast();
  const inBrowser = useInBrowser();
  // Times wait for the browser: they're shown in its time zone, which the server doesn't know.
  const when = (iso: string | null | undefined) => (inBrowser ? dateTime(iso) : "…");
  const ago = (iso: string | null | undefined) => (inBrowser ? timeAgo(iso) : "…");
  const [dialog, setDialog] = useState<Dialog>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [test, setTest] = useState<ConnectionTest | null>(null);

  const pct = b.effectiveMaxPerDay > 0 ? Math.min(100, Math.round((b.sentToday / b.effectiveMaxPerDay) * 100)) : 0;
  const canDelete = b.detached;

  async function refresh(): Promise<Mailbox | null> {
    try {
      const fresh = await mcFetch<Mailbox>(`mailboxes/${b.id}`);
      onChanged(fresh);
      return fresh;
    } catch {
      return null;
    }
  }

  async function runTest() {
    setBusy("test");
    setTest(null);
    try {
      const r = await mcFetch<ConnectionTest>(`mailboxes/${b.id}/test`, { method: "POST" });
      setTest(r);
      if (r.ok) toast.ok(mb().toasts.testOk);
      else toast.err(mb().toasts.testFail);
      await refresh();
    } catch (e) {
      toast.err(errorMessage(e));
    } finally {
      setBusy(null);
    }
  }

  async function resume() {
    setBusy("resume");
    try {
      onChanged(await mcFetch<Mailbox>(`mailboxes/${b.id}/unpause`, { method: "POST" }));
      toast.ok(format(mb().toasts.resumed, { email: b.email }));
      setDialog(null);
    } catch (e) {
      toast.err(errorMessage(e));
    } finally {
      setBusy(null);
    }
  }

  const warmupDay = b.rampUpDay ?? 0;

  return (
    <div className="mc-detail">
      <div className="mc-detail-head">
        <MailboxMark email={b.email} size={40} />
        <div className="mc-detail-id">
          <h3 className="mc-panel-title">{b.displayName || b.email}</h3>
          <div className="mc-muted">
            {b.displayName ? `${b.email} · ` : ""}
            {mb().zoho}
          </div>
          <StatusBadges mailbox={b} />
        </div>
      </div>

      {b.detached && <div className="alert warn">{mb().banner.detached}</div>}
      {b.lastSendError && <div className="alert err">{format(mb().banner.lastSendError, { error: b.lastSendError })}</div>}

      <section className="mc-block">
        <h4 className="mc-subhead">{mb().detail.today}</h4>
        <div className="mc-progress-row">
          <div className="progress" role="progressbar" aria-valuenow={b.sentToday} aria-valuemin={0} aria-valuemax={b.effectiveMaxPerDay}>
            <div className="progress-fill" style={{ width: `${pct}%` }} />
          </div>
          <span className="mc-nowrap">{format(mb().detail.sentOf, { sent: b.sentToday, cap: b.effectiveMaxPerDay })}</span>
        </div>
        <div className="hint">{format(mb().scheduled, { count: b.pendingSlots })}</div>
      </section>

      <section className="mc-block">
        <h4 className="mc-subhead">{mb().detail.settings}</h4>
        <dl className="mc-kv">
          <dt>{mb().detail.maxPerDay}</dt>
          <dd>{format(mb().detail.perDay, { n: b.maxPerDay })}</dd>
          <dt>{mb().detail.effectiveToday}</dt>
          <dd>{format(mb().detail.perDay, { n: b.effectiveMaxPerDay })}</dd>
          <dt>{mb().detail.wait}</dt>
          <dd>{format(mb().detail.minutes, { n: b.waitMinutes })}</dd>
          <dt>{mb().detail.jitter}</dt>
          <dd>{format(mb().detail.jitterValue, { n: Math.round((b.jitterSeconds / 60) * 10) / 10 })}</dd>
          <dt>{mb().detail.tracking}</dt>
          <dd>
            {b.beaconConnected
              ? format(mb().detail.trackingBeacon, { url: b.beaconBaseUrl ?? "" })
              : b.trackingDomain
                ? format(mb().detail.trackingDomain, { domain: b.trackingDomain })
                : mb().detail.trackingDefault}
          </dd>
          <dt>{mb().detail.imap}</dt>
          <dd>{b.imapConfigured ? mb().detail.imapOn : <span className="mc-warn-text">{mb().detail.imapOff}</span>}</dd>
          <dt>{mb().detail.lastTest}</dt>
          <dd>
            {b.lastTestAt === null ? (
              t.mailcrm.common.never
            ) : b.lastTestOk ? (
              format(mb().detail.lastTestOk, { when: ago(b.lastTestAt) })
            ) : (
              <span className="mc-err-text" title={b.lastTestError}>
                {format(mb().detail.lastTestFail, { when: ago(b.lastTestAt) })}
                {b.lastTestError ? `: ${b.lastTestError}` : ""}
              </span>
            )}
          </dd>
          <dt>{mb().detail.lastSend}</dt>
          <dd title={when(b.lastSendAt)}>{ago(b.lastSendAt)}</dd>
          <dt>{mb().detail.added}</dt>
          <dd>{when(b.createdAt)}</dd>
        </dl>
      </section>

      <section className="mc-block">
        <h4 className="mc-subhead">{mb().detail.warmup}</h4>
        {b.rampUpEnabled ? (
          <p className="mc-lead">
            {format(mb().detail.warmupOn, {
              day: warmupDay,
              limit: b.effectiveMaxPerDay,
              start: b.rampUpStart,
              step: b.rampUpStep,
              max: b.maxPerDay,
            })}
            {b.paused && <span className="mc-muted"> {mb().detail.warmupPaused}</span>}
          </p>
        ) : (
          <p className="mc-lead mc-muted">{mb().detail.warmupOff}</p>
        )}
      </section>

      {test && (
        <section className="mc-block">
          <ul className="mc-test-list">
            <li className={test.smtp.ok ? "ok" : "fail"}>
              <Icon name={test.smtp.ok ? "checkCircle" : "alertTriangle"} size={16} />
              <b>{mb().test.smtp}</b> {test.smtp.ok ? test.smtp.detail || mb().test.ok : test.smtp.error}
            </li>
            <li className={test.imap.ok ? "ok" : "fail"}>
              <Icon name={test.imap.ok ? "checkCircle" : "alertTriangle"} size={16} />
              <b>{mb().test.imap}</b> {test.imap.ok ? test.imap.detail || mb().test.ok : test.imap.error}
            </li>
          </ul>
        </section>
      )}

      <div className="mc-detail-actions">
        <button type="button" className="btn-primary btn-small" onClick={onEdit}>
          <Icon name="edit" size={14} /> {mb().actions.edit}
        </button>
        {b.paused ? (
          <button type="button" className="btn-ghost btn-small" onClick={() => setDialog("resume")} disabled={b.detached}>
            <Icon name="play" size={14} /> {mb().actions.resume}
          </button>
        ) : (
          <button type="button" className="btn-ghost btn-small" onClick={() => setDialog("pause")}>
            {mb().actions.pause}
          </button>
        )}
        <Button type="button" className="btn-ghost btn-small" loading={busy === "test"} onClick={runTest} disabled={!b.connected}>
          {mb().actions.test}
        </Button>
        <button type="button" className="btn-ghost btn-small" onClick={() => setDialog("sendTest")} disabled={!b.connected}>
          <Icon name="send" size={14} /> {mb().actions.sendTest}
        </button>
        <button type="button" className="btn-ghost btn-small" onClick={() => setDialog("diagnose")} disabled={!b.connected}>
          {mb().actions.diagnose}
        </button>
        <button
          type="button"
          className="btn-link mc-danger-link"
          onClick={() => setDialog("delete")}
          disabled={!canDelete}
          title={canDelete ? undefined : mb().remove.inEnv}
        >
          <Icon name="trash" size={14} /> {mb().actions.delete}
        </button>
      </div>

      {dialog === "pause" && (
        <PauseDialog
          mailbox={b}
          onClose={() => setDialog(null)}
          onPaused={(m) => {
            onChanged(m);
            setDialog(null);
            toast.ok(format(mb().toasts.paused, { email: b.email }));
          }}
        />
      )}
      {dialog === "resume" && (
        <ConfirmDialog
          title={format(mb().resume.title, { email: b.email })}
          body={mb().resume.body}
          confirmLabel={mb().resume.confirm}
          busy={busy === "resume"}
          onConfirm={resume}
          onCancel={() => setDialog(null)}
        />
      )}
      {dialog === "delete" && (
        <DeleteDialog
          mailbox={b}
          onClose={() => setDialog(null)}
          onDeleted={() => {
            setDialog(null);
            toast.ok(format(mb().toasts.deleted, { email: b.email }));
            onDeleted(b.id);
          }}
        />
      )}
      {dialog === "sendTest" && <SendTestDialog mailbox={b} onClose={() => setDialog(null)} onSent={refresh} />}
      {dialog === "diagnose" && <SavedDiagnose mailbox={b} onClose={() => setDialog(null)} onDone={refresh} />}
    </div>
  );
}
