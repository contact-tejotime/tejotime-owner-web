"use client";

import { useEffect, useId, useState } from "react";
import { t, format } from "@/i18n";
import { Icon } from "@/components/icons";
import { mcFetch } from "./mc-api";
import { PRESET_KEYS, presetLabel, type DateRange, type PresetKey, type RangeChoice } from "./analytics-utils";
import type { CampaignOption } from "./types";

/**
 * The controls above MailCRM's charts: the date range (Quickly's five presets, then Custom with
 * From/To) and, on the Analytics page, the campaigns to include.
 */

export function RangePicker({
  presets,
  choice,
  range,
  onChange,
}: {
  presets: Record<PresetKey, DateRange>;
  choice: RangeChoice;
  range: DateRange;
  onChange: (choice: RangeChoice, range: DateRange) => void;
}) {
  const a = t.mailcrm.analytics;
  const id = useId();
  return (
    <div className="mc-range">
      <div className="mc-range-presets" role="group" aria-label={a.rangeLabel}>
        {PRESET_KEYS.map((k) => (
          <button key={k} type="button" className={`pill-choice ${choice === k ? "selected" : ""}`} aria-pressed={choice === k} onClick={() => onChange(k, presets[k])}>
            {presetLabel(k)}
          </button>
        ))}
        <button type="button" className={`pill-choice ${choice === "custom" ? "selected" : ""}`} aria-pressed={choice === "custom"} onClick={() => onChange("custom", range)}>
          {presetLabel("custom")}
        </button>
      </div>
      {choice === "custom" && (
        <div className="mc-range-custom">
          <label htmlFor={`${id}-from`}>{a.from}</label>
          <input
            id={`${id}-from`}
            type="date"
            value={range.start}
            onChange={(e) => {
              const start = e.target.value;
              if (start) onChange("custom", { start, end: start > range.end ? start : range.end });
            }}
          />
          <label htmlFor={`${id}-to`}>{a.to}</label>
          <input
            id={`${id}-to`}
            type="date"
            value={range.end}
            min={range.start}
            onChange={(e) => {
              const end = e.target.value;
              if (end) onChange("custom", { start: end < range.start ? end : range.start, end });
            }}
          />
        </div>
      )}
    </div>
  );
}

/** The most campaigns the summary takes at once (the API's limit). */
export const MAX_PICKED = 50;

/** Pick campaigns to include, searched on the server as you type (Quickly's 250 ms debounce). */
export function CampaignPicker({ selected, onChange }: { selected: CampaignOption[]; onChange: (next: CampaignOption[]) => void }) {
  const a = t.mailcrm.analytics;
  const id = useId();
  const [query, setQuery] = useState("");
  const [debounced, setDebounced] = useState("");
  const [open, setOpen] = useState(false);
  const [options, setOptions] = useState<{ key: string; rows: CampaignOption[] } | null>(null);
  const [active, setActive] = useState(0);

  useEffect(() => {
    const h = setTimeout(() => setDebounced(query.trim()), 250);
    return () => clearTimeout(h);
  }, [query]);

  useEffect(() => {
    if (!open) return;
    let gone = false;
    mcFetch<CampaignOption[]>("campaigns/options", { query: { search: debounced || undefined, limit: 20 } })
      .then((rows) => {
        if (!gone) setOptions({ key: debounced, rows });
      })
      .catch(() => {
        if (!gone) setOptions({ key: debounced, rows: [] });
      });
    return () => {
      gone = true;
    };
  }, [open, debounced]);

  const chosen = new Set(selected.map((c) => c.id));
  const ready = options !== null && options.key === query.trim();
  const rows = ready ? options.rows.filter((o) => !chosen.has(o.id)) : [];
  const full = selected.length >= MAX_PICKED;
  const current = rows.length ? Math.min(active, rows.length - 1) : -1;
  const optionId = (o: CampaignOption) => `${id}-opt-${o.id}`;

  function pick(o: CampaignOption) {
    onChange([...selected, o]);
    setQuery("");
    setActive(0);
  }

  // A combobox: the focus stays in the box, the arrow keys move through the list and Enter picks.
  // The list hangs from the box (not from the chips under it).
  return (
    <div className="mc-picker">
      <div className="mc-picker-box">
        <input
          id={`${id}-q`}
          type="search"
          role="combobox"
          aria-label={a.campaignsLabel}
          aria-expanded={open}
          aria-controls={`${id}-list`}
          aria-autocomplete="list"
          aria-activedescendant={open && current >= 0 ? optionId(rows[current]) : undefined}
          value={query}
          placeholder={full ? format(a.pickerFull, { n: MAX_PICKED }) : a.pickerPlaceholder}
          disabled={full}
          onChange={(e) => {
            setQuery(e.target.value);
            setActive(0);
            setOpen(true);
          }}
          onFocus={() => setOpen(true)}
          onBlur={() => setOpen(false)}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              // A search box clears itself on Escape and fires a change, which would reopen the list:
              // the first Escape closes the list, the next one clears the text.
              e.preventDefault();
              if (open) setOpen(false);
              else setQuery("");
            } else if (e.key === "ArrowDown") {
              e.preventDefault();
              setOpen(true);
              setActive(Math.min(current + 1, rows.length - 1));
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              setActive(Math.max(current - 1, 0));
            } else if (e.key === "Enter" && open && current >= 0) {
              e.preventDefault();
              pick(rows[current]);
            }
          }}
          autoComplete="off"
        />
        {open && (
          <ul id={`${id}-list`} className="mc-picker-list" role="listbox" aria-label={a.campaignsLabel}>
            {!ready ? (
              <li className="mc-muted" role="presentation">
                {a.searching}
              </li>
            ) : rows.length === 0 ? (
              <li className="mc-muted" role="presentation">
                {a.noMatches}
              </li>
            ) : (
              rows.map((o, i) => (
                <li
                  key={o.id}
                  id={optionId(o)}
                  role="option"
                  aria-selected={i === current}
                  className={i === current ? "is-active" : undefined}
                  // Before the input's blur closes the list.
                  onMouseDown={(e) => e.preventDefault()}
                  onMouseEnter={() => setActive(i)}
                  onClick={() => pick(o)}
                >
                  {o.name}
                  {o.paused && <span className="badge badge-inactive">{o.notStarted ? t.mailcrm.campaigns.state.notStarted : t.mailcrm.campaigns.state.paused}</span>}
                </li>
              ))
            )}
          </ul>
        )}
      </div>
      {selected.length > 0 && (
        <div className="mc-chips" role="group" aria-label={a.includedLabel}>
          {selected.map((c) => (
            <span key={c.id} className="mc-filter-chip">
              {c.name}
              <button
                type="button"
                className="mc-icon-btn"
                aria-label={format(a.removeCampaign, { name: c.name })}
                onClick={() => onChange(selected.filter((x) => x.id !== c.id))}
              >
                <Icon name="x" size={12} />
              </button>
            </span>
          ))}
          <button type="button" className="mc-danger-link" onClick={() => onChange([])}>
            {a.clearCampaigns}
          </button>
        </div>
      )}
    </div>
  );
}
