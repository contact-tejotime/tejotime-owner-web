"use client";

import { useEffect, useState } from "react";
import { t, format } from "@/i18n";
import { Icon } from "@/components/icons";
import Button from "@/components/ui/Button";
import McModal from "./McModal";
import { DiagnoseDialog } from "./DiagnoseReport";
import { mcFetch, errorMessage } from "./mc-api";
import { rememberTestTo, rememberedTestTo } from "./hooks";
import { useMcToast } from "./McToast";
import type { DiagnosticReport, Mailbox, MailboxUsage, SendTestResult, SmtpAccount } from "./types";

/*
 * The mailbox dialogs the detail panel and the Edit form share: Pause, Delete, Send test email and
 * Diagnose with the saved settings.
 */

const mb = () => t.mailcrm.mailboxes;

/**
 * Pause: Quickly's two choices for the leads this mailbox was about to email. "Move them to other
 * mailboxes" needs another mailbox that can send; without one (MailCRM sends from one address,
 * 2026-12-11) the leads simply wait, and the dialog says so instead of offering a choice.
 */
export function PauseDialog({
  mailbox,
  canMove,
  onClose,
  onPaused,
}: {
  mailbox: Mailbox;
  /** Whether another mailbox that isn't paused could take the leads. */
  canMove: boolean;
  onClose: () => void;
  onPaused: (m: Mailbox) => void;
}) {
  const [action, setAction] = useState<"pause_leads" | "reassign">("pause_leads");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const p = mb().pause;
  async function go() {
    setBusy(true);
    setError("");
    try {
      onPaused(await mcFetch<Mailbox>(`mailboxes/${mailbox.id}/pause`, { method: "POST", body: { action } }));
    } catch (e) {
      setError(errorMessage(e));
      setBusy(false);
    }
  }
  return (
    <McModal
      title={format(p.title, { email: mailbox.email })}
      onClose={onClose}
      busy={busy}
      footer={
        <>
          <button type="button" className="btn-ghost btn-small" onClick={onClose} disabled={busy}>
            {t.mailcrm.common.cancel}
          </button>
          <Button type="button" className="btn-primary btn-small" loading={busy} onClick={go}>
            {p.confirm}
          </Button>
        </>
      }
    >
      <p className="mc-lead">{canMove ? p.intro : p.introOne}</p>
      {error && <div className="alert err">{error}</div>}
      {canMove && (
        <div className="mc-choice-list" role="radiogroup">
          {(
            [
              ["pause_leads", p.pauseLeads, p.pauseLeadsHint],
              ["reassign", p.reassign, p.reassignHint],
            ] as const
          ).map(([value, label, hint]) => (
            <label key={value} className={`mc-choice ${action === value ? "selected" : ""}`}>
              <input type="radio" name="mc-pause" checked={action === value} onChange={() => setAction(value)} />
              <span>
                <b>{label}</b>
                <span className="hint">{hint}</span>
              </span>
            </label>
          ))}
        </div>
      )}
    </McModal>
  );
}

