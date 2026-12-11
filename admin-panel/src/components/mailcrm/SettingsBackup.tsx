"use client";

import { useId, useRef, useState } from "react";
import { t, format } from "@/i18n";
import Button from "@/components/ui/Button";
import { Icon } from "@/components/icons";
import { errorMessage, mcDownload, mcFetch, mcUploadFile, mcUrl, saveBlob } from "./mc-api";
import { useMcToast } from "./McToast";
import McConfirm from "./McConfirm";
import McModal from "./McModal";
import { dateTime, useInBrowser } from "./hooks";
import type { BackupConfig, BackupCopy, BackupRun, BackupSummary, RestoreChecked, RestoreStaged } from "./types";

type Strings = typeof t.mailcrm.settings.backup;

const PRESETS: [keyof Strings["presets"], string][] = [
  ["daily", "0 3 * * *"],
  ["sixHours", "0 */6 * * *"],
  ["weekly", "0 3 * * 0"],
];
/** A light check before saving; the API checks every field properly. */
const FIVE_FIELDS = /^\S+(\s+\S+){4}$/;
const HINT_MAX = 200;
/** The counts a summary compares, in the API's order (backup.ts HEADLINE). */
const COUNT_ROWS = ["leads", "campaigns", "mailboxes", "enrollments", "emailsSent", "replies", "messages", "webhooks"] as const;

export function sizeLabel(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined) return t.mailcrm.settings.backup.none;
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let v = bytes / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}

const tooLong = (s: string) => [...s.trim()].length > HINT_MAX;

/**
 * Settings → Setup → Backups (Quickly's Backup & restore card, docs/mailcrm.md §Backups):
 * a download now; scheduled backups kept here and/or posted to a webhook; the password automatic
 * backups are encrypted with; the stored copies; and a restore that shows what a file holds, checks
 * it (with its password) and only then, confirmed, replaces MailCRM's data.
 * Quickly kept copies on the server's disk; here they live in private storage, newest 10.
 */
export default function BackupSection({ initial, copies: initialCopies }: { initial: BackupConfig; copies: BackupCopy[] | null }) {
  const b = t.mailcrm.settings.backup;
  const toast = useMcToast();
  const [cfg, setCfg] = useState(initial);
  const [copies, setCopies] = useState(initialCopies);
  const [staged, setStaged] = useState<RestoreStaged | null>(null);
  const [staging, setStaging] = useState<string | null>(null);

  async function refreshCopies() {
    try {
      setCopies(await mcFetch<BackupCopy[]>("settings/backup/copies"));
    } catch {
      setCopies(null);
    }
  }

  async function restoreCopy(name: string) {
    setStaging(name);
    try {
      setStaged(await mcFetch<RestoreStaged>(`settings/backup/copies/${encodeURIComponent(name)}/stage`, { method: "POST" }));
    } catch (e) {
      toast.err(errorMessage(e));
    } finally {
      setStaging(null);
    }
  }

  return (
    <section className="section" id="backup">
      <h3 className="mc-section-title">{b.title}</h3>
      <p className="hint">{b.intro}</p>
      <DownloadCard cfg={cfg} />
      <ScheduleCard
        cfg={cfg}
        onSaved={setCfg}
        onRan={(run) => {
          setCfg((c) => ({ ...c, lastRun: run }));
          if (run.copy) void refreshCopies();
        }}
      />
      <EncryptionCard cfg={cfg} onSaved={(p) => setCfg((c) => ({ ...c, ...p }))} />
      <CopiesCard
        copies={copies}
        keepCount={cfg.keepCount}
        staging={staging}
        onRestore={restoreCopy}
        onDeleted={(name) => setCopies((l) => (l ? l.filter((c) => c.name !== name) : l))}
      />
      <RestoreCard onStaged={setStaged} />
      {staged && <RestoreModal key={staged.uploadToken} staged={staged} onClose={() => setStaged(null)} />}
    </section>
  );
}

