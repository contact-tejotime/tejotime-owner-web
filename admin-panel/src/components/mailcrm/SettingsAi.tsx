"use client";

import { useEffect, useId, useState } from "react";
import { t, format, plural } from "@/i18n";
import { Icon } from "@/components/icons";
import Button from "@/components/ui/Button";
import { mcFetch, errorMessage } from "./mc-api";
import { useMcToast } from "./McToast";
import { dateTime, useInBrowser } from "./hooks";
import type { AiFeature, AiModel, AiProviderInfo } from "./types";

/** At most this many models are listed at once; typing narrows them (Quickly's 50). */
const MAX_OPTIONS = 50;
/** A typed key is used for the model list once typing pauses. */
const KEY_PAUSE_MS = 600;

/**
 * Settings → Features → AI: one card per AI feature (for now, the reply classifier), each with its
 * own provider, key and model. The models load as soon as there is a provider and a key.
 */
export default function AiSection({ features, providers }: { features: AiFeature[]; providers: AiProviderInfo[] }) {
  const a = t.mailcrm.settings.ai;
  return (
    <section className="section" id="ai">
      <h3 className="mc-section-title">{a.title}</h3>
      <p className="hint">{a.intro}</p>
      <div className="mc-feature-list">
        {features.map((f) => (
          <AiFeatureCard key={f.id} initial={f} providers={providers} />
        ))}
      </div>
    </section>
  );
}

type Credentials = { provider: string; model: string; apiKey: string; endpoint: string };

/** What "Test connection" vouches for: these exact settings (a blank key = the saved one). */
const credentialKey = (c: Credentials) => JSON.stringify([c.provider, c.model.trim(), c.apiKey.trim(), c.endpoint.trim()]);

/**
 * One feature. As in Quickly:
 * - It can be switched on only once its settings passed "Test connection". The test can come
 *   before or after saving.
 * - Switching on or off saves at once; other changes wait for Save.
 *
 * Fix: a saved key is used only with the provider it was saved for. Picking another provider asks
 * for that provider's key, and Quickly's backend would have sent the old one to the new provider.
 */
