"use client";

import { useMemo, useState } from "react";
import { t, format } from "@/i18n";
import Button from "@/components/ui/Button";
import { mcFetch, errorMessage, McError } from "./mc-api";
import { DAY_KEYS, dayLabel, searchTimeZones, utcOffset, allTimeZones, MAX_BATCH_SIZE } from "./campaign-utils";
import type { Campaign, CampaignInput, Mailbox } from "./types";

type Toggle = "stopOnReply" | "paused" | "trackOpens" | "trackClicks" | "addUnsubscribeHeader" | "addOneClickUnsubscribe" | "sendFirstAsText" | "sendAllAsText";

/** The id of the one mailbox that can be used (not detached), or null when there are none or several. */
function soleMailboxId(mailboxes: Mailbox[]): string | null {
  const usable = mailboxes.filter((m) => !m.detached);
  return usable.length === 1 ? usable[0].id : null;
}

/**
 * A campaign's settings: the New campaign page and the campaign's Settings tab. The rules between
 * the switches are Quickly's: one-click unsubscribe needs the List-Unsubscribe header, and "all as
 * plain text" turns "first as plain text" off. Only changed fields are sent on an edit, so a save
 * that touches nothing about timing doesn't rebuild the queue.
 */
export default function CampaignForm({
  mode,
  initial,
  mailboxes,
  campaignId,
  onSaved,
  onCancel,
  notStarted = false,
}: {
  mode: "create" | "edit";
  initial: CampaignInput;
  mailboxes: Mailbox[];
  campaignId?: string;
  onSaved: (c: Campaign) => void;
  onCancel?: () => void;
  /** Not started yet: no "Pause" tick box, whose untick would start it without Start's confirmation. */
  notStarted?: boolean;
}) {
  const f = t.mailcrm.campaignForm;
  const [draft, setDraft] = useState<CampaignInput>(initial);
  const [saved, setSaved] = useState<CampaignInput>(initial);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [tzQuery, setTzQuery] = useState(initial.timezone ?? "");

  // One sending address (owner, 2026-12-11): with a single mailbox, "Send from" is that address as
  // plain text, not a choice, and every campaign is pinned to it. Two or more bring the checkboxes back.
  const usable = mailboxes.filter((m) => !m.detached);
  const only = usable.length === 1 ? usable[0] : null;
  const onlyId = soleMailboxId(mailboxes);

  const changed = useMemo(() => {
    // Compared as pinned, so an older campaign without the address doesn't open as "unsaved".
    const onlyId = soleMailboxId(mailboxes);
    const a = onlyId ? { ...draft, mailboxIds: [onlyId] } : draft;
    const b = onlyId ? { ...saved, mailboxIds: [onlyId] } : saved;
    const out: Partial<CampaignInput> = {};
    for (const k of Object.keys(a) as (keyof CampaignInput)[]) {
      if (JSON.stringify(a[k]) !== JSON.stringify(b[k])) (out as Record<string, unknown>)[k] = a[k];
    }
    return out;
  }, [draft, saved, mailboxes]);
  const dirty = Object.keys(changed).length > 0;

  const set = (patch: Partial<CampaignInput>) => setDraft((d) => ({ ...d, ...patch }));

  function toggle(key: Toggle, on: boolean) {
    const patch: Partial<CampaignInput> = { [key]: on };
    if (key === "sendAllAsText" && on) patch.sendFirstAsText = false;
    if (key === "addUnsubscribeHeader" && !on) patch.addOneClickUnsubscribe = false;
    set(patch);
  }

  const zones = useMemo(() => searchTimeZones(tzQuery === draft.timezone ? "" : tzQuery), [tzQuery, draft.timezone]);
  const knownZone = (z: string) => allTimeZones().includes(z);

  function localErrors(): Record<string, string> {
    const e: Record<string, string> = {};
    if (!draft.name.trim()) e.name = f.errors.name;
    if (draft.sendingDays.length === 0) e.sendingDays = f.errors.days;
    if (draft.sendingHoursStart >= draft.sendingHoursEnd && draft.sendingHoursEnd !== "24:00") e.sendingHoursEnd = f.errors.window;
    if (tzQuery.trim() && !knownZone(tzQuery.trim())) e.timezone = f.errors.timezone;
    // While Auto plans the batches the size is not the owner's to type.
    if (!draft.batchAuto && (!Number.isInteger(draft.batchSize) || draft.batchSize < 1 || draft.batchSize > MAX_BATCH_SIZE)) e.batchSize = f.errors.batchSize;
    return e;
  }

  async function save() {
    const errs = localErrors();
    setFieldErrors(errs);
    if (Object.keys(errs).length) return;
    setSaving(true);
    setError(null);
    try {
      const pinned = onlyId ? { mailboxIds: [onlyId] } : {};
      // An older campaign that isn't on the one address yet is put on it by its next save.
      const repair = onlyId && JSON.stringify(saved.mailboxIds) !== JSON.stringify([onlyId]) ? pinned : {};
      const body: Partial<typeof draft> = mode === "create" ? { ...draft, ...pinned, name: draft.name.trim() } : { ...changed, ...repair };
      // While Auto plans the batches the size isn't the owner's, so it isn't sent: a field cleared
      // before Auto was ticked again would be a 400 on a field the form no longer shows.
      if (draft.batchAuto) delete body.batchSize;
      const result =
        mode === "create"
          ? await mcFetch<Campaign>("campaigns", { method: "POST", body })
          : await mcFetch<Campaign>(`campaigns/${campaignId}`, { method: "PATCH", body });
      setSaved({ ...draft, ...pinned });
      onSaved(result);
    } catch (e) {
      if (e instanceof McError && e.details?.length) {
        setFieldErrors(Object.fromEntries(e.details.filter((d) => d.field).map((d) => [d.field!, d.message ?? ""])));
      }
      setError(errorMessage(e));
    } finally {
      setSaving(false);
    }
  }

  const plainText = draft.sendAllAsText || draft.sendFirstAsText;
  const tracking = draft.trackOpens || draft.trackClicks;

  const toggles: { key: Toggle; label: string; hint?: string; disabled?: boolean; editOnly?: boolean }[] = [
    { key: "stopOnReply", label: f.toggles.stopOnReply },
    { key: "paused", label: f.toggles.paused, editOnly: true },
    { key: "trackOpens", label: f.toggles.trackOpens },
    { key: "trackClicks", label: f.toggles.trackClicks },
    { key: "addUnsubscribeHeader", label: f.toggles.unsubHeader },
    { key: "addOneClickUnsubscribe", label: f.toggles.oneClick, disabled: !draft.addUnsubscribeHeader },
    { key: "sendFirstAsText", label: f.toggles.firstAsText, disabled: draft.sendAllAsText },
    { key: "sendAllAsText", label: f.toggles.allAsText },
  ];

  const err = (k: string) => fieldErrors[k] && <div className="hint mc-err-text">{fieldErrors[k]}</div>;

  return (
    <form
      className="section mc-campaign-form"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
      noValidate
    >
      {error && <div className="alert err">{error}</div>}

      <div className="field">
        <label htmlFor="mc-c-name">{f.name}</label>
        <input id="mc-c-name" value={draft.name} onChange={(e) => set({ name: e.target.value })} maxLength={200} placeholder={f.namePlaceholder} />
        {err("name")}
      </div>

      <fieldset className="mc-fieldset">
        <legend>{f.mailboxes}</legend>
        {usable.length === 0 ? (
          <p className="hint">{f.noMailboxes}</p>
        ) : only ? (
          <>
            <p className="mc-static-sender">
              <strong>{only.email}</strong> <span className="mc-muted">{format(f.perDay, { n: only.maxPerDay })}</span>
              {only.paused && <span className="badge badge-amber mc-gap-left">{t.mailcrm.mailboxes.status.paused}</span>}
            </p>
            <p className="hint">{f.senderFixedHint}</p>
          </>
        ) : (
          <div className="mc-check-list">
            {usable.map((m) => (
              <label key={m.id} className="mc-check">
                <input
                  type="checkbox"
                  checked={draft.mailboxIds.includes(m.id)}
                  onChange={(e) =>
                    set({ mailboxIds: e.target.checked ? [...draft.mailboxIds, m.id] : draft.mailboxIds.filter((id) => id !== m.id) })
                  }
                />
                <span>
                  {m.email} <span className="mc-muted">{format(f.perDay, { n: m.maxPerDay })}</span>
                  {m.paused && <span className="badge badge-amber mc-gap-left">{t.mailcrm.mailboxes.status.paused}</span>}
                </span>
              </label>
            ))}
          </div>
        )}
        {!only && draft.mailboxIds.length === 0 && usable.length > 0 && <p className="hint mc-warn-text">{f.noMailboxChosen}</p>}
        {err("mailboxIds")}
      </fieldset>

      <fieldset className="mc-fieldset">
        <legend>{f.schedule}</legend>
        <div className="mc-day-row" role="group" aria-label={f.days}>
          {DAY_KEYS.map((_, d) => {
            const on = draft.sendingDays.includes(d);
            return (
              <button
                key={d}
                type="button"
                className={`pill-choice ${on ? "selected" : ""}`}
                aria-pressed={on}
                onClick={() =>
                  set({ sendingDays: on ? draft.sendingDays.filter((x) => x !== d) : [...draft.sendingDays, d].sort((a, b) => a - b) })
                }
              >
                {dayLabel(d)}
              </button>
            );
          })}
        </div>
        {err("sendingDays")}
        <div className="grid cols-3 mc-gap-top">
          <div className="field">
            <label htmlFor="mc-c-start">{f.windowStart}</label>
            <input id="mc-c-start" type="time" value={draft.sendingHoursStart} onChange={(e) => set({ sendingHoursStart: e.target.value })} />
          </div>
          <div className="field">
            <label htmlFor="mc-c-end">{f.windowEnd}</label>
            <input
              id="mc-c-end"
              type="time"
              value={draft.sendingHoursEnd === "24:00" ? "23:59" : draft.sendingHoursEnd}
              onChange={(e) => set({ sendingHoursEnd: e.target.value })}
            />
            {err("sendingHoursEnd")}
          </div>
          <div className="field">
            <label htmlFor="mc-c-tz">{f.timezone}</label>
            <input
              id="mc-c-tz"
              list="mc-c-tz-list"
              value={tzQuery}
              onChange={(e) => {
                setTzQuery(e.target.value);
                const v = e.target.value.trim();
                set({ timezone: v === "" ? null : knownZone(v) ? v : draft.timezone });
              }}
              placeholder={f.timezonePlaceholder}
              spellCheck={false}
              autoComplete="off"
            />
            <datalist id="mc-c-tz-list">
              {zones.map((z) => (
                <option key={z.zone} value={z.zone}>
                  {z.offset}
                </option>
              ))}
            </datalist>
            <div className="hint">
              {draft.timezone ? format(f.timezoneNow, { zone: draft.timezone, offset: utcOffset(draft.timezone) }) : f.timezoneUtc}
            </div>
            {err("timezone")}
          </div>
        </div>
        {/* Automatic batches (0064, owner 2026-12-21): on, the API works out each batch's size and day
            from the mailboxes' daily limits and the steps; off, the typed size below, as before. */}
        <div className="field mc-gap-top">
          <label className="mc-check">
            <input type="checkbox" checked={draft.batchAuto} onChange={(e) => set({ batchAuto: e.target.checked })} />
            <span>{f.batchAuto}</span>
          </label>
          <div className="hint">{f.batchAutoHint}</div>
        </div>
        {!draft.batchAuto && (
          <div className="field mc-narrow mc-gap-top">
            <label htmlFor="mc-c-batch">{f.batchSize}</label>
            <input
              id="mc-c-batch"
              type="number"
              min={1}
              max={MAX_BATCH_SIZE}
              step={1}
              value={Number.isNaN(draft.batchSize) ? "" : draft.batchSize}
              onChange={(e) => set({ batchSize: e.target.value === "" ? NaN : Number(e.target.value) })}
            />
            <div className="hint">{f.batchSizeHint}</div>
            {err("batchSize")}
          </div>
        )}
      </fieldset>

      {mode === "edit" && (
        <fieldset className="mc-fieldset">
          <legend>{f.sequenceMode}</legend>
          <div className="mc-choice-list">
            {(["wait_for_all", "asap"] as const).map((m) => (
              <label key={m} className={`mc-choice ${draft.customSequenceMode === m ? "selected" : ""}`}>
                <input type="radio" name="mc-c-seqmode" checked={draft.customSequenceMode === m} onChange={() => set({ customSequenceMode: m })} />
                <span>
                  <b>{f.sequenceModes[m].label}</b>
                  <span className="hint">{f.sequenceModes[m].hint}</span>
                </span>
              </label>
            ))}
          </div>
        </fieldset>
      )}

      <fieldset className="mc-fieldset">
        <legend>{f.options}</legend>
        <div className="mc-check-list">
          {toggles
            .filter((x) => (mode === "edit" || !x.editOnly) && !(notStarted && x.key === "paused"))
            .map((x) => (
              <label key={x.key} className={`mc-check ${x.disabled ? "disabled" : ""}`}>
                <input type="checkbox" checked={draft[x.key]} disabled={x.disabled} onChange={(e) => toggle(x.key, e.target.checked)} />
                <span>{x.label}</span>
              </label>
            ))}
        </div>
        {plainText && tracking && <div className="alert err mc-gap-top">{f.warnings.textOverridesTracking}</div>}
        {plainText && !tracking && <div className="alert warn mc-gap-top">{f.warnings.textIgnoresHtml}</div>}
        {!plainText && tracking && <div className="alert info mc-gap-top">{f.warnings.trackingMakesHtml}</div>}
      </fieldset>

      {mode === "edit" && (
        <div className="field mc-narrow">
          <label htmlFor="mc-c-priority">{f.priority}</label>
          <input
            id="mc-c-priority"
            type="number"
            min={0}
            max={1_000_000}
            value={draft.priority}
            onChange={(e) => set({ priority: Math.max(0, Math.floor(Number(e.target.value) || 0)) })}
          />
          <div className="hint">{f.priorityHint}</div>
        </div>
      )}

      <div className="actions">
        <Button type="submit" className="btn-primary btn-small" loading={saving} disabled={mode === "edit" && !dirty}>
          {mode === "create" ? f.create : t.mailcrm.common.saveChanges}
        </Button>
        {onCancel && (
          <button type="button" className="btn-ghost btn-small" onClick={onCancel} disabled={saving}>
            {t.mailcrm.common.cancel}
          </button>
        )}
        {mode === "edit" && dirty && <span className="mc-warn-text">{t.mailcrm.common.unsavedBody}</span>}
      </div>
    </form>
  );
}
