"use client";

import { useId, useState, type ReactNode } from "react";
import { t, format, plural } from "@/i18n";
import { Icon } from "@/components/icons";
import Button from "@/components/ui/Button";
import { mcFetch, errorMessage } from "./mc-api";
import { useMcToast } from "./McToast";
import { dateTime, useInBrowser } from "./hooks";
import type { CustomVerificationResult, VerificationProvider, VerificationSettings } from "./types";

/** The wizard tests at most this many of the owner's own addresses (Quickly's 10). */
const MAX_TEST_EMAILS = 10;
const PROBE_DEFAULT = "test@gmail.com";

const parseValues = (s: string) =>
  s
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);
/** As the backend compares them: trimmed, any case, each once, in any order. */
const valueSet = (list: string[]) => [...new Set(list.map((x) => x.trim().toLowerCase()).filter(Boolean))].sort();

interface Form {
  provider: VerificationProvider;
  apiKey: string;
  url: string;
  method: "GET" | "POST";
  field: string;
  good: string;
  bad: string;
}

/** What a passed test vouches for (the backend's fingerprint, field for field). A blank key = the saved one. */
function credentialKey(f: Form): string {
  return f.provider === "mailtester"
    ? JSON.stringify(["mailtester", f.apiKey.trim()])
    : JSON.stringify(["custom", f.url.trim(), f.method, f.field.trim(), valueSet(parseValues(f.good)), valueSet(parseValues(f.bad))]);
}

function formOf(v: VerificationSettings): Form {
  return {
    provider: v.provider,
    apiKey: "",
    url: v.customUrl,
    method: v.customMethod,
    field: v.customFieldPath,
    good: v.customValidValues.join(", "),
    bad: v.customInvalidValues.join(", "),
  };
}

/** "Put {code} where…": the template with `code` set as code. */
function withCode(template: string, code: string): ReactNode {
  const [before, after = ""] = template.split("{code}");
  return (
    <>
      {before}
      <code>{code}</code>
      {after}
    </>
  );
}

/**
 * Settings → Features → Email verification: Mailtester Ninja with a key, or the owner's own API
 * set up in five steps (Quickly's EmailVerificationSettings). As with AI, it can be switched on only
 * once its settings passed a test, before or after saving. Switching on or off saves at once.
 *
 * Fix: Quickly counted any run of the custom test as passed. Here a run counts only when some
 * address got a Good or a Bad answer, so a mapping that matches nothing can't be switched on.
 */
