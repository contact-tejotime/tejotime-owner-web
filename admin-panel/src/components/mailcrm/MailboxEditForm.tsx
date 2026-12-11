"use client";

import { useEffect, useImperativeHandle, useRef, useState, type Ref } from "react";
import { t, format } from "@/i18n";
import Button from "@/components/ui/Button";
import McModal from "./McModal";
import { Icon } from "@/components/icons";
import { SavedDiagnose, SendTestDialog } from "./MailboxDialogs";
import { mcFetch, errorMessage } from "./mc-api";
import { useMcToast } from "./McToast";
import { LimitsFields, limitsFrom, toLimits, type LimitsState } from "./MailboxFields";
import MailboxTracking, { cleanHost, trackingFrom, trackingSaveProblem, type TrackingValue } from "./MailboxTracking";
import type { Mailbox, MailboxUpdate, ServerInfo, SmtpAccount } from "./types";

const f = () => t.mailcrm.mailboxes.form;

interface Draft {
  displayName: string;
  signature: string;
  limits: LimitsState;
}

function draftFrom(b: Mailbox): Draft {
  return { displayName: b.displayName, signature: b.signature, limits: limitsFrom(b) };
}

/** What the panel can ask of an open form: leave it, asking first when there are unsaved changes. */
export interface EditFormHandle {
  requestClose: (then: () => void) => void;
}

/**
 * The mailbox's Edit form, in place of its details: sender name, signature, limits, warm-up and
 * tracking (MailboxTracking). The Zoho connection (servers, login, password) lives in env and is shown
 * read-only. Connecting or disconnecting a Beacon applies at once; everything else waits for Save.
 * Leaving the form with unsaved changes asks first (Quickly's Keep / Discard / Save prompt), whether
 * from its own Cancel or from the panel (choosing another mailbox) through `ref.requestClose`.
 */
