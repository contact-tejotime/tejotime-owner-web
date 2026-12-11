"use client";

import { useId, useState } from "react";
import { t, format } from "@/i18n";
import Button from "@/components/ui/Button";
import { Icon } from "@/components/icons";
import { mcFetch, errorMessage } from "./mc-api";
import { useMcToast } from "./McToast";
import McConfirm from "./McConfirm";
import { copyText, dateTime, useInBrowser } from "./hooks";
import type { ApiKey, ApiKeyArea, CreatedApiKey } from "./types";

type Access = "none" | "read" | "write";

/** What the "MCP tools" pick gives: every tool (leads read & write, adding campaign leads). */
const MCP_ACCESS: Record<string, Access> = { leads: "write", campaigns: "write" };

/** The scopes for a grid of per-area choices: Read & write is both scopes. */
function scopesOf(areas: ApiKeyArea[], access: Record<string, Access>): string[] {
  return areas.flatMap((a) => {
    const x = access[a.area] ?? "none";
    if (x === "read") return [`${a.area}:read`];
    if (x === "write") return a.write ? [`${a.area}:read`, `${a.area}:write`] : [`${a.area}:read`];
    return [];
  });
}

/** "Leads: read & write" for each area a key reaches. */
function accessSummary(areas: ApiKeyArea[], scopes: string[]): string[] {
  const k = t.mailcrm.settings.apiKeys;
  const has = new Set(scopes);
  return areas.flatMap((a) => {
    const r = has.has(`${a.area}:read`);
    const w = has.has(`${a.area}:write`);
    if (!r && !w) return [];
    const access = r && w ? k.accessReadWrite : r ? k.accessRead : k.accessWrite;
    return [format(k.radioLabel, { area: a.label, access })];
  });
}

/**
 * Settings → Integrating → API keys (Quickly's API Keys card). A key is made with a name, an
 * optional lifetime and its areas, shown once with a copy button, and revoked from the list.
 * Fix: Quickly stored scopes and never checked them, and its form had no way to set any; here each
 * area is None / Read / Read & write, and the API enforces it.
 */