/** Delete: shows what the mailbox is still used for and offers to move its scheduled leads. */
export function DeleteDialog({ mailbox, onClose, onDeleted }: { mailbox: Mailbox; onClose: () => void; onDeleted: () => void }) {
  const [usage, setUsage] = useState<MailboxUsage | null>(null);
  const [reassign, setReassign] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const r = mb().remove;
  useEffect(() => {
    let live = true;
    mcFetch<MailboxUsage>(`mailboxes/${mailbox.id}/usage`)
      .then((u) => live && setUsage(u))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [mailbox.id]);
  const used = !!usage && (usage.campaigns > 0 || usage.activeLeads > 0);

  async function go() {
    setBusy(true);
    setError("");
    try {
      await mcFetch(`mailboxes/${mailbox.id}`, { method: "DELETE", query: { reassign: used && reassign ? "true" : undefined } });
      onDeleted();
    } catch (e) {
      setError(errorMessage(e));
      setBusy(false);
    }
  }
  return (
    <McModal
      title={format(r.title, { email: mailbox.email })}
      onClose={onClose}
      busy={busy}
      size="sm"
      footer={
        <>
          <button type="button" className="btn-ghost btn-small" onClick={onClose} disabled={busy}>
            {t.mailcrm.common.cancel}
          </button>
          <Button type="button" className="btn-danger btn-small" loading={busy} onClick={go}>
            {r.confirm}
          </Button>
        </>
      }
    >
      <p className="mc-lead">{r.body}</p>
      {error && <div className="alert err">{error}</div>}
      {used && (
        <>
          <p className="mc-lead">{format(r.usage, { campaigns: usage!.campaigns, leads: usage!.activeLeads })}</p>
          <label className="mc-check">
            <input type="checkbox" checked={reassign} onChange={(e) => setReassign(e.target.checked)} />
            {r.reassign}
          </label>
        </>
      )}
    </McModal>
  );
}

export function SendTestDialog({ mailbox, onClose, onSent }: { mailbox: Mailbox; onClose: () => void; onSent: () => void }) {
  const toast = useMcToast();
  const [to, setTo] = useState(rememberedTestTo);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<SendTestResult | null>(null);
  const [error, setError] = useState("");
  const s = mb().sendTest;
  async function go() {
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to.trim())) return setError(mb().form.invalidTestTo);
    setBusy(true);
    setError("");
    setResult(null);
    try {
      const r = await mcFetch<SendTestResult>(`mailboxes/${mailbox.id}/send-test`, { method: "POST", body: { toEmail: to.trim() } });
      rememberTestTo(to.trim());
      setResult(r);
      if (r.ok) toast.ok(format(mb().toasts.sendTestOk, { to: to.trim() }));
      onSent();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <McModal
      title={s.title}
      onClose={onClose}
      busy={busy}
      footer={
        <Button type="button" className="btn-primary btn-small" loading={busy} onClick={go}>
          <Icon name="send" size={14} /> {s.send}
        </Button>
      }
    >
      <p className="mc-lead">{format(s.intro, { email: mailbox.email })}</p>
      <div className="field">
        <label htmlFor="mc-send-to">{s.to}</label>
        <input
          id="mc-send-to"
          type="email"
          value={to}
          onChange={(e) => setTo(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !busy) go();
          }}
          placeholder="you@example.com"
        />
      </div>
      {error && <div className="alert err">{error}</div>}
      {result &&
        (result.ok ? (
          <div className="alert ok">{format(s.ok, { response: result.relayResponse ?? "" })}</div>
        ) : (
          <div className="alert err">{format(s.fail, { message: result.message ?? result.error ?? "" })}</div>
        ))}
    </McModal>
  );
}

/** Diagnose with the saved settings, opening on the last stored report. */
export function SavedDiagnose({ mailbox, onClose, onDone }: { mailbox: Mailbox; onClose: () => void; onDone: () => void }) {
  const [account, setAccount] = useState<SmtpAccount | null>(null);
  const [loaded, setLoaded] = useState(false);
  useEffect(() => {
    let live = true;
    mcFetch<SmtpAccount>(`smtp/mailboxes/${mailbox.id}`)
      .then((a) => live && setAccount(a))
      .catch(() => undefined)
      .finally(() => live && setLoaded(true));
    return () => {
      live = false;
    };
  }, [mailbox.id]);
  if (!loaded) return null;
  return (
    <DiagnoseDialog
      host={account?.smtpHost || mailbox.email}
      initialReport={account?.lastDiagnostic ?? null}
      defaultTo={rememberedTestTo()}
      run={async (toEmail?: string) => {
        const r = await mcFetch<DiagnosticReport>(`smtp/mailboxes/${mailbox.id}/diagnose`, {
          method: "POST",
          body: toEmail ? { toEmail } : {},
        });
        onDone();
        return r;
      }}
      onClose={onClose}
    />
  );
}
