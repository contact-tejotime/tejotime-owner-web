"use client";

import { t, format } from "@/i18n";
import type { Mailbox } from "./types";

/*
 * The Edit form's sending limits and warm-up. Inputs hold strings while typing; `toLimits` turns
 * them into the API's numbers, or a message naming the field that is wrong.
 */

const m = () => t.mailcrm.mailboxes;

function intIn(raw: string, min: number, max: number): number | null {
  const n = Number(raw.trim());
  return raw.trim() !== "" && Number.isInteger(n) && n >= min && n <= max ? n : null;
}

export interface LimitsState {
  maxPerDay: string;
  waitMinutes: string;
  /** Minutes in half steps; the API takes seconds. */
  jitterMinutes: string;
  rampUpEnabled: boolean;
  rampUpStart: string;
  rampUpStep: string;
}

export function limitsFrom(b: Mailbox): LimitsState {
  return {
    maxPerDay: String(b.maxPerDay),
    waitMinutes: String(b.waitMinutes),
    jitterMinutes: String(Math.round((b.jitterSeconds / 60) * 2) / 2),
    rampUpEnabled: b.rampUpEnabled,
    rampUpStart: String(b.rampUpStart),
    rampUpStep: String(b.rampUpStep),
  };
}

export interface Limits {
  maxPerDay: number;
  waitMinutes: number;
  jitterSeconds: number;
  rampUpEnabled: boolean;
  rampUpStart: number;
  rampUpStep: number;
}

export function toLimits(l: LimitsState): Limits | string {
  const f = m().form;
  const range = (field: string, min: number, max: number) => format(f.invalidNumber, { field, min, max });
  const maxPerDay = intIn(l.maxPerDay, 1, 1000);
  if (maxPerDay === null) return range(f.maxPerDay, 1, 1000);
  const waitMinutes = intIn(l.waitMinutes, 1, 120);
  if (waitMinutes === null) return range(f.wait, 1, 120);
  const jitter = Number(l.jitterMinutes.trim());
  if (l.jitterMinutes.trim() === "" || !Number.isFinite(jitter) || jitter < 0 || jitter > 10 || (jitter * 2) % 1 !== 0) {
    return range(f.jitter, 0, 10);
  }
  const rampUpStart = intIn(l.rampUpStart, 1, 1000);
  if (rampUpStart === null) return range(f.warmupStart, 1, 1000);
  const rampUpStep = intIn(l.rampUpStep, 1, 100);
  if (rampUpStep === null) return range(f.warmupStep, 1, 100);
  return { maxPerDay, waitMinutes, jitterSeconds: Math.round(jitter * 60), rampUpEnabled: l.rampUpEnabled, rampUpStart, rampUpStep };
}

/** Daily limit, gap, jitter and warm-up, with Quickly's ranges. */
export function LimitsFields({
  value,
  onChange,
  disabled = false,
}: {
  value: LimitsState;
  onChange: (next: LimitsState) => void;
  disabled?: boolean;
}) {
  const f = m().form;
  const set = (patch: Partial<LimitsState>) => onChange({ ...value, ...patch });
  return (
    <fieldset className="mc-fieldset" disabled={disabled}>
      <h4 className="mc-subhead">{f.limits}</h4>
      <div className="grid cols-3">
        <div className="field">
          <label htmlFor="mc-max">{f.maxPerDay}</label>
          <input id="mc-max" type="number" min={1} max={1000} value={value.maxPerDay} onChange={(e) => set({ maxPerDay: e.target.value })} />
          <div className="hint">{f.maxPerDayHint}</div>
        </div>
        <div className="field">
          <label htmlFor="mc-wait">{f.wait}</label>
          <input id="mc-wait" type="number" min={1} max={120} value={value.waitMinutes} onChange={(e) => set({ waitMinutes: e.target.value })} />
          <div className="hint">{f.waitHint}</div>
        </div>
        <div className="field">
          <label htmlFor="mc-jitter">{f.jitter}</label>
          <input
            id="mc-jitter"
            type="number"
            min={0}
            max={10}
            step={0.5}
            value={value.jitterMinutes}
            onChange={(e) => set({ jitterMinutes: e.target.value })}
          />
          <div className="hint">{f.jitterHint}</div>
        </div>
      </div>

      <h4 className="mc-subhead">{f.warmup}</h4>
      <label className="mc-check">
        <input type="checkbox" checked={value.rampUpEnabled} onChange={(e) => set({ rampUpEnabled: e.target.checked })} />
        {f.warmupToggle}
      </label>
      <p className="hint mc-hint-tight">{f.warmupHint}</p>
      {value.rampUpEnabled && (
        <div className="grid cols-3">
          <div className="field">
            <label htmlFor="mc-ramp-start">{f.warmupStart}</label>
            <input id="mc-ramp-start" type="number" min={1} max={1000} value={value.rampUpStart} onChange={(e) => set({ rampUpStart: e.target.value })} />
          </div>
          <div className="field">
            <label htmlFor="mc-ramp-step">{f.warmupStep}</label>
            <input id="mc-ramp-step" type="number" min={1} max={100} value={value.rampUpStep} onChange={(e) => set({ rampUpStep: e.target.value })} />
          </div>
        </div>
      )}
    </fieldset>
  );
}