export default function MailboxEditForm({
  ref,
  mailbox,
  mailboxes,
  serverInfo,
  onSaved,
  onDone,
}: {
  ref?: Ref<EditFormHandle>;
  mailbox: Mailbox;
  /** Every mailbox, so this one can reuse another's tracker. */
  mailboxes: Mailbox[];
  /** settings/server-info, for the tracking options; null when it did not load. */
  serverInfo: ServerInfo | null;
  onSaved: (mailbox: Mailbox) => void;
  /** Leave the form (after a save, a cancel, or a confirmed discard). */
  onDone: () => void;
}) {
  const toast = useMcToast();
  const [draft, setDraft] = useState<Draft>(() => draftFrom(mailbox));
  const [account, setAccount] = useState<SmtpAccount | null>(null);
  const [accountError, setAccountError] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [askDiscard, setAskDiscard] = useState(false);
  const [checking, setChecking] = useState<"diagnose" | "sendTest" | null>(null);
  /** Where to go once the discard prompt is answered; the form's own Cancel just closes it. */
  const afterClose = useRef<() => void>(onDone);

  const { id } = mailbox;
  // Keyed on the mailbox id, not the object: the list refreshes in the background.
  useEffect(() => {
    let live = true;
    mcFetch<SmtpAccount>(`smtp/mailboxes/${id}`)
      .then((acc) => live && setAccount(acc))
      .catch((e) => live && setAccountError(errorMessage(e)));
    return () => {
      live = false;
    };
  }, [id]);

  // The values the form opened with: a background refresh of the list must not move them.
  const [original] = useState(() => draftFrom(mailbox));
  const [tracking, setTracking] = useState<TrackingValue>(() => trackingFrom(mailbox, serverInfo));
  // The tracking hostname as saved; a Beacon connecting or disconnecting clears it on the server.
  const [savedDomain, setSavedDomain] = useState(() => mailbox.trackingDomain ?? "");
  const domainChanged = cleanHost(tracking.domain) !== cleanHost(savedDomain);
  const dirty = JSON.stringify(draft) !== JSON.stringify(original) || domainChanged;

  function requestClose(then: () => void) {
    if (!dirty) return then();
    afterClose.current = then;
    setAskDiscard(true);
  }
  useImperativeHandle(ref, () => ({ requestClose }));

  // Closing the tab or reloading with unsaved changes gets the browser's own prompt.
  useEffect(() => {
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  async function save(then: () => void = onDone): Promise<boolean> {
    const limits = toLimits(draft.limits);
    if (typeof limits === "string") {
      setError(limits);
      return false;
    }
    const trackingProblem = trackingSaveProblem(tracking, savedDomain);
    if (trackingProblem) {
      setError(trackingProblem);
      return false;
    }
    setSaving(true);
    setError("");
    try {
      const patch: MailboxUpdate = {};
      if (draft.displayName !== original.displayName) patch.displayName = draft.displayName.trim();
      if (draft.signature !== original.signature) patch.signature = draft.signature;
      if (domainChanged) patch.trackingDomain = cleanHost(tracking.domain) || null;
      const was = toLimits(original.limits);
      if (typeof was !== "string") {
        for (const k of Object.keys(limits) as (keyof typeof limits)[]) {
          if (limits[k] !== was[k]) (patch as Record<string, unknown>)[k] = limits[k];
        }
      }
      const saved = Object.keys(patch).length
        ? await mcFetch<Mailbox>(`mailboxes/${mailbox.id}`, { method: "PATCH", body: patch })
        : await mcFetch<Mailbox>(`mailboxes/${mailbox.id}`);
      toast.ok(t.mailcrm.mailboxes.toasts.saved);
      onSaved(saved);
      then();
      return true;
    } catch (e) {
      setError(errorMessage(e));
      return false;
    } finally {
      setSaving(false);
    }
  }

  return (
    <form
      className="mc-edit"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <h3 className="mc-panel-title">{format(f().editTitle, { email: mailbox.email })}</h3>
      {error && <div className="alert err">{error}</div>}

      <div className="grid">
        <div className="field">
          <label htmlFor="mc-edit-email">{f().email}</label>
          <input id="mc-edit-email" value={mailbox.email} readOnly disabled />
        </div>
        <div className="field">
          <label htmlFor="mc-edit-name">{f().displayName}</label>
          <input id="mc-edit-name" value={draft.displayName} onChange={(e) => setDraft({ ...draft, displayName: e.target.value })} />
          <div className="hint">{f().displayNameHint}</div>
        </div>
        <div className="field full">
          <label htmlFor="mc-edit-sig">{f().signature}</label>
          <textarea id="mc-edit-sig" value={draft.signature} onChange={(e) => setDraft({ ...draft, signature: e.target.value })} rows={3} />
          <div className="hint">{f().signatureHint}</div>
        </div>
      </div>

      <section className="mc-block">
        <h4 className="mc-subhead">
          {f().connection}
          <span className="badge badge-inactive mc-gap-left">{f().connectionEnv}</span>
        </h4>
        {accountError && <div className="alert err">{accountError}</div>}
        {account ? (
          <>
            <dl className="mc-kv">
              <dt>{f().smtpServer}</dt>
              <dd>
                {account.smtpHost}:{account.smtpPort} · {account.smtpSsl ? f().ssl : f().starttls}
              </dd>
              <dt>{f().imapServer}</dt>
              <dd>
                {account.imapHost ? `${account.imapHost}:${account.imapPort}` : <span className="mc-warn-text">{t.mailcrm.mailboxes.detail.imapOff}</span>}
              </dd>
              <dt>{f().login}</dt>
              <dd>{account.smtpUsername}</dd>
              <dt>{f().password}</dt>
              <dd className="mc-muted">{account.inEnv ? f().passwordInEnv : f().passwordMissing}</dd>
            </dl>
            <p className="hint">{f().connectionHint}</p>
            {account.lastSendError && (
              <p className="hint mc-err-text">{format(t.mailcrm.mailboxes.banner.lastSendError, { error: account.lastSendError })}</p>
            )}
            <div className="mc-detail-actions mc-inline-actions">
              <button type="button" className="btn-ghost btn-small" onClick={() => setChecking("diagnose")} disabled={saving || !account.inEnv}>
                {t.mailcrm.mailboxes.actions.diagnose}
              </button>
              <button type="button" className="btn-ghost btn-small" onClick={() => setChecking("sendTest")} disabled={saving || !account.inEnv}>
                <Icon name="send" size={14} /> {t.mailcrm.mailboxes.actions.sendTest}
              </button>
            </div>
          </>
        ) : (
          !accountError && <p className="hint">{t.common.loadingLabel}</p>
        )}
      </section>

      <LimitsFields value={draft.limits} onChange={(limits) => setDraft({ ...draft, limits })} disabled={saving} />

      <MailboxTracking
        mailbox={mailbox}
        mailboxes={mailboxes}
        info={serverInfo}
        value={tracking}
        onChange={(next) => {
          setTracking(next);
          // "Verify before saving" was about the hostname as it was; it goes once that changes.
          setError((e) => (e === t.mailcrm.mailboxes.trackingOptions.needVerify ? "" : e));
        }}
        onConnection={(m) => {
          setSavedDomain(m.trackingDomain ?? "");
          setTracking(trackingFrom(m, serverInfo));
          onSaved(m);
        }}
        disabled={saving}
      />

      <div className="actions">
        <Button type="submit" className="btn-primary btn-small" loading={saving} disabled={!dirty}>
          {t.mailcrm.common.saveChanges}
        </Button>
        <button type="button" className="btn-ghost btn-small" onClick={() => requestClose(onDone)} disabled={saving}>
          {t.mailcrm.common.cancel}
        </button>
      </div>

      {checking === "diagnose" && <SavedDiagnose mailbox={mailbox} onClose={() => setChecking(null)} onDone={() => undefined} />}
      {checking === "sendTest" && <SendTestDialog mailbox={mailbox} onClose={() => setChecking(null)} onSent={() => undefined} />}

      {askDiscard && (
        <McModal
          title={t.mailcrm.common.unsavedTitle}
          size="sm"
          busy={saving}
          onClose={() => setAskDiscard(false)}
          footer={
            <>
              <button type="button" className="btn-ghost btn-small" onClick={() => setAskDiscard(false)} disabled={saving}>
                {t.mailcrm.common.keepEditing}
              </button>
              <button
                type="button"
                className="btn-danger btn-small"
                onClick={() => {
                  setAskDiscard(false);
                  afterClose.current();
                }}
                disabled={saving}
              >
                {t.mailcrm.common.discard}
              </button>
              <Button
                type="button"
                className="btn-primary btn-small"
                loading={saving}
                onClick={async () => {
                  if (!(await save(afterClose.current))) setAskDiscard(false);
                }}
              >
                {t.mailcrm.common.saveChanges}
              </Button>
            </>
          }
        >
          <p className="mc-lead">{t.mailcrm.common.unsavedBody}</p>
        </McModal>
      )}
    </form>
  );
}
