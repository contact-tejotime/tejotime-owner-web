"use client";

import { useEffect, useState } from "react";
import { t, format } from "@/i18n";
import { Icon } from "@/components/icons";
import Button from "@/components/ui/Button";
import McModal from "./McModal";
import { McError, errorMessage } from "./mc-api";
import { copyText } from "./hooks";
import { useMcToast } from "./McToast";
import type { DiagnosticReport, TlsMode } from "./types";

const d = () => t.mailcrm.mailboxes.diagnose;

function stageLabel(name: string): string {
  return (d().stage as Record<string, string>)[name] ?? name;
}
function modeLabel(mode: TlsMode): string {
  return d().modes[mode];
}

/** The plain-text report for "Copy report", the same layout as the backend's renderTextReport. */
export function reportText(r: DiagnosticReport): string {
  const lines = [
    "MailCRM SMTP diagnostic report",
    `Target: ${r.host}:${r.port}  mode=${r.mode}`,
    `Result: ${r.ok ? "PASS" : "FAIL"}  (${r.duration_ms} ms)`,
    "",
  ];
  for (const s of r.stages) {
    lines.push(`[${s.ok ? "PASS" : "FAIL"}] ${s.name}: ${s.detail}`);
    for (const raw of s.raw) lines.push(`       ${raw}`);
  }
  lines.push("", `Verdict: ${r.verdict}`);
  if (r.suggested_mode) lines.push(`Suggested mode: ${modeLabel(r.suggested_mode)}`);
  if (r.hints.length) lines.push("Hints:", ...r.hints.map((h) => `  - ${h}`));
  if (r.alternate) lines.push("", "--- Alternate mode ---", reportText(r.alternate));
  return lines.join("\n");
}

/** The env port that selects a TLS mode (Zoho: 465 SSL, 587 STARTTLS). */
const MODE_PORT: Partial<Record<TlsMode, number>> = { ssl: 465, starttls: 587 };

/**
 * One diagnose run: the verdict, every stage with the server's own lines, the hints, and when
 * the other TLS mode worked, which MAILCRM_SMTP_PORT selects it (the settings live in env).
 */
export function DiagnoseReport({ report }: { report: DiagnosticReport }) {
  const toast = useMcToast();
  return (
    <div className="mc-diag">
      <div className={`alert ${report.ok ? "ok" : "err"} mc-diag-verdict`}>
        <b>{report.ok ? d().pass : d().fail}</b> · {report.host}:{report.port} · {modeLabel(report.mode)} ·{" "}
        {format(d().duration, { s: (report.duration_ms / 1000).toFixed(1) })}
        <div>{report.verdict}</div>
      </div>

      <ol className="mc-stages">
        {report.stages.map((s) => (
          <li key={s.name} className={s.ok ? "ok" : "fail"}>
            <span className="mc-stage-ic" aria-hidden>
              <Icon name={s.ok ? "check" : "x"} size={14} />
            </span>
            <div className="mc-stage-main">
              <div>
                <b>{stageLabel(s.name)}</b> <span className="mc-muted">{s.detail}</span>
              </div>
              {s.raw.length > 0 && (
                <details>
                  <summary>{d().raw}</summary>
                  <pre className="mc-pre">{s.raw.join("\n")}</pre>
                </details>
              )}
            </div>
          </li>
        ))}
      </ol>

      {report.hints.length > 0 && (
        <div className="mc-diag-hints">
          <b>{d().hints}</b>
          <ul>
            {report.hints.map((h, i) => (
              <li key={i}>{h}</li>
            ))}
          </ul>
        </div>
      )}

      {report.suggested_mode && (
        <div className="alert info">
          {format(d().suggested, { mode: modeLabel(report.suggested_mode) })}
          {MODE_PORT[report.suggested_mode] && <> {format(d().suggestedEnv, { port: MODE_PORT[report.suggested_mode]! })}</>}
        </div>
      )}

      {report.alternate && (
        <details className="mc-diag-alt">
          <summary>{format(d().alternate, { mode: modeLabel(report.alternate.mode) })}</summary>
          <DiagnoseReport report={report.alternate} />
        </details>
      )}

      <button
        type="button"
        className="btn-link"
        onClick={async () => {
          if (await copyText(reportText(report))) toast.ok(t.mailcrm.common.copied);
          else toast.err(t.mailcrm.common.copyFailed);
        }}
      >
        <Icon name="copy" size={14} /> {d().copy}
      </button>
    </div>
  );
}

/**
 * The Diagnose dialog for a mailbox. It handles the backend's 20-second cooldown by counting down
 * and enabling "Run again" when it ends.
 */
export function DiagnoseDialog({
  host,
  run,
  initialReport = null,
  defaultTo = "",
  onClose,
}: {
  host: string;
  run: (toEmail?: string) => Promise<DiagnosticReport>;
  initialReport?: DiagnosticReport | null;
  defaultTo?: string;
  onClose: () => void;
}) {
  const [to, setTo] = useState(defaultTo);
  const [report, setReport] = useState<DiagnosticReport | null>(initialReport);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [waitUntil, setWaitUntil] = useState(0);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (waitUntil <= Date.now()) return;
    const timer = setInterval(() => {
      setNow(Date.now());
      if (Date.now() >= waitUntil) clearInterval(timer);
    }, 500);
    return () => clearInterval(timer);
  }, [waitUntil]);
  const waitLeft = Math.max(0, Math.ceil((waitUntil - now) / 1000));

  async function go() {
    setBusy(true);
    setError("");
    try {
      setReport(await run(to.trim() || undefined));
    } catch (e) {
      if (e instanceof McError && e.retryAfter) {
        setWaitUntil(Date.now() + e.retryAfter * 1000);
        setNow(Date.now());
      }
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <McModal
      title={format(d().title, { host })}
      onClose={onClose}
      busy={busy}
      size="lg"
      footer={
        <Button type="button" className="btn-primary btn-small" loading={busy} disabled={waitLeft > 0} onClick={go}>
          {waitLeft > 0
            ? format(t.mailcrm.mailboxes.cooldown, { s: waitLeft })
            : report
              ? d().again
              : d().run}
        </Button>
      }
    >
      <div className="field">
        <label htmlFor="mc-diag-to">{d().to}</label>
        <input
          id="mc-diag-to"
          type="email"
          value={to}
          onChange={(e) => setTo(e.target.value)}
          placeholder="you@example.com"
          onKeyDown={(e) => {
            if (e.key === "Enter" && !busy && waitLeft === 0) go();
          }}
        />
        <div className="hint">{d().toHint}</div>
      </div>
      {busy && <p className="hint">{d().running}</p>}
      {error && <div className="alert err">{error}</div>}
      {report && !busy && <DiagnoseReport report={report} />}
    </McModal>
  );
}
