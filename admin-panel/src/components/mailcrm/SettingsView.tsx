"use client";

import { Fragment, useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { t, format } from "@/i18n";
import Button from "@/components/ui/Button";
import { mcFetch, errorMessage, McError } from "./mc-api";
import { useMcToast } from "./McToast";
import McConfirm from "./McConfirm";
import { dateTime, useInBrowser } from "./hooks";
import ApiKeysSection from "./SettingsApiKeys";
import MailboxesManager from "./MailboxesManager";
import type { ApiKey, ApiKeyArea, AuditReport, Mailbox, PreSendHookSettings, QueueEngine, ScheduleStatus, ServerInfo } from "./types";

type Strategy = ScheduleStatus["strategy"];

/**
 * The Settings tabs. The URL's hash names the open one (#mailbox…). Mailbox is first and opens by
 * default: it was MailCRM's own Mailboxes page until the owner moved it here (2026-12-11). The Dev
 * and Features tabs went the same day (owner): an old #dev or #features link opens Mailbox.
 */
const TABS = ["mailbox", "general", "setup", "integrating"] as const;
type Tab = (typeof TABS)[number];
const isTab = (x: string): x is Tab => (TABS as readonly string[]).includes(x);

/** A tab change made here, which (unlike the browser's own) fires no hashchange. */
const TAB_CHANGED = "mailcrm:settings-tab";

function subscribeHash(onChange: () => void): () => void {
  window.addEventListener("hashchange", onChange);
  window.addEventListener(TAB_CHANGED, onChange);
  return () => {
    window.removeEventListener("hashchange", onChange);
    window.removeEventListener(TAB_CHANGED, onChange);
  };
}
function readHash(): string {
  try {
    return decodeURIComponent(window.location.hash.slice(1));
  } catch {
    return "";
  }
}
const noHash = () => "";

/** Open a tab: the hash changes in place, without a new history entry (as in Quickly). */
function showTab(tab: Tab, query = window.location.search) {
  window.history.replaceState(null, "", `${window.location.pathname}${query}#${tab}`);
  window.dispatchEvent(new Event(TAB_CHANGED));
}

interface Section {
  id: string;
  tab: Tab;
  label: string;
  node: ReactNode;
}

/**
 * MailCRM → Settings, in Quickly's tabs plus Mailbox:
 * - Mailbox: the Zoho mailbox's details, limits, warm-up, tracking, tests and Diagnose.
 * - General: the scheduling strategy, the queue engine, about.
 * - Setup: how often the Unibox reads mail.
 * - Integrating: API keys, the pre-send hook.
 *
 * Left out on purpose (owner, 2026-12-11): Webhooks, MCP, Known IPs, Backups (with their encryption)
 * and the Dev tab (test mode, the time offset); later that day the whole Features tab (the AI reply
 * classifier, the notification-email card and email verification). Their API is unchanged and
 * unused by the panel; the known-IP heartbeat still runs (McTabs), and the test-mode banner turns
 * test mode off.
 *
 * A link can open a section: `?section=<id>` (Health's "Fix it") or an old `#<id>` opens its tab,
 * scrolls to it and leaves only the tab in the URL. Fix: Quickly's "On this page" listed sections
 * that weren't shown; here it lists only the open tab's sections, and marks the one in view.
 * Every tab stays mounted (hidden when not open), so a half-filled form survives a tab switch.
 */
export default function SettingsView({
  status,
  hasLeads,
  hook,
  engine,
  unibox,
  apiKeys,
  about,
  mailboxes,
  section,
}: {
  status: ScheduleStatus;
  hasLeads: boolean;
  hook: PreSendHookSettings | null;
  engine: QueueEngine | null;
  unibox: { syncIntervalMinutes: number } | null;
  /** The keys, the areas a key can reach, and the API's address for the examples (null: not loaded). */
  apiKeys: { list: ApiKey[]; areas: ApiKeyArea[]; apiBaseUrl: string | null } | null;
  about: { version: string; mode: "production" | "development" } | null;
  /**
   * The mailboxes (null when the read failed), the server details for the Edit form's tracking
   * options (null when they did not load), and ?mailbox= from Health and notifications.
   */
  mailboxes: { list: Mailbox[]; serverInfo: ServerInfo | null; open: string | null } | null;
  /** ?section= (Health's "Fix it" links): the section to open. */
  section: string | null;
}) {
  const s = t.mailcrm.settings;
  const unavailable = (id: string, title: string, text: string): ReactNode => (
    <section className="section" id={id}>
      <h3 className="mc-section-title">{title}</h3>
      <div className="alert err">{text}</div>
    </section>
  );

  const sections: Section[] = [
    {
      id: "mailbox",
      tab: "mailbox",
      label: s.mailbox.title,
      // Keyed by ?mailbox=, so following a second link from Health or Notifications selects that mailbox.
      node: mailboxes ? (
        <MailboxesManager key={mailboxes.open ?? ""} initial={mailboxes.list} open={mailboxes.open} serverInfo={mailboxes.serverInfo} />
      ) : (
        unavailable("mailbox", s.mailbox.title, s.mailbox.unavailable)
      ),
    },
    { id: "strategy", tab: "general", label: s.strategy.title, node: <StrategySection initial={status.strategy} hasLeads={hasLeads} /> },
    ...(engine ? [{ id: "queue-engine", tab: "general" as const, label: s.engine.title, node: <EngineSection initial={engine} /> }] : []),
    { id: "about", tab: "general", label: s.about.title, node: <AboutSection about={about} /> },
    ...(unibox ? [{ id: "unibox", tab: "setup" as const, label: s.unibox.title, node: <UniboxSection initial={unibox.syncIntervalMinutes} /> }] : []),
    {
      id: "api-keys",
      tab: "integrating",
      label: s.apiKeys.title,
      node: apiKeys ? (
        <ApiKeysSection initial={apiKeys.list} areas={apiKeys.areas} apiBaseUrl={apiKeys.apiBaseUrl} />
      ) : (
        unavailable("api-keys", s.apiKeys.title, s.apiKeys.unavailable)
      ),
    },
    {
      id: "pre-send-hook",
      tab: "integrating",
      label: s.hook.title,
      node: hook ? <HookSection initial={hook} /> : unavailable("pre-send-hook", s.hook.title, s.hook.unavailable),
    },
  ];

  const hash = useSyncExternalStore(subscribeHash, readHash, noHash);
  // A deep link: ?section=, else a hash that names a section rather than a tab.
  const target = section ?? (hash && !isTab(hash) ? hash : null);
  const targetTab = target ? sections.find((x) => x.id === target)?.tab : undefined;
  const tab: Tab = isTab(hash) ? hash : (targetTab ?? "mailbox");
  const shown = sections.filter((x) => x.tab === tab);

  // Open the target's tab, drop ?section= so a later tab switch isn't pulled back, then scroll.
  useEffect(() => {
    if (!target) return;
    showTab(targetTab ?? "mailbox", "");
    if (!targetTab) return;
    const timer = window.setTimeout(() => document.getElementById(target)?.scrollIntoView({ behavior: "smooth", block: "start" }), 60);
    return () => window.clearTimeout(timer);
  }, [target, targetTab]);

  const ids = shown.map((x) => x.id).join(" ");
  const active = useSectionInView(ids);

  return (
    <>
      <nav className="tab-nav mc-subtabs" aria-label={s.tabs.label}>
        {TABS.map((x) => (
          <button
            key={x}
            type="button"
            className={`tab-link ${tab === x ? "active" : ""}`}
            aria-current={tab === x ? "page" : undefined}
            onClick={() => {
              showTab(x);
              window.scrollTo({ top: 0 });
            }}
          >
            {s.tabs[x]}
          </button>
        ))}
      </nav>
      <div className="mc-settings">
        <nav className="mc-toc" aria-label={s.onThisPage}>
          <span className="hint">{s.onThisPage}</span>
          {shown.map((x) => (
            <button
              key={x.id}
              type="button"
              className={active === x.id ? "is-active" : undefined}
              aria-current={active === x.id ? "location" : undefined}
              onClick={() => document.getElementById(x.id)?.scrollIntoView({ behavior: "smooth", block: "start" })}
            >
              {x.label}
            </button>
          ))}
        </nav>
        <div className="mc-settings-body">
          {TABS.map((x) => (
            <div key={x} hidden={x !== tab}>
              {sections
                .filter((y) => y.tab === x)
                .map((y) => (
                  <Fragment key={y.id}>{y.node}</Fragment>
                ))}
            </div>
          ))}
        </div>
      </div>
    </>
  );
}

/**
 * The section being read: the last one whose top has scrolled near the top of the window, or the
 * last of all once the page is scrolled to the bottom. `ids` is space-separated, in page order.
 */
function useSectionInView(ids: string): string | null {
  const [active, setActive] = useState<string | null>(null);
  useEffect(() => {
    const list = ids ? ids.split(" ") : [];
    let frame = 0;
    const update = () => {
      frame = 0;
      let current = list[0] ?? null;
      for (const id of list) {
        const el = document.getElementById(id);
        if (el && el.getBoundingClientRect().top <= 120) current = id;
      }
      const bottom = window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 4;
      if (bottom && list.length) current = list[list.length - 1];
      setActive(current);
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };
    schedule();
    window.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule);
    return () => {
      if (frame) cancelAnimationFrame(frame);
      window.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
    };
  }, [ids]);
  return active;
}

