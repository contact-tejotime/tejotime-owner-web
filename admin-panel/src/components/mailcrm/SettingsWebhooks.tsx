"use client";

import { useId, useState } from "react";
import { t, format } from "@/i18n";
import Button from "@/components/ui/Button";
import { mcFetch, errorMessage } from "./mc-api";
import { useMcToast } from "./McToast";
import McConfirm from "./McConfirm";
import { CATEGORY_ORDER, eventLabel, NOTIFICATION_GROUPS } from "./notification-utils";
import type { Webhook, WebhookTestResult } from "./types";

type Mode = "all" | "specific";

interface Draft {
  url: string;
  secret: string;
  clearSecret: boolean;
  description: string;
  mode: Mode;
  events: string[];
}

const EMPTY: Draft = { url: "", secret: "", clearSecret: false, description: "", mode: "all", events: [] };

const draftOf = (w: Webhook): Draft => ({
  url: w.url,
  secret: "",
  clearSecret: false,
  description: w.description,
  mode: w.events.length ? "specific" : "all",
  events: w.events,
});

/** "HTTP 500", or what went wrong when there was no answer at all. */
const failure = (r: WebhookTestResult) => r.error ?? (r.status !== null ? `HTTP ${r.status}` : "?");

/**
 * Settings → Integrating → Webhooks (Quickly's list of outbound endpoints). Each gets every event,
 * or the ones picked. Fixes:
 * - The enable button says what it does (Quickly's always read "Enable").
 * - "Test" reports what the receiver answered, not just that something was sent.
 * - An empty "specific" choice is refused instead of saved.
 */