function AiFeatureCard({ initial, providers }: { initial: AiFeature; providers: AiProviderInfo[] }) {
  const a = t.mailcrm.settings.ai;
  const toast = useMcToast();
  const inBrowser = useInBrowser();
  const uid = useId();
  const [saved, setSaved] = useState(initial);
  const [provider, setProvider] = useState(initial.provider);
  const [model, setModel] = useState(initial.model);
  const [endpoint, setEndpoint] = useState(initial.endpoint);
  const [apiKey, setApiKey] = useState("");
  // Open when it needs attention; a working feature starts folded, as in Quickly.
  const [open, setOpen] = useState(!(initial.enabled && initial.connectionTested && !initial.lastError));
  const [passedKey, setPassedKey] = useState<string | null>(null);
  const [testError, setTestError] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);

  const info = providers.find((p) => p.value === provider) ?? null;
  const savedInfo = providers.find((p) => p.value === saved.provider) ?? null;
  // The saved key counts only for the provider it was saved with.
  const savedKeyUsable = saved.apiKeySet && provider === saved.provider;
  const hasKey = apiKey.trim() !== "" || savedKeyUsable;

  const current: Credentials = { provider, model, apiKey, endpoint };
  const key = credentialKey(current);
  const savedKey = credentialKey({ provider: saved.provider, model: saved.model, apiKey: "", endpoint: saved.endpoint });
  const tested = (key === savedKey && saved.connectionTested) || key === passedKey;
  const dirty = provider !== saved.provider || model.trim() !== saved.model || endpoint.trim() !== saved.endpoint || apiKey.trim() !== "";

  // ---- The model list ----

  const listKey = info?.listsModels && hasKey ? JSON.stringify([provider, apiKey.trim(), endpoint.trim()]) : null;
  const [models, setModels] = useState<{ key: string; list: AiModel[]; error: string } | null>(null);
  // The list for exactly the current provider and key; anything else is still loading.
  const loaded = listKey !== null && models?.key === listKey ? models : null;
  const modelsLoading = listKey !== null && !loaded;
  useEffect(() => {
    if (!listKey) return;
    const [p, typed, ep] = JSON.parse(listKey) as [string, string, string];
    let gone = false;
    const timer = window.setTimeout(
      () => {
        mcFetch<{ models: AiModel[]; error?: string }>(`settings/ai/providers/${encodeURIComponent(p)}/models`, {
          method: "POST",
          body: { apiKey: typed || undefined, endpoint: ep || undefined, featureId: initial.id },
        })
          .then((r) => {
            if (!gone) setModels({ key: listKey, list: r.models ?? [], error: r.error ?? "" });
          })
          .catch((e) => {
            if (!gone) setModels({ key: listKey, list: [], error: errorMessage(e) });
          });
      },
      typed ? KEY_PAUSE_MS : 0,
    );
    return () => {
      gone = true;
      window.clearTimeout(timer);
    };
  }, [listKey, initial.id]);
  const modelList = loaded?.list ?? [];

  // ---- Actions ----

  function pickProvider(value: string) {
    if (value === provider) return;
    setProvider(value);
    // A model or endpoint belongs to its provider: go back to the saved ones only for the saved provider.
    setModel(value === saved.provider ? saved.model : "");
    setEndpoint(value === saved.provider ? saved.endpoint : "");
    setTestError(null);
  }

  async function test() {
    const missing = [!provider && a.fieldProvider, !model.trim() && a.fieldModel, !hasKey && a.fieldKey].filter(Boolean);
    if (missing.length) {
      toast.err(format(a.missing, { fields: missing.join(", ") }));
      return;
    }
    const at = key;
    setTesting(true);
    setTestError(null);
    try {
      const r = await mcFetch<{ ok: boolean; error?: string; connectionTested: boolean }>(`settings/ai/${initial.id}/verify`, {
        method: "POST",
        body: { provider, model: model.trim(), apiKey: apiKey.trim() || undefined, endpoint: endpoint.trim() || undefined },
      });
      setSaved((x) => ({ ...x, connectionTested: r.connectionTested, ...(r.ok ? { lastError: "", lastErrorAt: null } : {}) }));
      if (r.ok) {
        setPassedKey(at);
        toast.ok(a.verified);
      } else {
        setTestError(r.error ?? "");
        toast.err(format(a.verifyFailed, { error: r.error ?? "" }));
      }
    } catch (e) {
      setTestError(errorMessage(e));
      toast.err(errorMessage(e));
    } finally {
      setTesting(false);
    }
  }

  async function save(enabled: boolean, done: string) {
    setSaving(true);
    try {
      const r = await mcFetch<{ ok: true; feature: AiFeature }>(`settings/ai/${initial.id}`, {
        method: "POST",
        body: { enabled, provider, model: model.trim(), apiKey: apiKey.trim() || undefined, endpoint: endpoint.trim() || undefined },
      });
      setSaved(r.feature);
      setProvider(r.feature.provider);
      setModel(r.feature.model);
      setEndpoint(r.feature.endpoint);
      setApiKey("");
      toast.ok(done);
    } catch (e) {
      toast.err(errorMessage(e));
    } finally {
      setSaving(false);
    }
  }

  function toggle(next: boolean) {
    if (next && !tested) {
      toast.err(a.enableNeedsTest);
      return;
    }
    void save(next, format(next ? a.enabledToast : a.disabledToast, { name: saved.label }));
  }

  const bodyId = `${uid}-body`;
  const modelHint = info && (!info.listsModels || (loaded !== null && loaded.list.length === 0 && !loaded.error));

  return (
    <div className="mc-feature-card">
      <div className="mc-feature-head">
        <button type="button" className="mc-feature-toggle" aria-expanded={open} aria-controls={bodyId} onClick={() => setOpen((x) => !x)}>
          <Icon name={open ? "chevronDown" : "chevronRight"} size={16} />
          <span className="mc-feature-name">{saved.label}</span>
          <span className={`badge ${saved.enabled ? "badge-active" : "badge-inactive"}`}>{saved.enabled ? a.on : a.off}</span>
        </button>
        <label className="mc-check">
          <input type="checkbox" checked={saved.enabled} disabled={saving} onChange={(e) => toggle(e.target.checked)} />
          {a.enable}
        </label>
      </div>

      <div id={bodyId} className="mc-feature-body" hidden={!open}>
        <p className="hint">{saved.description}</p>
        {saved.lastError && (
          <div className="alert err">{format(a.lastError, { when: inBrowser ? dateTime(saved.lastErrorAt) : "…", error: saved.lastError })}</div>
        )}

        <div className="field">
          <label htmlFor={`${uid}-provider`}>{a.provider}</label>
          <Combobox
            id={`${uid}-provider`}
            value={info?.label ?? provider}
            options={providers.map((p) => ({ value: p.value, label: p.label, hint: p.value }))}
            selected={provider}
            placeholder={a.providerSearch}
            empty={a.noProvider}
            onPick={pickProvider}
          />
        </div>

        <div className="field">
          <label htmlFor={`${uid}-key`}>{a.apiKey}</label>
          <input
            id={`${uid}-key`}
            type="password"
            autoComplete="new-password"
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
            placeholder={savedKeyUsable ? format(a.keySaved, { masked: saved.apiKeyMasked }) : a.keyPlaceholder}
            spellCheck={false}
          />
          {saved.apiKeySet && !savedKeyUsable && provider && (
            <div className="hint mc-warn-text">{format(a.keyOther, { provider: savedInfo?.label ?? saved.provider })}</div>
          )}
          {listKey && (
            <div className="hint" aria-live="polite">
              {modelsLoading ? (
                a.modelsLoading
              ) : loaded?.error ? (
                <span className="mc-warn-text">{loaded.error}</span>
              ) : modelList.length > 0 ? (
                <span className="mc-good-text">{plural(modelList.length, a.modelsLoadedOne, a.modelsLoaded)}</span>
              ) : null}
            </div>
          )}
        </div>

        {info?.extra && (
          <div className="field">
            <label htmlFor={`${uid}-extra`}>{info.extra.label}</label>
            <input
              id={`${uid}-extra`}
              value={endpoint}
              onChange={(e) => setEndpoint(e.target.value)}
              placeholder={info.extra.placeholder}
              spellCheck={false}
              autoComplete="off"
            />
            <div className="hint">{info.extra.kind === "endpoint" ? a.endpointHint : a.regionHint}</div>
          </div>
        )}

        <div className="field">
          <label htmlFor={`${uid}-model`}>{a.model}</label>
          <Combobox
            id={`${uid}-model`}
            value={model}
            options={modelList.map((m) => ({ value: m.id, label: m.id }))}
            selected={model}
            placeholder={modelsLoading ? a.modelsLoadingPlaceholder : a.modelPlaceholder}
            empty={a.noModel}
            free
            onType={setModel}
            onPick={setModel}
          />
          {modelHint && <div className="hint">{format(a.modelHint, { example: info?.modelHint ?? a.modelExample })}</div>}
        </div>

        {dirty && <p className="mc-warn-text">{a.unsaved}</p>}
        <div className="actions">
          <Button type="button" className={`btn-ghost btn-small ${tested ? "mc-tested" : ""}`} loading={testing} onClick={() => void test()}>
            {tested && !testing && <Icon name="check" size={14} />} {testing ? a.testing : tested ? a.tested : a.test}
          </Button>
          <Button type="button" className="btn-primary btn-small" loading={saving} disabled={!dirty} onClick={() => void save(saved.enabled, a.saved)}>
            {t.mailcrm.common.save}
          </Button>
          {!tested && <span className="hint mc-warn-text">{a.testFirst}</span>}
        </div>
        {testError && <p className="mc-err-text">✗ {testError}</p>}
      </div>
    </div>
  );
}