export default function ApiKeysSection({ initial, areas, apiBaseUrl }: { initial: ApiKey[]; areas: ApiKeyArea[]; apiBaseUrl: string | null }) {
  const k = t.mailcrm.settings.apiKeys;
  const toast = useMcToast();
  const inBrowser = useInBrowser();
  const uid = useId();
  const [list, setList] = useState(initial);
  const [name, setName] = useState("");
  const [days, setDays] = useState("");
  const [access, setAccess] = useState<Record<string, Access>>({});
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState<CreatedApiKey | null>(null);
  const [revoking, setRevoking] = useState<ApiKey | null>(null);
  const [busy, setBusy] = useState(false);

  const scopes = scopesOf(areas, access);
  const fill = (x: Access) => setAccess(Object.fromEntries(areas.map((a) => [a.area, x === "write" && !a.write ? "read" : x])));
  const when = (iso: string | null, empty: string) => (iso ? (inBrowser ? dateTime(iso) : "…") : empty);

  async function create() {
    setError(null);
    if (!name.trim()) return setError(k.needName);
    const n = days.trim() ? Number(days) : null;
    if (n !== null && (!Number.isInteger(n) || n < 1 || n > 3650)) return setError(k.badDays);
    if (!scopes.length) return setError(k.needScope);
    setCreating(true);
    try {
      const made = await mcFetch<CreatedApiKey>("settings/api-keys", {
        method: "POST",
        body: { name: name.trim(), scopes, expiresInDays: n },
      });
      setCreated(made);
      // The list never holds the key itself: only the one-time card does.
      const row: ApiKey = {
        id: made.id,
        name: made.name,
        prefix: made.prefix,
        scopes: made.scopes,
        revoked: made.revoked,
        lastUsedAt: made.lastUsedAt,
        expiresAt: made.expiresAt,
        createdAt: made.createdAt,
        expired: made.expired,
      };
      setList((l) => [row, ...l]);
      setName("");
      setDays("");
      setAccess({});
      toast.ok(k.createdToast);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setCreating(false);
    }
  }

  async function revoke() {
    if (!revoking) return;
    setBusy(true);
    try {
      await mcFetch(`settings/api-keys/${revoking.id}`, { method: "DELETE" });
      setList((l) => l.filter((x) => x.id !== revoking.id));
      if (created?.id === revoking.id) setCreated(null);
      setRevoking(null);
      toast.ok(k.revoked);
    } catch (e) {
      toast.err(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  const base = apiBaseUrl ?? "/api/v1/mailcrm-api";

  return (
    <section className="section" id="api-keys">
      <h3 className="mc-section-title">{k.title}</h3>
      <p className="hint">{k.intro}</p>

      {created && (
        <div className="mc-feature-card mc-key-once" role="status">
          <h4 className="mc-subhead">{k.createdTitle}</h4>
          <p className="hint">{k.createdHint}</p>
          <div className="mc-key-row">
            <code className="mc-key-value mc-mono">{created.key}</code>
            <button
              type="button"
              className="btn-ghost btn-small"
              onClick={async () => {
                if (await copyText(created.key)) toast.ok(t.mailcrm.common.copied);
                else toast.err(t.mailcrm.common.copyFailed);
              }}
            >
              <Icon name="copy" size={14} /> {t.mailcrm.common.copy}
            </button>
          </div>
          <p className="hint">{k.usage}</p>
          <pre className="mc-pre">{`curl -H "X-API-Key: <your key>" ${base}/campaigns`}</pre>
          <div className="actions">
            <button type="button" className="btn-link" onClick={() => setCreated(null)}>
              {t.mailcrm.common.dismiss}
            </button>
          </div>
        </div>
      )}

      <form
        className="mc-feature-card"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          void create();
        }}
      >
        <h4 className="mc-subhead">{k.createTitle}</h4>
        {error && <div className="alert err">{error}</div>}
        <div className="grid">
          <div className="field">
            <label htmlFor={`${uid}-name`}>{k.name}</label>
            <input id={`${uid}-name`} value={name} maxLength={255} onChange={(e) => setName(e.target.value)} placeholder={k.namePlaceholder} autoComplete="off" />
          </div>
          <div className="field">
            <label htmlFor={`${uid}-days`}>{k.expires}</label>
            <input
              id={`${uid}-days`}
              type="number"
              inputMode="numeric"
              min={1}
              max={3650}
              value={days}
              onChange={(e) => setDays(e.target.value)}
              placeholder={k.expiresPlaceholder}
              className="mc-narrow-input"
            />
            <div className="hint">{k.expiresHint}</div>
          </div>
        </div>
        <fieldset className="field mc-scope-field">
          <legend>{k.access}</legend>
          <div className="hint">{k.accessHint}</div>
          <div className="mc-scope-presets">
            <span className="mc-chip-label">{k.presets}</span>
            <button type="button" className="btn-link" onClick={() => fill("read")}>
              {k.allRead}
            </button>
            <button type="button" className="btn-link" onClick={() => fill("write")}>
              {k.allWrite}
            </button>
            <button type="button" className="btn-link" onClick={() => setAccess(MCP_ACCESS)}>
              {k.mcpPreset}
            </button>
            <button type="button" className="btn-link" onClick={() => setAccess({})}>
              {k.clear}
            </button>
          </div>
          <div className="table-wrap">
            <table className="store-table mc-scope-table">
              <thead>
                <tr>
                  <th>{k.cols.area}</th>
                  <th className="mc-scope-cell">{k.cols.none}</th>
                  <th className="mc-scope-cell">{k.cols.read}</th>
                  <th className="mc-scope-cell">{k.cols.write}</th>
                </tr>
              </thead>
              <tbody>
                {areas.map((a) => {
                  const x = access[a.area] ?? "none";
                  const radio = (value: Access, label: string, disabled = false) => (
                    <td className="mc-scope-cell">
                      <input
                        type="radio"
                        name={`${uid}-${a.area}`}
                        value={value}
                        checked={x === value}
                        disabled={disabled}
                        aria-label={format(k.radioLabel, { area: a.label, access: label })}
                        onChange={() => setAccess((s) => ({ ...s, [a.area]: value }))}
                      />
                    </td>
                  );
                  return (
                    <tr key={a.area}>
                      <td>
                        <div className="mc-scope-area">{a.label}</div>
                        <div className="hint">{x === "write" && a.write ? a.write : a.read}</div>
                      </td>
                      {radio("none", k.cols.none)}
                      {radio("read", k.cols.read)}
                      {radio("write", k.cols.write, !a.write)}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </fieldset>
        <div className="actions">
          <Button type="submit" className="btn-primary btn-small" loading={creating} disabled={!name.trim() || scopes.length === 0}>
            {k.create}
          </Button>
        </div>
      </form>

      {list.length === 0 ? (
        <p className="empty-note">{k.empty}</p>
      ) : (
        <div className="table-wrap mc-block-tight">
          <table className="store-table mc-key-table">
            <thead>
              <tr>
                <th>{k.cols.name}</th>
                <th>{k.cols.key}</th>
                <th>{k.cols.scopes}</th>
                <th>{k.cols.created}</th>
                <th>{k.cols.lastUsed}</th>
                <th>{k.cols.expires}</th>
                <th aria-label={t.mailcrm.leads.cols.actions} />
              </tr>
            </thead>
            <tbody>
              {list.map((x) => (
                <tr key={x.id}>
                  <td className="mc-strong">{x.name}</td>
                  <td className="mc-mono mc-nowrap">{x.prefix}•••</td>
                  <td>
                    <div className="mc-scope-chips">
                      {accessSummary(areas, x.scopes).map((s) => (
                        <span key={s} className="badge badge-inactive">
                          {s}
                        </span>
                      ))}
                    </div>
                  </td>
                  <td className="mc-nowrap mc-muted">{when(x.createdAt, "—")}</td>
                  <td className="mc-nowrap mc-muted">{when(x.lastUsedAt, k.neverUsed)}</td>
                  <td className="mc-nowrap mc-muted">
                    {x.expired ? <span className="badge badge-red">{k.expired}</span> : when(x.expiresAt, k.noExpiry)}
                  </td>
                  <td>
                    <button type="button" className="btn-link mc-danger-link" aria-label={format(k.revokeLabel, { name: x.name })} onClick={() => setRevoking(x)}>
                      {k.revoke}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <details className="mc-block">
        <summary>{k.howTo}</summary>
        <ul className="mc-howto">
          <li>
            <span className="mc-mono">{format(k.howToBase, { base })}</span>
          </li>
          <li>{k.howToHeader}</li>
          <li>{format(k.howToPaths, { base })}</li>
          <li>{k.howToScopes}</li>
        </ul>
      </details>

      {revoking && (
        <McConfirm
          title={k.revokeTitle}
          body={format(k.revokeBody, { name: revoking.name, prefix: revoking.prefix })}
          confirmLabel={k.revoke}
          danger
          busy={busy}
          onConfirm={() => void revoke()}
          onCancel={() => setRevoking(null)}
        />
      )}
    </section>
  );
}