/** How often the Unibox reads the mailboxes over IMAP (Quickly's Settings → Setup → Gmail sync interval). */
function UniboxSection({ initial }: { initial: number }) {
  const s = t.mailcrm.settings.unibox;
  const toast = useMcToast();
  const [saved, setSaved] = useState(initial);
  const [value, setValue] = useState(String(initial));
  const [saving, setSaving] = useState(false);
  const n = Number(value);
  const valid = value.trim() !== "" && Number.isInteger(n) && n >= 1 && n <= 60;

  async function save() {
    setSaving(true);
    try {
      const r = await mcFetch<{ syncIntervalMinutes: number }>("settings/unibox", { method: "PUT", body: { syncIntervalMinutes: n } });
      setSaved(r.syncIntervalMinutes);
      setValue(String(r.syncIntervalMinutes));
      toast.ok(format(s.saved, { n: r.syncIntervalMinutes }));
    } catch (e) {
      toast.err(errorMessage(e));
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="section" id="unibox">
      <h3 className="mc-section-title">{s.title}</h3>
      <p className="hint">{s.intro}</p>
      <div className="mc-toolbar">
        <div className="field mc-narrow">
          <label htmlFor="mc-unibox-interval">{s.interval}</label>
          <input id="mc-unibox-interval" type="number" min={1} max={60} step={1} value={value} onChange={(e) => setValue(e.target.value)} aria-invalid={!valid} />
        </div>
        <Button type="button" className="btn-primary btn-small" loading={saving} disabled={!valid || n === saved} onClick={() => void save()}>
          {t.mailcrm.common.save}
        </Button>
      </div>
      {!valid && <p className="mc-err-text">{s.invalid}</p>}
    </section>
  );
}

function StrategySection({ initial, hasLeads }: { initial: Strategy; hasLeads: boolean }) {
  const s = t.mailcrm.settings;
  const toast = useMcToast();
  const [saved, setSaved] = useState(initial);
  const [value, setValue] = useState(initial);
  const [asking, setAsking] = useState(false);
  const [saving, setSaving] = useState(false);

  async function save() {
    setSaving(true);
    try {
      await mcFetch("settings/scheduling-strategy", { method: "POST", body: { schedulingStrategy: value } });
      setSaved(value);
      setAsking(false);
      toast.ok(format(s.strategy.saved, { name: s.strategies[value].label }));
    } catch (e) {
      toast.err(errorMessage(e));
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="section" id="strategy">
      <h3 className="mc-section-title">{s.strategy.title}</h3>
      <p className="hint">{s.strategy.intro}</p>
      <div className="mc-choice-list">
        {(["priority", "round_robin"] as const).map((x) => (
          <label key={x} className={`mc-choice ${value === x ? "selected" : ""}`}>
            <input type="radio" name="mc-strategy" checked={value === x} onChange={() => setValue(x)} />
            <span>
              <b>{s.strategies[x].label}</b>
              <span className="hint">{s.strategies[x].hint}</span>
            </span>
          </label>
        ))}
      </div>
      <div className="actions">
        <Button
          type="button"
          className="btn-primary btn-small"
          loading={saving}
          disabled={value === saved}
          onClick={() => (hasLeads ? setAsking(true) : void save())}
        >
          {t.mailcrm.common.save}
        </Button>
      </div>
      {asking && (
        <McConfirm
          title={s.strategy.confirmTitle}
          body={s.strategy.confirmBody}
          confirmLabel={s.strategy.confirm}
          busy={saving}
          onConfirm={() => void save()}
          onCancel={() => setAsking(false)}
        />
      )}
    </section>
  );
}

/** Settings → General → About (Quickly's About, without its update check): the version and mode. */
function AboutSection({ about }: { about: { version: string; mode: "production" | "development" } | null }) {
  const a = t.mailcrm.settings.about;
  return (
    <section className="section" id="about">
      <h3 className="mc-section-title">{a.title}</h3>
      <p className="hint">{a.intro}</p>
      {about ? (
        <dl className="mc-kv mc-about-kv">
          <dt>{a.version}</dt>
          <dd className="mc-mono">{about.version}</dd>
          <dt>{a.mode}</dt>
          <dd>{t.mailcrm.help.modes[about.mode]}</dd>
        </dl>
      ) : (
        <div className="alert err">{a.unavailable}</div>
      )}
      <p className="hint">{a.docs}</p>
    </section>
  );
}

function HookSection({ initial }: { initial: PreSendHookSettings }) {
  const s = t.mailcrm.settings.hook;
  const toast = useMcToast();
  const [saved, setSaved] = useState(initial);
  const [url, setUrl] = useState(initial.url);
  const [secret, setSecret] = useState("");
  const [clearSecret, setClearSecret] = useState(false);
  const [onError, setOnError] = useState(initial.onError);
  const [scope, setScope] = useState(initial.scope);
  const [fields, setFields] = useState(initial.fields);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const dirty = url !== saved.url || !!secret || clearSecret || onError !== saved.onError || scope !== saved.scope || fields !== saved.fields;

  async function save() {
    setSaving(true);
    setError(null);
    try {
      const next = await mcFetch<PreSendHookSettings>("settings/pre-send-hook", {
        method: "POST",
        body: { url: url.trim(), secret: secret || null, clearSecret, onError, scope, fields },
      });
      setSaved(next);
      setUrl(next.url);
      setSecret("");
      setClearSecret(false);
      toast.ok(next.url ? s.saved : s.off);
    } catch (e) {
      setError(e instanceof McError && e.details?.[0]?.message ? e.details[0].message : errorMessage(e));
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="section" id="pre-send-hook">
      <div className="mc-row-between">
        <h3 className="mc-section-title">{s.title}</h3>
        <span className={`badge ${saved.url ? "badge-active" : "badge-inactive"}`}>{saved.url ? s.active : s.inactive}</span>
      </div>
      <p className="hint">{s.intro}</p>
      {error && <div className="alert err">{error}</div>}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <div className="field">
          <label htmlFor="mc-hook-url">{s.url}</label>
          <input id="mc-hook-url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://crm.example.com/mailcrm/pre-send" spellCheck={false} />
          <div className="hint">{s.urlHint}</div>
        </div>
        <div className="field">
          <label htmlFor="mc-hook-secret">{s.secret}</label>
          <input
            id="mc-hook-secret"
            type="password"
            autoComplete="new-password"
            value={secret}
            onChange={(e) => {
              setSecret(e.target.value);
              if (e.target.value) setClearSecret(false);
            }}
            placeholder={saved.secretSet ? s.secretKeep : s.secretNone}
            disabled={clearSecret}
          />
          <div className="hint">{s.secretHint}</div>
          {saved.secretSet && (
            <label className="mc-check">
              <input type="checkbox" checked={clearSecret} onChange={(e) => setClearSecret(e.target.checked)} />
              {s.clearSecret}
            </label>
          )}
        </div>
        <div className="grid cols-3">
          <div className="field">
            <label htmlFor="mc-hook-onerror">{s.onError}</label>
            <select id="mc-hook-onerror" value={onError} onChange={(e) => setOnError(e.target.value as PreSendHookSettings["onError"])}>
              <option value="allow">{s.onErrors.allow}</option>
              <option value="hold">{s.onErrors.hold}</option>
            </select>
          </div>
          <div className="field">
            <label htmlFor="mc-hook-scope">{s.scope}</label>
            <select id="mc-hook-scope" value={scope} onChange={(e) => setScope(e.target.value as PreSendHookSettings["scope"])}>
              <option value="first">{s.scopes.first}</option>
              <option value="all">{s.scopes.all}</option>
            </select>
          </div>
          <div className="field">
            <label htmlFor="mc-hook-fields">{s.fields}</label>
            <select id="mc-hook-fields" value={fields} onChange={(e) => setFields(e.target.value as PreSendHookSettings["fields"])}>
              <option value="minimal">{s.fieldSets.minimal}</option>
              <option value="contact">{s.fieldSets.contact}</option>
            </select>
          </div>
        </div>
        <details className="mc-block">
          <summary>{s.contract}</summary>
          <pre className="mc-pre">{HOOK_EXAMPLE}</pre>
          <p className="hint">{s.contractHint}</p>
        </details>
        <div className="actions">
          <Button type="submit" className="btn-primary btn-small" loading={saving} disabled={!dirty}>
            {t.mailcrm.common.saveChanges}
          </Button>
        </div>
      </form>
    </section>
  );
}

const HOOK_EXAMPLE = `POST <your URL>
X-MailCRM-Event: pre_send
X-MailCRM-Timestamp: 1767000000
X-MailCRM-Signature: v1=<hex HMAC-SHA256 of "<X-MailCRM-Timestamp>.<body>">

{"event":"pre_send","version":1,"timestamp":"2026-01-01T09:00:00.000Z",
 "lead":{"id":"…","email":"ana@acme.com"},
 "campaign":{"id":"…","name":"Q1 outreach"}}

→ {"decision":"allow"}
→ {"decision":"deny","reason":"Existing customer","reference":"CRM-1"}
→ {"decision":"hold","retry_after_seconds":3600}`;

function EngineSection({ initial }: { initial: QueueEngine }) {
  const s = t.mailcrm.settings.engine;
  const toast = useMcToast();
  const inBrowser = useInBrowser();
  const when = (iso: string | null) => (iso ? (inBrowser ? dateTime(iso) : "…") : t.mailcrm.common.never);
  const [engine, setEngine] = useState(initial);
  const [auditMode, setAuditMode] = useState(initial.auditMode);
  const [saving, setSaving] = useState(false);
  const [auditing, setAuditing] = useState(false);
  const [switchTo, setSwitchTo] = useState<QueueEngine["mode"] | null>(null);
  const [switching, setSwitching] = useState(false);

  async function reload() {
    setEngine(await mcFetch<QueueEngine>("settings/queue-engine"));
  }

  async function saveMode() {
    setSaving(true);
    try {
      await mcFetch("settings/queue-engine", { method: "PUT", body: { auditMode } });
      setEngine((e) => ({ ...e, auditMode }));
      toast.ok(format(s.auditModeSaved, { mode: s.auditModes[auditMode].label }));
    } catch (e) {
      toast.err(errorMessage(e));
    } finally {
      setSaving(false);
    }
  }

  async function runAudit() {
    setAuditing(true);
    try {
      const r = await mcFetch<AuditReport>("settings/queue-engine/audit", { method: "POST" });
      if (r.ok) toast.ok(s.auditOk);
      else toast.warn(format(s.auditFound, { codes: r.codes.map((c) => codeLabel(c)).join(", ") }));
      await reload();
    } catch (e) {
      toast.err(errorMessage(e));
    } finally {
      setAuditing(false);
    }
  }

  async function switchMode() {
    if (!switchTo) return;
    setSwitching(true);
    try {
      await mcFetch("health/queue-mode", { method: "POST", body: { mode: switchTo } });
      toast.ok(format(s.switched, { mode: s.modes[switchTo] }));
      setSwitchTo(null);
      await reload();
    } catch (e) {
      toast.err(errorMessage(e));
    } finally {
      setSwitching(false);
    }
  }

  const other = engine.mode === "v2" ? "legacy" : "v2";
  return (
    <section className="section" id="queue-engine">
      <h3 className="mc-section-title">{s.title}</h3>
      <p className="hint">{s.intro}</p>
      <dl className="mc-kv">
        <dt>{s.planner}</dt>
        <dd>
          {s.modes[engine.mode]} {engine.latched && <span className="badge badge-amber">{s.latched}</span>}
        </dd>
        <dt>{s.lastAudit}</dt>
        <dd>
          {when(engine.lastAuditAt)}
          {engine.lastResult && <span className="mc-muted"> · {s.lastResult[engine.lastResult]}</span>}
        </dd>
        <dt>{s.openIncidents}</dt>
        <dd>{engine.unresolvedIncidents}</dd>
        <dt>{s.repairs}</dt>
        <dd>{engine.repairs}</dd>
        <dt>{s.wins}</dt>
        <dd>{engine.legacyWins}</dd>
      </dl>
      {engine.latched && <div className="alert warn">{s.latchedHint}</div>}

      <h4 className="mc-subhead">{s.auditMode}</h4>
      <div className="mc-choice-list">
        {(["shadow", "repair"] as const).map((x) => (
          <label key={x} className={`mc-choice ${auditMode === x ? "selected" : ""}`}>
            <input type="radio" name="mc-audit-mode" checked={auditMode === x} onChange={() => setAuditMode(x)} />
            <span>
              <b>{s.auditModes[x].label}</b>
              <span className="hint">{s.auditModes[x].hint}</span>
            </span>
          </label>
        ))}
      </div>
      <div className="actions">
        <Button type="button" className="btn-primary btn-small" loading={saving} disabled={auditMode === engine.auditMode} onClick={() => void saveMode()}>
          {t.mailcrm.common.save}
        </Button>
        <Button type="button" className="btn-ghost btn-small" loading={auditing} onClick={() => void runAudit()}>
          {s.runAudit}
        </Button>
        {engine.legacyAvailable && (
          <Button type="button" className="btn-ghost btn-small" onClick={() => setSwitchTo(other)}>
            {other === "v2" ? s.switchToV2 : s.switchToLegacy}
          </Button>
        )}
      </div>

      <h4 className="mc-subhead">{s.incidentsTitle}</h4>
      {engine.incidents.length === 0 ? (
        <p className="hint">{s.noIncidents}</p>
      ) : (
        <ul className="mc-incidents">
          {engine.incidents.map((i) => (
            <li key={i.id}>
              <span className={`badge ${i.severity === "critical" ? "badge-red" : i.severity === "info" ? "badge-blue" : "badge-amber"}`}>
                {s.severity[i.severity]}
              </span>
              <span className={`badge ${i.status === "open" ? "badge-amber" : "badge-inactive"}`}>{s.status[i.status]}</span>
              <span className="mc-incident-text">
                {i.summary.event === "mode_switch" && i.summary.from && i.summary.to
                  ? format(s.modeSwitch, { from: s.modes[i.summary.from], to: s.modes[i.summary.to] })
                  : i.codes.map((c) => `${codeLabel(c)}${i.summary.counts?.[c] ? ` (${i.summary.counts[c]})` : ""}`).join(" · ")}
                {i.summary.trial && (
                  <span className="mc-muted"> · {format(s.trial, { result: i.summary.trial.applied ? s.trialKept : s.trialRejected })}</span>
                )}
              </span>
              <span className="mc-muted mc-nowrap">{when(i.detectedAt)}</span>
            </li>
          ))}
        </ul>
      )}

      {switchTo && (
        <McConfirm
          title={s.switchTitle}
          body={format(s.switchBody, { mode: s.modes[switchTo] })}
          confirmLabel={switchTo === "v2" ? s.switchToV2 : s.switchToLegacy}
          busy={switching}
          onConfirm={() => void switchMode()}
          onCancel={() => setSwitchTo(null)}
        />
      )}
    </section>
  );
}

function codeLabel(code: string): string {
  const codes = t.mailcrm.settings.engine.codes as Record<string, string>;
  return codes[code] ?? code;
}