function DownloadCard({ cfg }: { cfg: BackupConfig }) {
  const b = t.mailcrm.settings.backup;
  const toast = useMcToast();
  const id = useId();
  const [mode, setMode] = useState<"oneoff" | "saved" | "none">(cfg.encryptionConfigured ? "saved" : "oneoff");
  const [pw, setPw] = useState("");
  const [pw2, setPw2] = useState("");
  const [hint, setHint] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const effective = mode === "saved" && !cfg.encryptionConfigured ? "oneoff" : mode;

  async function download() {
    setError(null);
    if (effective === "oneoff") {
      if (pw.trim().length < 8) return setError(b.passwordShort);
      if (pw !== pw2) return setError(b.passwordMismatch);
    }
    if (effective !== "saved" && tooLong(hint)) return setError(b.hintLong);
    setBusy(true);
    try {
      const body =
        effective === "saved"
          ? { useSavedEncryption: true }
          : effective === "oneoff"
            ? { encrypt: true, password: pw, hint: hint.trim() }
            : { encrypt: false, hint: hint.trim() };
      const { blob, filename } = await mcDownload("settings/backup/download", body);
      saveBlob(blob, filename ?? "mailcrm-backup.mcbk");
      setPw("");
      setPw2("");
      toast.ok(b.downloaded);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mc-feature-card mc-block">
      <h4 className="mc-subhead">{b.downloadTitle}</h4>
      <p className="hint">{b.downloadIntro}</p>
      <div className="chip-row" role="radiogroup" aria-label={b.downloadTitle}>
        <label className="mc-check">
          <input type="radio" name={`${id}-mode`} checked={effective === "oneoff"} onChange={() => setMode("oneoff")} />
          {b.encOneOff}
        </label>
        {cfg.encryptionConfigured && (
          <label className="mc-check">
            <input type="radio" name={`${id}-mode`} checked={effective === "saved"} onChange={() => setMode("saved")} />
            {b.encSaved}
          </label>
        )}
        <label className="mc-check">
          <input type="radio" name={`${id}-mode`} checked={effective === "none"} onChange={() => setMode("none")} />
          {b.encNone}
        </label>
      </div>
      {effective === "oneoff" && (
        <div className="grid">
          <div className="field">
            <label htmlFor={`${id}-pw`}>{b.password}</label>
            <input id={`${id}-pw`} type="password" autoComplete="new-password" value={pw} onChange={(e) => setPw(e.target.value)} />
            <div className="hint">{b.passwordHelp}</div>
          </div>
          <div className="field">
            <label htmlFor={`${id}-pw2`}>{b.passwordAgain}</label>
            <input id={`${id}-pw2`} type="password" autoComplete="new-password" value={pw2} onChange={(e) => setPw2(e.target.value)} />
          </div>
        </div>
      )}
      {effective !== "saved" && (
        <div className="field">
          <label htmlFor={`${id}-hint`}>{b.hint}</label>
          <input id={`${id}-hint`} value={hint} maxLength={HINT_MAX} onChange={(e) => setHint(e.target.value)} />
          <div className="hint">{b.hintHelp}</div>
        </div>
      )}
      {effective === "none" && <div className="alert warn">{b.plainWarning}</div>}
      {error && (
        <div className="alert err" role="alert">
          {error}
        </div>
      )}
      <div className="actions">
        <Button type="button" className="btn-primary btn-small" loading={busy} onClick={download}>
          {busy ? b.downloading : b.download}
        </Button>
      </div>
    </div>
  );
}

function ScheduleCard({ cfg, onSaved, onRan }: { cfg: BackupConfig; onSaved: (c: BackupConfig) => void; onRan: (r: BackupRun) => void }) {
  const b = t.mailcrm.settings.backup;
  const toast = useMcToast();
  const inBrowser = useInBrowser();
  const id = useId();
  const [on, setOn] = useState(cfg.scheduleEnabled);
  const [cron, setCron] = useState(cfg.cron);
  const [keep, setKeep] = useState(cfg.keepCopies);
  const [hook, setHook] = useState(cfg.sendWebhook);
  const [url, setUrl] = useState(cfg.webhookUrl);
  const [auth, setAuth] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [running, setRunning] = useState(false);

  const dirty =
    on !== cfg.scheduleEnabled ||
    cron.trim() !== cfg.cron ||
    keep !== cfg.keepCopies ||
    hook !== cfg.sendWebhook ||
    url.trim() !== cfg.webhookUrl ||
    auth.trim() !== "";
  const hasDestination = cfg.keepCopies || cfg.sendWebhook;

  async function save() {
    setError(null);
    if (on && !FIVE_FIELDS.test(cron.trim())) return setError(b.cronInvalid);
    if (hook && !url.trim()) return setError(b.needUrl);
    if (on && !keep && !hook) return setError(b.needDestination);
    setSaving(true);
    try {
      const next = await mcFetch<BackupConfig>("settings/backup/config", {
        method: "PUT",
        body: { scheduleEnabled: on, cron: cron.trim(), keepCopies: keep, sendWebhook: hook, webhookUrl: url.trim(), webhookAuthHeader: auth.trim() },
      });
      onSaved(next);
      setCron(next.cron);
      setUrl(next.webhookUrl);
      setAuth("");
      toast.ok(b.saved);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setSaving(false);
    }
  }

  async function runNow() {
    setError(null);
    if (!hasDestination) return setError(b.runNeedsDestination);
    setRunning(true);
    try {
      const run = await mcFetch<BackupRun>("settings/backup/run", { method: "POST" });
      onRan(run);
      if (run.ok) toast.ok(b.runDone);
      else toast.err(run.error ? format(b.runError, { error: run.error }) : b.runPartial);
    } catch (e) {
      toast.err(errorMessage(e));
    } finally {
      setRunning(false);
    }
  }

  return (
    <div className="mc-feature-card mc-block">
      <h4 className="mc-subhead">{b.scheduleTitle}</h4>
      <p className="hint">{b.scheduleIntro}</p>
      <label className="mc-check">
        <input type="checkbox" checked={on} onChange={(e) => setOn(e.target.checked)} />
        {b.scheduleOn}
      </label>
      {on && (
        <div className="field">
          <label htmlFor={`${id}-cron`}>{b.cron}</label>
          <input
            id={`${id}-cron`}
            className="mc-mono mc-narrow-input"
            value={cron}
            onChange={(e) => setCron(e.target.value)}
            spellCheck={false}
            autoComplete="off"
          />
          <div className="chip-row mc-backup-presets">
            {PRESETS.map(([k, v]) => (
              <button key={k} type="button" className={`pill-choice ${cron.trim() === v ? "selected" : ""}`} onClick={() => setCron(v)}>
                {b.presets[k]}
              </button>
            ))}
          </div>
          <div className="hint">{format(b.cronHelp, { tz: cfg.timezone })}</div>
          {!dirty && cfg.scheduleEnabled && (
            <div className="hint mc-strong">
              {cfg.nextRunAt ? format(b.nextRun, { when: inBrowser ? dateTime(cfg.nextRunAt) : "…" }) : b.noNextRun}
            </div>
          )}
        </div>
      )}
      <label className="mc-check">
        <input type="checkbox" checked={keep} onChange={(e) => setKeep(e.target.checked)} />
        {format(b.keepCopies, { n: cfg.keepCount })}
      </label>
      <label className="mc-check">
        <input type="checkbox" checked={hook} onChange={(e) => setHook(e.target.checked)} />
        {b.sendWebhook}
      </label>
      {hook && (
        <div className="grid">
          <div className="field">
            <label htmlFor={`${id}-url`}>{b.webhookUrl}</label>
            <input
              id={`${id}-url`}
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder="https://backups.example.com/mailcrm"
              spellCheck={false}
              autoComplete="off"
            />
            <div className="hint">{b.webhookUrlHelp}</div>
          </div>
          <div className="field">
            <label htmlFor={`${id}-auth`}>{b.authHeader}</label>
            <input
              id={`${id}-auth`}
              type="password"
              autoComplete="off"
              value={auth}
              onChange={(e) => setAuth(e.target.value)}
              placeholder={cfg.webhookAuthConfigured ? cfg.webhookAuthMasked : "Bearer …"}
            />
            <div className="hint">{cfg.webhookAuthConfigured ? format(b.authSaved, { masked: cfg.webhookAuthMasked }) : b.authHeaderHelp}</div>
          </div>
        </div>
      )}
      {error && (
        <div className="alert err" role="alert">
          {error}
        </div>
      )}
      <div className="actions">
        <Button type="button" className="btn-primary btn-small" loading={saving} disabled={!dirty} onClick={save}>
          {b.save}
        </Button>
        <Button type="button" className="btn-ghost btn-small" loading={running} disabled={dirty || !hasDestination} onClick={runNow}>
          {running ? b.running : b.runNow}
        </Button>
      </div>
      <LastRun run={cfg.lastRun} />
    </div>
  );
}

function LastRun({ run }: { run: BackupRun | null }) {
  const b = t.mailcrm.settings.backup;
  const inBrowser = useInBrowser();
  if (!run) return <p className="hint mc-block-tight">{b.lastRunNone}</p>;
  return (
    <div className="mc-backup-last" aria-live="polite">
      <div className="mc-strong">{b.lastRun}</div>
      <div className="hint">
        {format(b.lastRunLine, {
          when: inBrowser ? dateTime(run.at) : "…",
          trigger: b.triggers[run.trigger],
          size: sizeLabel(run.sizeBytes),
          encryption: run.encrypted ? b.encryptedTag : b.plainTag,
        })}
      </div>
      <div className="chip-row">
        {run.error && <span className="badge badge-red">{format(b.runError, { error: run.error })}</span>}
        {run.copy && <span className="badge badge-active">{b.copyKept}</span>}
        {run.copyError && <span className="badge badge-red">{format(b.copyFailed, { error: run.copyError })}</span>}
        {run.webhookOk === true && <span className="badge badge-active">{b.webhookOk}</span>}
        {run.webhookOk === false && <span className="badge badge-red">{format(b.webhookFailed, { error: run.webhookError ?? b.none })}</span>}
      </div>
    </div>
  );
}

function EncryptionCard({
  cfg,
  onSaved,
}: {
  cfg: BackupConfig;
  onSaved: (p: Pick<BackupConfig, "encrypt" | "encryptionConfigured" | "hint">) => void;
}) {
  const b = t.mailcrm.settings.backup;
  const toast = useMcToast();
  const id = useId();
  const [on, setOn] = useState(cfg.encrypt);
  const [pw, setPw] = useState("");
  const [pw2, setPw2] = useState("");
  const [hint, setHint] = useState(cfg.hint);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const dirty = on !== cfg.encrypt || pw !== "" || hint.trim() !== cfg.hint;

  async function save() {
    setError(null);
    if (pw && pw.trim().length < 8) return setError(b.passwordShort);
    if (pw !== pw2) return setError(b.passwordMismatch);
    if (on && !pw && !cfg.encryptionConfigured) return setError(b.encNeedPassword);
    if (tooLong(hint)) return setError(b.hintLong);
    setSaving(true);
    try {
      const r = await mcFetch<{ encrypt: boolean; encryptionConfigured: boolean; hint: string }>("settings/backup/encryption", {
        method: "PUT",
        body: { encrypt: on, password: pw, hint: hint.trim() },
      });
      onSaved({ encrypt: r.encrypt, encryptionConfigured: r.encryptionConfigured, hint: r.hint });
      setPw("");
      setPw2("");
      setHint(r.hint);
      toast.ok(b.encSavedToast);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="mc-feature-card mc-block">
      <h4 className="mc-subhead">
        <Icon name="shieldCheck" size={16} /> {b.encTitle}
      </h4>
      <p className="hint">{b.encIntro}</p>
      <label className="mc-check">
        <input type="checkbox" checked={on} onChange={(e) => setOn(e.target.checked)} />
        {b.encOn}
      </label>
      <div className="grid">
        <div className="field">
          <label htmlFor={`${id}-pw`}>{b.password}</label>
          <input
            id={`${id}-pw`}
            type="password"
            autoComplete="new-password"
            value={pw}
            onChange={(e) => setPw(e.target.value)}
            placeholder={cfg.encryptionConfigured ? "••••••••" : ""}
          />
          <div className="hint">{cfg.encryptionConfigured ? b.passwordSaved : b.passwordHelp}</div>
        </div>
        <div className="field">
          <label htmlFor={`${id}-pw2`}>{b.passwordAgain}</label>
          <input id={`${id}-pw2`} type="password" autoComplete="new-password" value={pw2} onChange={(e) => setPw2(e.target.value)} />
        </div>
      </div>
      <div className="field">
        <label htmlFor={`${id}-hint`}>{b.hint}</label>
        <input id={`${id}-hint`} value={hint} maxLength={HINT_MAX} onChange={(e) => setHint(e.target.value)} />
        <div className="hint">{b.hintHelp}</div>
      </div>
      {error && (
        <div className="alert err" role="alert">
          {error}
        </div>
      )}
      <div className="actions">
        <Button type="button" className="btn-primary btn-small" loading={saving} disabled={!dirty} onClick={save}>
          {b.encSave}
        </Button>
      </div>
    </div>
  );
}

function CopiesCard({
  copies,
  keepCount,
  staging,
  onRestore,
  onDeleted,
}: {
  copies: BackupCopy[] | null;
  keepCount: number;
  staging: string | null;
  onRestore: (name: string) => void;
  onDeleted: (name: string) => void;
}) {
  const b = t.mailcrm.settings.backup;
  const toast = useMcToast();
  const inBrowser = useInBrowser();
  const [deleting, setDeleting] = useState<BackupCopy | null>(null);
  const [busy, setBusy] = useState(false);

  async function remove() {
    if (!deleting) return;
    setBusy(true);
    try {
      await mcFetch(`settings/backup/copies/${encodeURIComponent(deleting.name)}`, { method: "DELETE" });
      onDeleted(deleting.name);
      setDeleting(null);
      toast.ok(b.deleted);
    } catch (e) {
      toast.err(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mc-feature-card mc-block">
      <h4 className="mc-subhead">{b.copiesTitle}</h4>
      <p className="hint">{format(b.copiesIntro, { n: keepCount })}</p>
      {copies === null ? (
        <div className="alert info">{b.copiesUnavailable}</div>
      ) : copies.length === 0 ? (
        <p className="empty-note">{b.copiesEmpty}</p>
      ) : (
        <div className="table-wrap">
          <table className="store-table">
            <thead>
              <tr>
                <th>{b.cols.made}</th>
                <th>{b.cols.file}</th>
                <th>{b.cols.size}</th>
                <th>
                  <span className="mc-visually-hidden">{b.cols.actions}</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {copies.map((c) => (
                <tr key={c.name}>
                  <td className="mc-nowrap">{c.createdAt ? (inBrowser ? dateTime(c.createdAt) : "…") : b.none}</td>
                  <td className="mc-mono">{c.name}</td>
                  <td className="mc-nowrap">{sizeLabel(c.sizeBytes)}</td>
                  <td className="mc-nowrap mc-backup-actions">
                    <a className="btn-link" href={mcUrl(`settings/backup/copies/${encodeURIComponent(c.name)}`)} download={c.name}>
                      {b.downloadCopy}
                    </a>
                    <Button type="button" className="btn-link" loading={staging === c.name} disabled={staging !== null} onClick={() => onRestore(c.name)}>
                      {b.restoreCopy}
                    </Button>
                    <button type="button" className="mc-danger-link" onClick={() => setDeleting(c)}>
                      {b.deleteCopy}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {deleting && (
        <McConfirm
          title={b.deleteTitle}
          body={format(b.deleteBody, { name: deleting.name })}
          confirmLabel={b.deleteCopy}
          danger
          busy={busy}
          onConfirm={remove}
          onCancel={() => setDeleting(null)}
        />
      )}
    </div>
  );
}

function RestoreCard({ onStaged }: { onStaged: (s: RestoreStaged) => void }) {
  const b = t.mailcrm.settings.backup;
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function chosen(file: File | undefined) {
    if (!file) return;
    setError(null);
    setBusy(true);
    try {
      onStaged(await mcUploadFile<RestoreStaged>("settings/backup/restore/metadata", file));
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
      if (input.current) input.current.value = "";
    }
  }

  return (
    <div className="mc-feature-card mc-block">
      <h4 className="mc-subhead">
        <Icon name="rotateCcw" size={16} /> {b.restoreTitle}
      </h4>
      <p className="hint">{b.restoreIntro}</p>
      <input
        ref={input}
        type="file"
        accept=".mcbk,application/octet-stream"
        hidden
        onChange={(e) => void chosen(e.target.files?.[0])}
      />
      {error && (
        <div className="alert err" role="alert">
          {error}
        </div>
      )}
      <div className="actions">
        <Button type="button" className="btn-ghost btn-small" loading={busy} onClick={() => input.current?.click()}>
          {busy ? b.uploading : b.chooseFile}
        </Button>
      </div>
    </div>
  );
}

function SummaryTable({ backup, current }: { backup: BackupSummary; current: BackupSummary }) {
  const b = t.mailcrm.settings.backup;
  const inBrowser = useInBrowser();
  const n = (v: number | undefined) => (typeof v === "number" ? v.toLocaleString() : b.none);
  return (
    <div className="table-wrap">
      <table className="store-table mc-backup-summary">
        <thead>
          <tr>
            <th>{b.colWhat}</th>
            <th>{b.colBackup}</th>
            <th>{b.colNow}</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>{b.rows.backedUpAt}</td>
            <td className="mc-nowrap">{backup.backedUpAt ? (inBrowser ? dateTime(backup.backedUpAt) : "…") : b.none}</td>
            <td>{b.none}</td>
          </tr>
          <tr>
            <td>{b.rows.version}</td>
            <td>{backup.appVersion ?? b.none}</td>
            <td>{current.appVersion ?? b.none}</td>
          </tr>
          {COUNT_ROWS.map((k) => (
            <tr key={k}>
              <td>{b.rows[k]}</td>
              <td>{n(backup.counts?.[k])}</td>
              <td>{n(current.counts?.[k])}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function RestoreModal({ staged, onClose }: { staged: RestoreStaged; onClose: () => void }) {
  const b = t.mailcrm.settings.backup;
  const toast = useMcToast();
  const id = useId();
  const [pw, setPw] = useState("");
  const [checked, setChecked] = useState<RestoreChecked | null>(null);
  const [agree, setAgree] = useState(false);
  const [busy, setBusy] = useState<"check" | "restore" | "done" | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function check() {
    setError(null);
    setBusy("check");
    try {
      setChecked(await mcFetch<RestoreChecked>("settings/backup/restore/preview", { method: "POST", body: { uploadToken: staged.uploadToken, password: pw } }));
      setPw("");
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  }

  async function restore() {
    if (!checked) return;
    setError(null);
    setBusy("restore");
    try {
      await mcFetch("settings/backup/restore/execute", { method: "POST", body: { restoreToken: checked.restoreToken } });
      setBusy("done");
      toast.ok(b.restored);
      // Every page's data changed underneath it (Quickly reloads the app after a restore too).
      setTimeout(() => window.location.reload(), 1200);
    } catch (e) {
      setError(errorMessage(e));
      setBusy(null);
    }
  }

  const summary = checked?.backup ?? staged.backup;
  const current = checked?.current ?? staged.current;
  const rows = checked ? checked.tables.reduce((s, x) => s + x.rows, 0) : 0;

  return (
    <McModal
      title={b.modalTitle}
      size="lg"
      onClose={onClose}
      busy={busy !== null}
      footer={
        <>
          <button type="button" className="btn-ghost btn-small" onClick={onClose} disabled={busy !== null}>
            {t.mailcrm.common.cancel}
          </button>
          {checked ? (
            <Button type="button" className="btn-danger btn-small" loading={busy === "restore" || busy === "done"} disabled={!agree} onClick={restore}>
              {busy === "restore" ? b.restoring : b.restoreNow}
            </Button>
          ) : (
            <Button
              type="button"
              className="btn-primary btn-small"
              loading={busy === "check"}
              disabled={staged.passwordRequired && !pw.trim()}
              onClick={check}
            >
              {busy === "check" ? b.checking : b.check}
            </Button>
          )}
        </>
      }
    >
      <div className="alert warn">{b.restoreIntro}</div>
      <h4 className="mc-subhead">{b.summary}</h4>
      <SummaryTable backup={summary} current={current} />
      {summary.mailboxEmails && summary.mailboxEmails.length > 0 && (
        <p className="hint">{format(b.mailboxesInBackup, { list: summary.mailboxEmails.join(", ") })}</p>
      )}
      {!checked &&
        (staged.passwordRequired ? (
          <>
            <p className="hint">{b.encryptedNote}</p>
            {staged.hint && <p className="hint mc-strong">{format(b.hintShown, { hint: staged.hint })}</p>}
            <div className="field">
              <label htmlFor={`${id}-pw`}>{b.restorePassword}</label>
              <input
                id={`${id}-pw`}
                type="password"
                autoComplete="off"
                autoFocus
                value={pw}
                onChange={(e) => setPw(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && pw.trim() && busy === null) void check();
                }}
              />
            </div>
          </>
        ) : (
          <p className="hint">{b.plainNote}</p>
        ))}
      {checked && (
        <>
          <div className="alert ok" role="status">
            {format(b.checked, { tables: checked.tables.length, rows: rows.toLocaleString() })}
          </div>
          <p className="hint">{b.expires}</p>
          <label className="mc-check">
            <input type="checkbox" checked={agree} onChange={(e) => setAgree(e.target.checked)} disabled={busy !== null} />
            {b.understand}
          </label>
        </>
      )}
      {error && (
        <div className="alert err" role="alert">
          {error}
        </div>
      )}
    </McModal>
  );
}