export default function VerificationSection({ initial }: { initial: VerificationSettings }) {
  const v = t.mailcrm.settings.verification;
  const toast = useMcToast();
  const inBrowser = useInBrowser();
  const uid = useId();
  const [saved, setSaved] = useState(initial);
  const [form, setForm] = useState<Form>(() => formOf(initial));
  const [open, setOpen] = useState(!(initial.enabled && initial.connectionTested && !initial.lastError));
  const [passedKey, setPassedKey] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  // Mailtester's test.
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; text: string } | null>(null);
  // The wizard.
  const [probeEmail, setProbeEmail] = useState("");
  const [probing, setProbing] = useState(false);
  const [probe, setProbe] = useState<{ email: string; response: unknown; message: string } | null>(null);
  const [extra, setExtra] = useState("");
  const [running, setRunning] = useState(false);
  const [results, setResults] = useState<CustomVerificationResult[] | null>(null);

  const custom = form.provider === "custom";
  const key = credentialKey(form);
  const savedKey = credentialKey(formOf(saved));
  const tested = (key === savedKey && saved.connectionTested) || key === passedKey;
  const savedForm = formOf(saved);
  const dirty = (Object.keys(form) as (keyof Form)[]).some((k) => form[k] !== savedForm[k]);
  const extraList = extra
    .split(/[\n,]+/)
    .map((x) => x.trim())
    .filter(Boolean);

  function patch(p: Partial<Form>) {
    setForm((f) => ({ ...f, ...p }));
    setTestResult(null);
  }

  function body(enabled: boolean) {
    return {
      enabled,
      provider: form.provider,
      // A key typed for Mailtester is sent only with Mailtester picked.
      apiKey: !custom && form.apiKey.trim() ? form.apiKey.trim() : undefined,
      customUrl: form.url.trim(),
      customMethod: form.method,
      customFieldPath: form.field.trim(),
      customValidValues: parseValues(form.good),
      customInvalidValues: parseValues(form.bad),
    };
  }

  async function save(enabled: boolean, done: string) {
    setSaving(true);
    try {
      const r = await mcFetch<{ ok: true } & VerificationSettings>("settings/email-verification", { method: "POST", body: body(enabled) });
      setSaved(r);
      setForm(formOf(r));
      setResults(null);
      toast.ok(done);
    } catch (e) {
      toast.err(errorMessage(e));
    } finally {
      setSaving(false);
    }
  }

  function toggle(next: boolean) {
    if (next && !tested) {
      toast.err(custom ? v.customNeedsTest : v.enableNeedsTest);
      return;
    }
    void save(next, next ? v.enabledToast : v.disabledToast);
  }

  async function testMailtester() {
    const at = key;
    setTesting(true);
    setTestResult(null);
    try {
      const r = await mcFetch<{ ok: boolean; status: string; message: string; connectionTested: boolean }>("settings/email-verification/test", {
        method: "POST",
        body: { apiKey: form.apiKey.trim() || undefined },
      });
      setSaved((x) => ({ ...x, connectionTested: r.connectionTested }));
      if (r.ok) {
        setPassedKey(at);
        const status = (t.mailcrm.verifyStatus as Record<string, string>)[r.status] ?? r.status;
        setTestResult({ ok: true, text: `${format(v.testOk, { status })}${r.message ? ` (${r.message})` : ""}` });
      } else {
        setTestResult({ ok: false, text: format(v.testFail, { error: r.message || r.status }) });
      }
    } catch (e) {
      setTestResult({ ok: false, text: format(v.testFail, { error: errorMessage(e) }) });
    } finally {
      setTesting(false);
    }
  }

  const urlOk = form.url.includes("{email}");
  function needUrl(): boolean {
    if (urlOk) return false;
    toast.err(format(v.needUrl, { token: "{email}" }));
    return true;
  }

  async function runProbe() {
    if (needUrl()) return;
    const email = probeEmail.trim() || PROBE_DEFAULT;
    setProbing(true);
    setProbe(null);
    try {
      const r = await mcFetch<{ ok: boolean; results: CustomVerificationResult[] }>("settings/email-verification/test-custom", {
        method: "POST",
        body: { url: form.url.trim(), method: form.method, fieldPath: "", validValues: [], invalidValues: [], testEmails: [email] },
      });
      const first = r.results[0];
      if (first) setProbe({ email: first.email, response: first.rawResponse, message: first.rawResponse === null ? first.message : "" });
    } catch (e) {
      toast.err(errorMessage(e));
    } finally {
      setProbing(false);
    }
  }

  async function runTest() {
    if (needUrl()) return;
    const at = key;
    setRunning(true);
    setResults(null);
    try {
      const r = await mcFetch<{ ok: boolean; results: CustomVerificationResult[]; connectionTested: boolean }>("settings/email-verification/test-custom", {
        method: "POST",
        body: {
          url: form.url.trim(),
          method: form.method,
          fieldPath: form.field.trim(),
          validValues: parseValues(form.good),
          invalidValues: parseValues(form.bad),
          testEmails: extraList.slice(0, MAX_TEST_EMAILS),
        },
      });
      setResults(r.results);
      setSaved((x) => ({ ...x, connectionTested: r.connectionTested }));
      if (r.ok) {
        setPassedKey(at);
        toast.ok(plural(r.results.length, v.testedOne, v.tested));
      } else {
        toast.warn(v.noVerdict);
      }
    } catch (e) {
      toast.err(errorMessage(e));
    } finally {
      setRunning(false);
    }
  }

  const bodyId = `${uid}-body`;
  const decided = results?.some((r) => r.status === "valid" || r.status === "invalid") ?? false;

  return (
    <section className="section" id="verification">
      <h3 className="mc-section-title">{v.title}</h3>
      <p className="hint">{v.intro}</p>
      <div className="mc-feature-card">
        <div className="mc-feature-head">
          <button type="button" className="mc-feature-toggle" aria-expanded={open} aria-controls={bodyId} onClick={() => setOpen((x) => !x)}>
            <Icon name={open ? "chevronDown" : "chevronRight"} size={16} />
            <span className="mc-feature-name">{v.title}</span>
            <span className={`badge ${saved.enabled ? "badge-active" : "badge-inactive"}`}>{saved.enabled ? v.on : v.off}</span>
          </button>
          <label className="mc-check">
            <input type="checkbox" checked={saved.enabled} disabled={saving} onChange={(e) => toggle(e.target.checked)} />
            {v.enable}
          </label>
        </div>

        <div id={bodyId} className="mc-feature-body" hidden={!open}>
          <p className="hint">{v.blockingNote}</p>
          {saved.lastError && (
            <div className="alert err">{format(v.lastError, { when: inBrowser ? dateTime(saved.lastErrorAt) : "…", error: saved.lastError })}</div>
          )}

          <div className="field mc-narrow-field">
            <label htmlFor={`${uid}-provider`}>{v.service}</label>
            <select
              id={`${uid}-provider`}
              value={form.provider}
              onChange={(e) => {
                patch({ provider: e.target.value as VerificationProvider });
                setResults(null);
                setProbe(null);
              }}
            >
              {saved.providers.map((p) => (
                <option key={p.value} value={p.value}>
                  {p.label}
                </option>
              ))}
            </select>
          </div>

          {!custom && (
            <div className="field mc-narrow-field">
              <label htmlFor={`${uid}-key`}>{v.apiKey}</label>
              <input
                id={`${uid}-key`}
                type="password"
                autoComplete="new-password"
                value={form.apiKey}
                onChange={(e) => patch({ apiKey: e.target.value })}
                placeholder={saved.apiKeySet ? saved.apiKeyMasked : v.keyPlaceholder}
                spellCheck={false}
              />
              {saved.apiKeySet && !form.apiKey && <div className="hint">{format(v.currentKey, { masked: saved.apiKeyMasked })}</div>}
            </div>
          )}

          {custom && (
            <div className="mc-wizard">
              <div className="mc-wizard-step">
                <StepLabel n={1} title={v.step1} />
                <p className="hint">{withCode(v.step1Hint, "{email}")}</p>
                <div className="mc-toolbar">
                  <input
                    className="mc-grow mc-mono"
                    aria-label={v.step1}
                    value={form.url}
                    onChange={(e) => {
                      patch({ url: e.target.value });
                      setProbe(null);
                      setResults(null);
                    }}
                    placeholder={v.urlPlaceholder}
                    spellCheck={false}
                    autoComplete="off"
                  />
                  <select aria-label={v.method} value={form.method} onChange={(e) => patch({ method: e.target.value as Form["method"] })}>
                    <option value="GET">GET</option>
                    <option value="POST">POST</option>
                  </select>
                </div>
                <p className="hint">{v.urlRule}</p>
              </div>

              <div className="mc-wizard-step">
                <StepLabel n={2} title={v.step2} />
                <p className="hint">{v.step2Hint}</p>
                <div className="mc-toolbar">
                  <input
                    type="email"
                    className="mc-probe"
                    aria-label={v.probeAddress}
                    value={probeEmail}
                    onChange={(e) => setProbeEmail(e.target.value)}
                    placeholder={PROBE_DEFAULT}
                    autoComplete="off"
                  />
                  <Button type="button" className="btn-ghost btn-small" loading={probing} disabled={!form.url.trim()} onClick={() => void runProbe()}>
                    {probing ? v.previewing : v.preview}
                  </Button>
                </div>
                {probe && (
                  <div className="mc-block-tight">
                    <p className="hint">{format(v.responseFor, { email: probe.email })}</p>
                    {probe.message ? <p className="mc-err-text">{probe.message}</p> : <pre className="mc-pre">{JSON.stringify(probe.response, null, 2)}</pre>}
                  </div>
                )}
              </div>

              <div className="mc-wizard-step">
                <StepLabel n={3} title={v.step3} />
                <p className="hint">{withCode(v.step3Hint, "data.status")}</p>
                <input
                  className="mc-mono mc-narrow-input"
                  aria-label={v.step3}
                  value={form.field}
                  onChange={(e) => patch({ field: e.target.value })}
                  placeholder={v.fieldPlaceholder}
                  spellCheck={false}
                  autoComplete="off"
                />
              </div>

              <div className="mc-wizard-step">
                <StepLabel n={4} title={v.step4} />
                <p className="hint">{v.step4Hint}</p>
                <div className="grid">
                  <div className="field">
                    <label htmlFor={`${uid}-good`} className="mc-good-text">
                      ✓ {v.good}
                    </label>
                    <input id={`${uid}-good`} value={form.good} onChange={(e) => patch({ good: e.target.value })} placeholder={v.goodPlaceholder} />
                  </div>
                  <div className="field">
                    <label htmlFor={`${uid}-bad`} className="mc-err-text">
                      ✗ {v.bad}
                    </label>
                    <input id={`${uid}-bad`} value={form.bad} onChange={(e) => patch({ bad: e.target.value })} placeholder={v.badPlaceholder} />
                  </div>
                </div>
              </div>

              <div className="mc-wizard-step">
                <StepLabel n={5} title={v.step5} />
                <p className="hint">{format(v.step5Hint, { n: MAX_TEST_EMAILS })}</p>
                <textarea
                  className="mc-mono"
                  rows={3}
                  aria-label={v.extraLabel}
                  value={extra}
                  onChange={(e) => setExtra(e.target.value)}
                  placeholder={format(v.extraPlaceholder, { n: MAX_TEST_EMAILS })}
                  spellCheck={false}
                />
                {extraList.length > MAX_TEST_EMAILS && <p className="mc-warn-text">{format(v.tooMany, { n: MAX_TEST_EMAILS })}</p>}
                <div className="actions">
                  <Button type="button" className="btn-ghost btn-small" loading={running} disabled={!form.url.trim()} onClick={() => void runTest()}>
                    {running ? v.runningTest : v.runTest}
                  </Button>
                </div>
              </div>

              {results && <ResultsTable results={results} decided={decided} />}
            </div>
          )}

          {dirty && <p className="mc-warn-text">{v.unsaved}</p>}
          <div className="actions">
            <Button type="button" className="btn-primary btn-small" loading={saving} disabled={!dirty} onClick={() => void save(saved.enabled, v.saved)}>
              {t.mailcrm.common.save}
            </Button>
            {!custom && (
              <Button type="button" className={`btn-ghost btn-small ${tested ? "mc-tested" : ""}`} loading={testing} onClick={() => void testMailtester()}>
                {tested && !testing && <Icon name="check" size={14} />} {testing ? v.testing : tested ? v.connectionTested : v.test}
              </Button>
            )}
            {!tested && <span className="hint mc-warn-text">{v.testFirst}</span>}
          </div>
          {testResult && <div className={`alert ${testResult.ok ? "ok" : "err"}`}>{testResult.text}</div>}
        </div>
      </div>
    </section>
  );
}