export default function WebhooksSection({ initial, events }: { initial: Webhook[]; events: string[] }) {
  const w = t.mailcrm.settings.webhooks;
  const toast = useMcToast();
  const [list, setList] = useState(initial);
  const [draft, setDraft] = useState<Draft>(EMPTY);
  const [adding, setAdding] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<Webhook | null>(null);
  const [busy, setBusy] = useState(false);

  const replace = (x: Webhook) => setList((l) => l.map((y) => (y.id === x.id ? x : y)));

  async function add() {
    setAddError(null);
    if (!draft.url.trim()) return;
    if (draft.mode === "specific" && draft.events.length === 0) {
      setAddError(w.needEvent);
      return;
    }
    setAdding(true);
    try {
      const created = await mcFetch<Webhook>("settings/webhooks", {
        method: "POST",
        body: {
          url: draft.url.trim(),
          secret: draft.secret || undefined,
          description: draft.description.trim(),
          events: draft.mode === "all" ? [] : draft.events,
          active: true,
        },
      });
      setList((l) => [created, ...l]);
      setDraft(EMPTY);
      toast.ok(w.created);
    } catch (e) {
      setAddError(errorMessage(e));
    } finally {
      setAdding(false);
    }
  }

  async function remove() {
    if (!deleting) return;
    setBusy(true);
    try {
      await mcFetch(`settings/webhooks/${deleting.id}`, { method: "DELETE" });
      setList((l) => l.filter((x) => x.id !== deleting.id));
      setDeleting(null);
      toast.ok(w.deleted);
    } catch (e) {
      toast.err(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="section" id="webhooks">
      <h3 className="mc-section-title">{w.title}</h3>
      <p className="hint">{w.intro}</p>

      <form
        className="mc-feature-card"
        onSubmit={(e) => {
          e.preventDefault();
          void add();
        }}
      >
        <h4 className="mc-subhead">{w.addTitle}</h4>
        {addError && <div className="alert err">{addError}</div>}
        <DraftFields draft={draft} onChange={setDraft} events={events} secretSet={false} />
        <div className="actions">
          <Button type="submit" className="btn-primary btn-small" loading={adding} disabled={!draft.url.trim()}>
            {w.add}
          </Button>
        </div>
      </form>

      {list.length === 0 ? (
        <p className="empty-note">{w.empty}</p>
      ) : (
        <ul className="mc-webhook-list">
          {list.map((x) => (
            <WebhookRow key={x.id} hook={x} events={events} onChanged={replace} onDelete={() => setDeleting(x)} />
          ))}
        </ul>
      )}

      <details className="mc-block">
        <summary>{w.contract}</summary>
        <pre className="mc-pre">{WEBHOOK_EXAMPLE}</pre>
        <p className="hint">{w.contractHint}</p>
      </details>

      {deleting && (
        <McConfirm
          title={w.deleteTitle}
          body={format(w.deleteBody, { url: deleting.url })}
          confirmLabel={w.delete}
          danger
          busy={busy}
          onConfirm={() => void remove()}
          onCancel={() => setDeleting(null)}
        />
      )}
    </section>
  );
}

const WEBHOOK_EXAMPLE = `POST <your URL>
Content-Type: application/json
User-Agent: MailCRM-Webhook/1
Authorization: Bearer <your secret>
X-MailCRM-Event: lead.replied
X-MailCRM-Timestamp: 1767000000
X-MailCRM-Delivery: 9b1d…
X-MailCRM-Signature: v1=<hex HMAC-SHA256 of "<X-MailCRM-Timestamp>.<body>">

{"event":"lead.replied","data":{"lead_id":"…","lead_email":"ana@acme.com",
 "campaign_id":"…","reply_text":"…"},"timestamp":"2026-01-01T09:00:00.000Z",
 "delivery_id":"9b1d…"}`;

/** URL, secret, description and events: the add form's fields, and an inline edit's. */
function DraftFields({ draft, onChange, events, secretSet }: { draft: Draft; onChange: (d: Draft) => void; events: string[]; secretSet: boolean }) {
  const w = t.mailcrm.settings.webhooks;
  const uid = useId();
  const set = (p: Partial<Draft>) => onChange({ ...draft, ...p });
  return (
    <>
      <div className="field">
        <label htmlFor={`${uid}-url`}>{w.url}</label>
        <input
          id={`${uid}-url`}
          className="mc-mono"
          value={draft.url}
          onChange={(e) => set({ url: e.target.value })}
          placeholder={w.urlPlaceholder}
          spellCheck={false}
          autoComplete="off"
        />
        <div className="hint">{w.urlHint}</div>
      </div>
      <div className="grid">
        <div className="field">
          <label htmlFor={`${uid}-secret`}>{w.secret}</label>
          <input
            id={`${uid}-secret`}
            type="password"
            autoComplete="new-password"
            value={draft.secret}
            disabled={draft.clearSecret}
            onChange={(e) => set({ secret: e.target.value, ...(e.target.value ? { clearSecret: false } : {}) })}
            placeholder={secretSet ? w.secretKeep : ""}
          />
          <div className="hint">{w.secretHint}</div>
          {secretSet && (
            <label className="mc-check">
              <input type="checkbox" checked={draft.clearSecret} onChange={(e) => set({ clearSecret: e.target.checked, secret: "" })} />
              {w.clearSecret}
            </label>
          )}
        </div>
        <div className="field">
          <label htmlFor={`${uid}-desc`}>{w.description}</label>
          <input id={`${uid}-desc`} value={draft.description} onChange={(e) => set({ description: e.target.value })} maxLength={500} />
        </div>
      </div>
      <EventSelector mode={draft.mode} picked={draft.events} events={events} onChange={(mode, picked) => set({ mode, events: picked })} />
    </>
  );
}

/**
 * Every event, or the ones picked in groups (email, lead, system). A group's box checks or clears
 * all of it, and shows a dash while only some are picked.
 */
function EventSelector({
  mode,
  picked,
  events,
  onChange,
}: {
  mode: Mode;
  picked: string[];
  events: string[];
  onChange: (mode: Mode, picked: string[]) => void;
}) {
  const w = t.mailcrm.settings.webhooks;
  const p = t.mailcrm.notifications.prefs;
  const uid = useId();
  const known = new Set(Object.values(NOTIFICATION_GROUPS).flat());
  const groups = [
    ...CATEGORY_ORDER.map((c) => ({ id: c, label: p.groups[c], list: NOTIFICATION_GROUPS[c].filter((e) => events.includes(e)) })),
    { id: "other", label: p.groups.other, list: events.filter((e) => !known.has(e)) },
  ].filter((g) => g.list.length > 0);

  const toggle = (e: string) => onChange(mode, picked.includes(e) ? picked.filter((x) => x !== e) : [...picked, e]);
  const setGroup = (list: string[], on: boolean) =>
    onChange(mode, on ? [...new Set([...picked, ...list])] : picked.filter((x) => !list.includes(x)));

  return (
    <div className="field">
      <label htmlFor={`${uid}-mode`}>{w.events}</label>
      <select id={`${uid}-mode`} className="mc-narrow-input" value={mode} onChange={(e) => onChange(e.target.value as Mode, picked)}>
        <option value="all">{w.allEvents}</option>
        <option value="specific">{w.specificEvents}</option>
      </select>
      {mode === "all" ? (
        <div className="hint">{w.allHint}</div>
      ) : (
        <div className="mc-event-groups">
          {groups.map((g) => {
            const chosen = g.list.filter((e) => picked.includes(e)).length;
            return (
              <fieldset key={g.id} className="mc-event-group">
                <legend>
                  <label className="mc-check">
                    <input
                      type="checkbox"
                      checked={chosen === g.list.length}
                      ref={(el) => {
                        if (el) el.indeterminate = chosen > 0 && chosen < g.list.length;
                      }}
                      onChange={(e) => setGroup(g.list, e.target.checked)}
                    />
                    <strong>{g.label}</strong>
                    <span className="mc-muted">{format(p.chosen, { n: chosen, of: g.list.length })}</span>
                  </label>
                </legend>
                <div className="mc-event-grid">
                  {g.list.map((e) => (
                    <label key={e} className="mc-check">
                      <input type="checkbox" checked={picked.includes(e)} onChange={() => toggle(e)} />
                      <span>{eventLabel(e)}</span>
                      <code className="mc-muted">{e}</code>
                    </label>
                  ))}
                </div>
              </fieldset>
            );
          })}
          {picked.length === 0 && <p className="mc-warn-text">{w.needEvent}</p>}
        </div>
      )}
    </div>
  );
}

/** One webhook: its state and events, and its actions (or its edit form, in place). */
function WebhookRow({ hook, events, onChanged, onDelete }: { hook: Webhook; events: string[]; onChanged: (w: Webhook) => void; onDelete: () => void }) {
  const w = t.mailcrm.settings.webhooks;
  const toast = useMcToast();
  const uid = useId();
  const [editing, setEditing] = useState<Draft | null>(null);
  const [editError, setEditError] = useState<string | null>(null);
  const [busy, setBusy] = useState<"toggle" | "save" | "test" | "simulate" | null>(null);
  const [simulating, setSimulating] = useState(false);
  const [simEvent, setSimEvent] = useState("");
  const [simResult, setSimResult] = useState<WebhookTestResult | null>(null);

  async function toggleActive() {
    setBusy("toggle");
    try {
      const next = await mcFetch<Webhook>(`settings/webhooks/${hook.id}`, { method: "PATCH", body: { active: !hook.active } });
      onChanged(next);
      toast.ok(next.active ? w.enabledToast : w.disabledToast);
    } catch (e) {
      toast.err(errorMessage(e));
    } finally {
      setBusy(null);
    }
  }

  async function saveEdit() {
    if (!editing) return;
    setEditError(null);
    if (!editing.url.trim()) return;
    if (editing.mode === "specific" && editing.events.length === 0) {
      setEditError(w.needEvent);
      return;
    }
    setBusy("save");
    try {
      const next = await mcFetch<Webhook>(`settings/webhooks/${hook.id}`, {
        method: "PATCH",
        body: {
          url: editing.url.trim(),
          secret: editing.secret || undefined,
          clearSecret: editing.clearSecret || undefined,
          description: editing.description.trim(),
          events: editing.mode === "all" ? [] : editing.events,
        },
      });
      onChanged(next);
      setEditing(null);
      toast.ok(w.updated);
    } catch (e) {
      setEditError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  }

  async function test() {
    setBusy("test");
    try {
      const r = await mcFetch<WebhookTestResult>(`settings/webhooks/${hook.id}/test`, { method: "POST" });
      if (r.ok) toast.ok(format(w.testOk, { status: r.status ?? "?" }));
      else toast.err(format(w.testFail, { error: failure(r) }));
    } catch (e) {
      toast.err(errorMessage(e));
    } finally {
      setBusy(null);
    }
  }

  async function simulate() {
    if (!simEvent) {
      toast.err(w.needEventType);
      return;
    }
    setBusy("simulate");
    setSimResult(null);
    try {
      const r = await mcFetch<WebhookTestResult>(`settings/webhooks/${hook.id}/test-event`, { method: "POST", body: { event: simEvent } });
      setSimResult(r);
      if (r.ok) toast.ok(format(w.simulateOk, { event: simEvent, status: r.status ?? "?" }));
      else toast.err(format(w.simulateFail, { event: simEvent, error: failure(r) }));
    } catch (e) {
      toast.err(errorMessage(e));
    } finally {
      setBusy(null);
    }
  }

  if (editing) {
    return (
      <li className="mc-webhook">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void saveEdit();
          }}
        >
          {editError && <div className="alert err">{editError}</div>}
          <DraftFields draft={editing} onChange={setEditing} events={events} secretSet={hook.secretSet} />
          <div className="actions">
            <Button type="submit" className="btn-primary btn-small" loading={busy === "save"} disabled={!editing.url.trim()}>
              {t.mailcrm.common.save}
            </Button>
            <button
              type="button"
              className="btn-ghost btn-small"
              disabled={busy === "save"}
              onClick={() => {
                setEditing(null);
                setEditError(null);
              }}
            >
              {t.mailcrm.common.cancel}
            </button>
          </div>
        </form>
      </li>
    );
  }

  return (
    <li className="mc-webhook">
      <div className="mc-webhook-head">
        <span className={`mc-dot ${hook.active ? "is-on" : "is-off"}`} role="img" aria-label={hook.active ? w.active : w.inactive} title={hook.active ? w.active : w.inactive} />
        <span className="mc-mono mc-truncate mc-webhook-url" title={hook.url}>
          {hook.url}
        </span>
        <div className="mc-webhook-actions">
          <Button type="button" className="btn-ghost btn-small" loading={busy === "toggle"} onClick={() => void toggleActive()}>
            {hook.active ? w.disable : w.enable}
          </Button>
          <button type="button" className="btn-ghost btn-small" onClick={() => setEditing(draftOf(hook))}>
            {w.edit}
          </button>
          <Button type="button" className="btn-ghost btn-small" loading={busy === "test"} onClick={() => void test()}>
            {w.test}
          </Button>
          <button
            type="button"
            className="btn-ghost btn-small"
            aria-expanded={simulating}
            aria-controls={`${uid}-sim`}
            onClick={() => {
              setSimulating((x) => !x);
              setSimEvent("");
              setSimResult(null);
            }}
          >
            {w.simulate}
          </button>
          <button type="button" className="btn-ghost btn-small mc-danger-text" onClick={onDelete}>
            {w.delete}
          </button>
        </div>
      </div>
      {hook.description && <p className="hint">{hook.description}</p>}
      <div className="mc-chips">
        {hook.events.length === 0 ? (
          <span className="badge badge-blue">{w.allEvents}</span>
        ) : (
          hook.events.map((e) => (
            <span key={e} className="badge badge-inactive" title={e}>
              {eventLabel(e)}
            </span>
          ))
        )}
      </div>
      {simulating && (
        <div id={`${uid}-sim`} className="mc-webhook-sim">
          <p className="hint">{w.simulateIntro}</p>
          <div className="mc-toolbar">
            <select
              aria-label={w.eventType}
              value={simEvent}
              onChange={(e) => {
                setSimEvent(e.target.value);
                setSimResult(null);
              }}
            >
              <option value="">{w.pickEvent}</option>
              {events.map((e) => (
                <option key={e} value={e}>
                  {eventLabel(e)}
                </option>
              ))}
            </select>
            <Button type="button" className="btn-primary btn-small" loading={busy === "simulate"} onClick={() => void simulate()}>
              {w.send}
            </Button>
          </div>
          {simResult && (
            <div>
              <p className={simResult.ok ? "mc-good-text" : "mc-err-text"}>
                {simResult.ok
                  ? format(w.simulateOk, { event: simResult.event ?? simEvent, status: simResult.status ?? "?" })
                  : format(w.simulateFail, { event: simResult.event ?? simEvent, error: failure(simResult) })}
              </p>
              <p className="hint">{w.payloadSent}</p>
              <pre className="mc-pre">{JSON.stringify(simResult.payloadPreview, null, 2)}</pre>
            </div>
          )}
        </div>
      )}
    </li>
  );
}
