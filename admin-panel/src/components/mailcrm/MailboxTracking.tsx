"use client";

import { useEffect, useRef, useState, type Dispatch, type KeyboardEvent, type ReactNode, type SetStateAction } from "react";
import { t, format } from "@/i18n";
import Button from "@/components/ui/Button";
import { Icon } from "@/components/icons";
import McConfirm from "./McConfirm";
import { mcFetch, errorMessage } from "./mc-api";
import { useMcToast } from "./McToast";
import type { Mailbox, ServerInfo, TrackingMode, VerifyDomainResult } from "./types";

const tr = () => t.mailcrm.mailboxes.trackingOptions;
/** Verify tries the hostname this many times, this far apart, while its certificate is issued. */
const VERIFY_TRIES = 5;
const VERIFY_GAP_MS = 8_000;

/** The tracking part of the mailbox form, kept by the form so Save can check it. */
export interface TrackingValue {
  mode: TrackingMode;
  /** The DNS-setup hostname as typed. */
  domain: string;
  /** The hostname (cleaned) that last passed Verify, or null. */
  verifiedDomain: string | null;
}

/** The hostname the backend stores for what was typed (mailboxes.service normaliseTrackingDomain). */
export function cleanHost(raw: string): string {
  let d = raw.trim().toLowerCase();
  for (const p of ["https://", "http://"]) if (d.startsWith(p)) d = d.slice(p.length);
  return (d.split(/[/?#]/, 1)[0] ?? "").replace(/\.+$/, "");
}

/** DNS setup is offered unless the server turns it off (MAILCRM_TRACKING_CNAME_UI). */
const dnsOffered = (info: ServerInfo | null) => info?.customTrackingCnameUiEnabled ?? true;

/** The option a saved mailbox is on. A saved hostname on a server without DNS setup shows as the app address, with a notice. */
export function trackingFrom(mailbox: Mailbox, info: ServerInfo | null): TrackingValue {
  const mode: TrackingMode = mailbox.beaconConnected ? "beacon" : mailbox.trackingDomain && dnsOffered(info) ? "dns" : "app";
  return { mode, domain: mailbox.trackingDomain ?? "", verifiedDomain: null };
}

/** Why the form cannot be saved yet, or null: a new DNS hostname has to pass Verify first. */
export function trackingSaveProblem(value: TrackingValue, savedDomain: string): string | null {
  const host = cleanHost(value.domain);
  if (value.mode !== "dns" || !host || host === cleanHost(savedDomain)) return null;
  return value.verifiedDomain === host ? null : tr().needVerify;
}

function hostOf(url: string | undefined): string {
  if (!url) return "";
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

type Check = { phase: "idle" } | { phase: "running"; message: string } | { phase: "failed"; error: string };

/** Enter in one of these fields acts on that field (or does nothing), never submitting the whole form. */
function enterPressed(e: KeyboardEvent<HTMLInputElement>): boolean {
  if (e.key !== "Enter") return false;
  e.preventDefault();
  return true;
}

/**
 * Where the mailbox's open, click and unsubscribe links point:
 * - the app's own address (nothing to set up)
 * - a Beacon relay (a tracking server of the owner's, on their own hostname, that reports events back)
 * - DNS setup (the owner's hostname as a CNAME to this API, checked over HTTPS before saving)
 * Another mailbox's relay or hostname can be reused. Connecting and disconnecting a Beacon apply
 * at once; a hostname is saved with the rest of the form.
 */
export default function MailboxTracking({
  mailbox,
  mailboxes,
  info,
  value,
  onChange,
  onConnection,
  disabled = false,
}: {
  mailbox: Mailbox;
  /** Every mailbox, for reusing a tracker one already has. */
  mailboxes: Mailbox[];
  /** settings/server-info; null when it did not load. */
  info: ServerInfo | null;
  value: TrackingValue;
  onChange: Dispatch<SetStateAction<TrackingValue>>;
  /** A Beacon was connected or disconnected: the mailbox as it is saved now. */
  onConnection: (mailbox: Mailbox) => void;
  disabled?: boolean;
}) {
  const toast = useMcToast();
  const [setupUrl, setSetupUrl] = useState("");
  /** "connect", "disconnect", or the id of the mailbox whose relay is being taken. */
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [askDisconnect, setAskDisconnect] = useState(false);
  const [check, setCheck] = useState<Check>({ phase: "idle" });
  const [reuseOpen, setReuseOpen] = useState(false);
  const [reuseQuery, setReuseQuery] = useState("");
  const [pendingCount, setPendingCount] = useState<number | null>(null);
  /** Bumped to stop a verify in progress: a new hostname, another option, or leaving the form. */
  const verifyRun = useRef(0);

  useEffect(() => {
    const runs = verifyRun;
    return () => {
      runs.current++;
    };
  }, []);

  const connected = mailbox.beaconConnected;
  const devMode = info?.mode === "development";
  const { id } = mailbox;
  // Development only: how many links a full resync would send the relay.
  useEffect(() => {
    if (!devMode || !connected) return;
    let live = true;
    mcFetch<{ count: number }>(`mailboxes/${id}/beacon/pending-registration-count`)
      .then((r) => live && setPendingCount(r.count))
      .catch(() => live && setPendingCount(null));
    return () => {
      live = false;
    };
  }, [devMode, connected, id]);

  const dns = dnsOffered(info);
  const mode: TrackingMode = connected ? "beacon" : value.mode;
  const host = cleanHost(value.domain);
  const verified = host !== "" && value.verifiedDomain === host;
  const running = check.phase === "running";
  const locked = disabled || busy !== null;
  const legacy = !dns && !connected && host !== "";

  function stopVerify() {
    verifyRun.current++;
    setCheck({ phase: "idle" });
  }

  function choose(next: TrackingMode) {
    if (next === mode) return;
    if (connected) {
      setError(tr().blockedByBeacon);
      return;
    }
    stopVerify();
    setError("");
    onChange((v) => (next === "dns" ? { ...v, mode: next } : { mode: next, domain: "", verifiedDomain: null }));
  }

  async function verify(raw: string) {
    const domain = cleanHost(raw);
    if (!domain) return;
    const run = ++verifyRun.current;
    const live = () => verifyRun.current === run;
    setError("");
    setCheck({ phase: "running", message: tr().registering });
    try {
      // So a proxy issuing certificates on demand (tls-ask) accepts the name before it is saved.
      await mcFetch("settings/register-tracking-domain-pending", { method: "POST", body: { domain } });
    } catch (e) {
      if (live()) setCheck({ phase: "failed", error: errorMessage(e) });
      return;
    }
    let last = "";
    for (let i = 1; i <= VERIFY_TRIES; i++) {
      if (!live()) return;
      setCheck({ phase: "running", message: i === 1 ? tr().waitingCert : format(tr().waitingCertTry, { n: i, max: VERIFY_TRIES }) });
      try {
        const r = await mcFetch<VerifyDomainResult>("settings/verify-tracking-domain", { query: { domain } });
        if (!live()) return;
        if (r.ok) {
          setCheck({ phase: "idle" });
          onChange((v) => (cleanHost(v.domain) === domain ? { ...v, verifiedDomain: domain } : v));
          return;
        }
        last = r.error;
      } catch (e) {
        if (!live()) return;
        last = errorMessage(e);
      }
      if (i < VERIFY_TRIES) await new Promise((done) => setTimeout(done, VERIFY_GAP_MS));
    }
    if (live()) setCheck({ phase: "failed", error: last ? `${tr().verifyTimeout} ${last}` : tr().verifyTimeout });
  }

  async function connect() {
    const url = setupUrl.trim();
    if (!/[?&]token=[^&\s]+/.test(url)) {
      setError(tr().needSetupUrl);
      return;
    }
    setBusy("connect");
    setError("");
    try {
      const m = await mcFetch<Mailbox>(`mailboxes/${id}/beacon/connect`, { method: "POST", body: { setupUrl: url } });
      stopVerify();
      setSetupUrl("");
      onConnection(m);
      toast.ok(tr().connected);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  }

  async function connectFrom(source: Mailbox) {
    setBusy(source.id);
    setError("");
    try {
      const m = await mcFetch<Mailbox>(`mailboxes/${id}/beacon/connect-from`, { method: "POST", body: { sourceMailboxId: source.id } });
      stopVerify();
      setReuseOpen(false);
      onConnection(m);
      toast.ok(format(tr().connectedFrom, { email: source.email }));
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  }

  async function disconnect() {
    setBusy("disconnect");
    setError("");
    try {
      const m = await mcFetch<Mailbox>(`mailboxes/${id}/beacon/disconnect`, { method: "POST" });
      onConnection(m);
      toast.ok(tr().disconnected);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setAskDisconnect(false);
      setBusy(null);
    }
  }

  function takeHostnameOf(source: Mailbox) {
    const domain = source.trackingDomain;
    if (!domain) return;
    setError("");
    setReuseOpen(false);
    onChange({ mode: "dns", domain, verifiedDomain: null });
    void verify(domain);
  }

  // Mailboxes whose tracker this one can take: a connected relay, or (with DNS setup on) a hostname.
  const candidates = mailboxes.filter(
    (m) => m.id !== id && ((m.beaconConnected && !!m.beaconBaseUrl) || (dns && !m.beaconConnected && !!m.trackingDomain)),
  );
  const q = reuseQuery.trim().toLowerCase();
  const shown = q
    ? candidates.filter((m) => [m.email, m.displayName, m.beaconBaseUrl, m.trackingDomain].some((s) => s?.toLowerCase().includes(q)))
    : candidates;
  const canConnect = mode === "beacon" && !connected && setupUrl.trim() !== "" && !locked;
  const canVerify = mode === "dns" && host !== "" && !running && !locked;

  return (
    <section className="mc-block" aria-labelledby="mc-track-title">
      <h4 className="mc-subhead" id="mc-track-title">
        {tr().title}
      </h4>
      {error && (
        <div className="alert err" role="alert">
          {error}
        </div>
      )}
      {legacy && (
        <div className="alert warn mc-track-legacy">
          <span>{format(tr().legacy, { domain: host })}</span>
          <button
            type="button"
            className="btn-ghost btn-small"
            onClick={() => onChange((v) => ({ ...v, domain: "", verifiedDomain: null }))}
            disabled={locked}
          >
            {tr().legacyClear}
          </button>
        </div>
      )}

      {!connected && (
        <div className="mc-reuse">
          <button
            type="button"
            className="btn-ghost btn-small"
            aria-expanded={reuseOpen}
            aria-controls="mc-track-reuse"
            onClick={() => setReuseOpen((o) => !o)}
            disabled={locked}
          >
            <Icon name={reuseOpen ? "chevronDown" : "chevronRight"} size={14} /> {tr().reuseToggle}
            {candidates.length > 0 && <span className="badge badge-inactive mc-gap-left">{format(tr().reuseAvailable, { n: candidates.length })}</span>}
          </button>
          {reuseOpen && (
            <div id="mc-track-reuse" className="mc-reuse-panel">
              {candidates.length === 0 ? (
                <p className="hint">{tr().reuseNone}</p>
              ) : (
                <>
                  {candidates.length > 3 && (
                    <input
                      type="search"
                      value={reuseQuery}
                      onChange={(e) => setReuseQuery(e.target.value)}
                      onKeyDown={enterPressed}
                      placeholder={tr().reuseSearch}
                      aria-label={tr().reuseSearch}
                      spellCheck={false}
                    />
                  )}
                  {shown.length === 0 ? (
                    <p className="hint">{format(tr().reuseNoMatch, { n: candidates.length })}</p>
                  ) : (
                    <ul className="mc-reuse-list">
                      {shown.map((m) => {
                        const beacon = m.beaconConnected;
                        return (
                          <li key={m.id} className="mc-reuse-item">
                            <span className={`badge ${beacon ? "badge-active" : "badge-inactive"}`}>{beacon ? tr().kindBeacon : tr().kindDns}</span>
                            <span className="mc-reuse-what">
                              <b>{m.email}</b>
                              <span className="mc-mono">{beacon ? m.beaconBaseUrl : m.trackingDomain}</span>
                            </span>
                            {beacon ? (
                              <Button
                                type="button"
                                className="btn-ghost btn-small"
                                loading={busy === m.id}
                                disabled={locked}
                                onClick={() => void connectFrom(m)}
                              >
                                {busy === m.id ? tr().connecting : tr().reuseConnect}
                              </Button>
                            ) : (
                              <button type="button" className="btn-ghost btn-small" disabled={locked} onClick={() => takeHostnameOf(m)}>
                                {tr().reuseUse}
                              </button>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </>
              )}
            </div>
          )}
        </div>
      )}

      <div className="mc-choice-list" role="radiogroup" aria-labelledby="mc-track-title">
        <TrackingOption value="app" mode={mode} label={tr().app} hint={tr().appHint} onChoose={choose} disabled={locked}>
          <p className="hint">{format(tr().appInfo, { host: hostOf(info?.trackingBaseUrl) || hostOf(info?.baseUrl) })}</p>
        </TrackingOption>

        <TrackingOption value="beacon" mode={mode} label={tr().beacon} hint={tr().beaconHint} onChoose={choose} disabled={locked}>
          {connected ? (
            <>
              <div className="mc-track-row">
                <span className="mc-good-text mc-track-status">
                  <Icon name="checkCircle" size={14} /> {format(tr().beaconConnected, { url: mailbox.beaconBaseUrl ?? "" })}
                </span>
                <button type="button" className="btn-ghost btn-small" onClick={() => setAskDisconnect(true)} disabled={locked}>
                  {tr().disconnect}
                </button>
              </div>
              {devMode && pendingCount !== null && <p className="hint">{format(tr().devCount, { n: pendingCount })}</p>}
            </>
          ) : (
            <div className="mc-track-row">
              <label className="mc-visually-hidden" htmlFor="mc-track-setup">
                {tr().setupUrl}
              </label>
              <input
                id="mc-track-setup"
                inputMode="url"
                value={setupUrl}
                onChange={(e) => setSetupUrl(e.target.value)}
                onKeyDown={(e) => {
                  if (enterPressed(e) && canConnect) void connect();
                }}
                placeholder={tr().setupPlaceholder}
                spellCheck={false}
                autoComplete="off"
                disabled={locked}
              />
              <Button type="button" className="btn-primary btn-small" loading={busy === "connect"} disabled={!canConnect} onClick={() => void connect()}>
                {tr().connect}
              </Button>
            </div>
          )}
          <details className="mc-track-info">
            <summary>{tr().showInfo}</summary>
            <p>{tr().beaconInfo1}</p>
            <p>{tr().beaconInfo2}</p>
          </details>
        </TrackingOption>

        {dns && (
          <TrackingOption value="dns" mode={mode} label={tr().dns} hint={tr().dnsHint} onChoose={choose} disabled={locked}>
            <div className="mc-track-row">
              <label className="mc-visually-hidden" htmlFor="mc-track-domain">
                {tr().dnsLabel}
              </label>
              <input
                id="mc-track-domain"
                value={value.domain}
                onChange={(e) => {
                  stopVerify();
                  onChange((v) => ({ ...v, domain: e.target.value }));
                }}
                onKeyDown={(e) => {
                  if (enterPressed(e) && canVerify) void verify(value.domain);
                }}
                placeholder={tr().dnsPlaceholder}
                spellCheck={false}
                autoComplete="off"
                disabled={locked}
              />
              <Button type="button" className="btn-ghost btn-small" loading={running} disabled={!canVerify} onClick={() => void verify(value.domain)}>
                {running ? tr().verifying : tr().verify}
              </Button>
            </div>
            <div className="mc-track-status" aria-live="polite">
              {check.phase === "running" && <span className="hint">{check.message}</span>}
              {check.phase === "failed" && (
                <span className="mc-err-text">
                  <Icon name="xCircle" size={14} /> {check.error}
                </span>
              )}
              {check.phase === "idle" && verified && (
                <span className="mc-good-text">
                  <Icon name="checkCircle" size={14} /> {tr().verified}
                </span>
              )}
            </div>
            <details className="mc-track-info">
              <summary>{tr().showInfo}</summary>
              <p>{tr().dnsInfo1}</p>
              <code className="mc-code-block mc-mono">{`${host || tr().dnsPlaceholder} CNAME ${info?.cnameTarget || "…"}.`}</code>
              {info?.tlsAskUrl && <p>{format(tr().dnsInfo2, { url: info.tlsAskUrl })}</p>}
              <p>{tr().dnsInfo3}</p>
            </details>
          </TrackingOption>
        )}
      </div>

      {askDisconnect && (
        <McConfirm
          title={tr().disconnectTitle}
          body={format(dns ? tr().disconnectBody : tr().disconnectBodyNoDns, { email: mailbox.email })}
          confirmLabel={tr().disconnect}
          danger
          busy={busy === "disconnect"}
          onConfirm={() => void disconnect()}
          onCancel={() => setAskDisconnect(false)}
        />
      )}
    </section>
  );
}

/** One option: its radio, name and a line on what it is; the chosen option's controls open under it, in the same box. */
function TrackingOption({
  value,
  mode,
  label,
  hint,
  onChoose,
  disabled,
  children,
}: {
  value: TrackingMode;
  mode: TrackingMode;
  label: string;
  hint: string;
  onChoose: (mode: TrackingMode) => void;
  disabled: boolean;
  children: ReactNode;
}) {
  const selected = value === mode;
  return (
    <div className={`mc-choice mc-track-option${selected ? " selected" : ""}`}>
      <label className="mc-track-head">
        <input type="radio" name="mc-track-mode" checked={selected} onChange={() => onChoose(value)} disabled={disabled} />
        <span>
          <b>{label}</b>
          <span className="hint">{hint}</span>
        </span>
      </label>
      {selected && <div className="mc-track-body">{children}</div>}
    </div>
  );
}