function StepLabel({ n, title }: { n: number; title: string }) {
  return (
    <h4 className="mc-step-label">
      <span className="mc-step-n" aria-hidden="true">
        {n}
      </span>
      {title}
    </h4>
  );
}

const DECISION_CLASS: Record<string, string> = {
  valid: "mc-good-text",
  catch_all: "mc-good-text",
  invalid: "mc-err-text",
  risky: "mc-warn-text",
  unknown: "mc-muted",
};
const DECISION_ICON: Record<string, string> = { valid: "✓", catch_all: "✓", invalid: "✗", risky: "⚠", unknown: "?" };

/** The test run: what the API answered for each address, and whether it would be sent to. */
function ResultsTable({ results, decided }: { results: CustomVerificationResult[]; decided: boolean }) {
  const v = t.mailcrm.settings.verification;
  const cell = (x: unknown) => (x === null || x === undefined ? null : typeof x === "object" ? JSON.stringify(x) : String(x));
  return (
    <div className="mc-wizard-step">
      <p className="mc-subhead">{v.resultsTitle}</p>
      <div className="table-wrap">
        <table className="store-table">
          <thead>
            <tr>
              <th>{v.cols.email}</th>
              <th>{v.cols.source}</th>
              <th>{v.cols.returned}</th>
              <th>{v.cols.decision}</th>
            </tr>
          </thead>
          <tbody>
            {results.map((r, i) => {
              const returned = cell(r.rawFieldValue);
              return (
                <tr key={`${r.email}-${i}`}>
                  <td className="mc-mono">{r.email}</td>
                  <td className="mc-muted">{v.sources[r.source] ?? r.source}</td>
                  <td className="mc-mono">{returned ?? <span className="mc-muted">—</span>}</td>
                  <td className={`mc-nowrap ${DECISION_CLASS[r.status] ?? "mc-muted"}`} title={r.message || undefined}>
                    {DECISION_ICON[r.status] ?? ""} {(v.decisions as Record<string, string>)[r.status] ?? r.status}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {results.some((r) => r.status === "unknown") && <p className="mc-warn-text">⚠ {v.unknownWarn}</p>}
      {decided ? <p className="hint">{v.happy}</p> : <p className="mc-warn-text">{v.noVerdict}</p>}
    </div>
  );
}