interface Option {
  value: string;
  label: string;
  hint?: string;
}

/**
 * A search box over a list, in the style of the Analytics campaign picker. The focus stays in the
 * box, the arrow keys move through the list and Enter picks.
 * - Plain: typing only filters, and the box shows the picked option's label again on leaving it.
 * - `free`: what is typed is the value itself, and the list offers matches to pick from.
 */
function Combobox({
  id,
  value,
  options,
  selected,
  placeholder,
  empty,
  free = false,
  onPick,
  onType,
}: {
  id: string;
  value: string;
  options: Option[];
  selected: string;
  placeholder: string;
  empty: string;
  free?: boolean;
  onPick: (value: string) => void;
  onType?: (text: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const q = query.trim().toLowerCase();
  const rows = (q ? options.filter((o) => o.value.toLowerCase().includes(q) || o.label.toLowerCase().includes(q)) : options).slice(0, MAX_OPTIONS);
  const current = rows.length ? Math.min(active, rows.length - 1) : -1;
  // A free box with nothing to offer shows no list at all.
  const showList = open && (rows.length > 0 || !free);
  const optionId = (i: number) => `${id}-opt-${i}`;

  function pick(o: Option) {
    onPick(o.value);
    setOpen(false);
    setQuery("");
    setActive(0);
  }

  return (
    <div className="mc-picker-box">
      <input
        id={id}
        type="text"
        role="combobox"
        aria-expanded={showList}
        aria-controls={`${id}-list`}
        aria-autocomplete="list"
        aria-activedescendant={showList && current >= 0 ? optionId(current) : undefined}
        value={free ? value : open ? query : value}
        placeholder={placeholder}
        autoComplete="off"
        spellCheck={false}
        onFocus={() => {
          setOpen(true);
          setQuery("");
          setActive(0);
        }}
        onBlur={() => setOpen(false)}
        onChange={(e) => {
          setQuery(e.target.value);
          setActive(0);
          setOpen(true);
          if (free) onType?.(e.target.value);
        }}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            if (open) {
              e.preventDefault();
              e.stopPropagation();
              setOpen(false);
            }
          } else if (e.key === "ArrowDown") {
            e.preventDefault();
            setOpen(true);
            setActive(Math.min(current + 1, rows.length - 1));
          } else if (e.key === "ArrowUp") {
            e.preventDefault();
            setActive(Math.max(current - 1, 0));
          } else if (e.key === "Enter" && showList && current >= 0) {
            e.preventDefault();
            pick(rows[current]);
          }
        }}
      />
      {showList && (
        <ul id={`${id}-list`} className="mc-picker-list" role="listbox">
          {rows.length === 0 ? (
            <li className="mc-muted" role="presentation">
              {empty}
            </li>
          ) : (
            rows.map((o, i) => (
              <li
                key={o.value}
                id={optionId(i)}
                role="option"
                aria-selected={i === current}
                className={`${i === current ? "is-active" : ""} ${o.value === selected ? "is-picked" : ""}`}
                // Before the input's blur closes the list.
                onMouseDown={(e) => e.preventDefault()}
                onMouseEnter={() => setActive(i)}
                onClick={() => pick(o)}
              >
                <span>{o.label}</span>
                {o.hint && o.hint !== o.label && <code className="mc-muted">{o.hint}</code>}
              </li>
            ))
          )}
        </ul>
      )}
    </div>
  );
}
