"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { t, format } from "@/i18n";
import { formatDayShort } from "@/lib/format";
import { dayHeading } from "@/components/mailcrm/campaign-utils";
import { zoomWindow, type ZoomWindow } from "@/components/mailcrm/analytics-utils";
import type { DayTotals } from "@/components/mailcrm/types";
import { AXIS_INK, CHART_HEIGHT, GRID_INK, MC_SERIES, TOOLTIP_STYLE } from "./chart-theme";

/** The six lines (Quickly's chart). The day's opened and clicked email counts feed the rates, not the chart. */
type SeriesKey = keyof Pick<DayTotals, "sent" | "totalOpens" | "uniqueOpens" | "totalClicks" | "uniqueClicks" | "totalReplies">;

interface Series {
  key: SeriesKey;
  label: () => string;
  color: string;
  dashed: boolean;
}

/** The fixed series order: the legend, the tooltip and the table all follow it. */
const SERIES: Series[] = [
  { key: "sent", label: () => t.mailcrm.analytics.series.sent, color: MC_SERIES.sent, dashed: false },
  { key: "totalOpens", label: () => t.mailcrm.analytics.series.totalOpens, color: MC_SERIES.opens, dashed: false },
  { key: "uniqueOpens", label: () => t.mailcrm.analytics.series.uniqueOpens, color: MC_SERIES.opens, dashed: true },
  { key: "totalClicks", label: () => t.mailcrm.analytics.series.totalClicks, color: MC_SERIES.clicks, dashed: false },
  { key: "uniqueClicks", label: () => t.mailcrm.analytics.series.uniqueClicks, color: MC_SERIES.clicks, dashed: true },
  { key: "totalReplies", label: () => t.mailcrm.analytics.series.totalReplies, color: MC_SERIES.replies, dashed: false },
];

const DASH = "5 4";

function LineKey({ color, dashed }: { color: string; dashed: boolean }) {
  return (
    <svg className="mc-line-key" width="18" height="8" aria-hidden="true">
      <line x1="1" y1="4" x2="17" y2="4" stroke={color} strokeWidth={2} strokeLinecap="round" strokeDasharray={dashed ? "4 3" : undefined} />
    </svg>
  );
}

interface TipProps {
  active?: boolean;
  payload?: readonly { dataKey?: unknown; value?: unknown }[];
  label?: unknown;
  shown: Series[];
}

/** One readout for every line at the hovered day: the value leads, the name follows. */
function ActivityTip({ active, payload, label, shown }: TipProps) {
  if (!active || !payload?.length) return null;
  return (
    <div style={{ ...TOOLTIP_STYLE, background: "#fff" }} className="mc-chart-tip">
      <div className="mc-chart-tip-date">{dayHeading(String(label))}</div>
      {shown.map((s) => {
        const p = payload.find((x) => x.dataKey === s.key);
        if (!p) return null;
        return (
          <div key={s.key} className="mc-chart-tip-row">
            <LineKey color={s.color} dashed={s.dashed} />
            <strong>{Number(p.value ?? 0).toLocaleString("en-IN")}</strong>
            <span>{s.label()}</span>
          </div>
        );
      })}
    </div>
  );
}

/**
 * Daily email activity (Quickly's analytics chart): six lines, one per measure. The legend turns a
 * line on and off; a line that is zero all through starts off. Ctrl/⌘ + scroll (or a trackpad
 * pinch) zooms around the day under the pointer, down to 3 days, as do the + and − buttons; a plain
 * scroll still scrolls the page (Quickly took every scroll over the chart). The table under the
 * chart holds every figure, so nothing depends on hovering or on telling colours apart.
 *
 * `rangeKey` names the dates and filters: when it changes, the zoom starts over.
 */
export default function McActivityChart({ data, rangeKey }: { data: DayTotals[]; rangeKey: string }) {
  const a = t.mailcrm.analytics;
  // null = not touched yet: a line is off while it is zero all through.
  const [toggled, setToggled] = useState<Record<SeriesKey, boolean> | null>(null);
  const [zoom, setZoom] = useState<{ key: string; win: ZoomWindow } | null>(null);
  const plotRef = useRef<HTMLDivElement | null>(null);
  const pivotRef = useRef<number | null>(null);

  const allZero = useMemo(() => {
    const out = {} as Record<SeriesKey, boolean>;
    for (const s of SERIES) out[s.key] = data.every((d) => d[s.key] === 0);
    return out;
  }, [data]);
  const hidden = toggled ?? allZero;
  // Nothing in the range at all: show every line (flat), so the chart doesn't look broken.
  const nothing = SERIES.every((s) => allZero[s.key]);
  const shown = SERIES.filter((s) => nothing || !hidden[s.key]);

  const full: ZoomWindow = { start: 0, end: Math.max(0, data.length - 1) };
  const win = zoom && zoom.key === rangeKey && zoom.win.end < data.length ? zoom.win : full;
  const zoomed = win.start !== full.start || win.end !== full.end;
  const visible = data.slice(win.start, win.end + 1);

  const winRef = useRef(win);
  const lengthRef = useRef(data.length);
  const keyRef = useRef(rangeKey);
  useEffect(() => {
    winRef.current = win;
    lengthRef.current = data.length;
    keyRef.current = rangeKey;
  });

  const zoomBy = (zoomIn: boolean, pivot?: number | null) =>
    setZoom({ key: keyRef.current, win: zoomWindow(winRef.current, lengthRef.current, zoomIn, pivot) });

  // A wheel listener that may cancel the page's own zoom has to be registered by hand (React's is passive).
  useEffect(() => {
    const el = plotRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.deltaY === 0) return;
      e.preventDefault();
      setZoom({ key: keyRef.current, win: zoomWindow(winRef.current, lengthRef.current, e.deltaY < 0, pivotRef.current) });
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  const toggle = (key: SeriesKey) => setToggled({ ...hidden, [key]: !hidden[key] });
  const first = visible[0]?.date;
  const last = visible[visible.length - 1]?.date;

  return (
    <div className="mc-activity">
      <div className="mc-chart-bar">
        <div className="mc-legend" role="group" aria-label={a.legendLabel}>
          {SERIES.map((s) => {
            const on = nothing || !hidden[s.key];
            return (
              <button key={s.key} type="button" className={`mc-legend-item ${on ? "" : "is-off"}`} aria-pressed={on} onClick={() => toggle(s.key)} disabled={nothing}>
                <LineKey color={s.color} dashed={s.dashed} />
                {s.label()}
              </button>
            );
          })}
        </div>
        <div className="mc-zoom" role="group" aria-label={a.zoomLabel}>
          <button type="button" className="btn-ghost btn-small" onClick={() => zoomBy(true)} disabled={data.length <= 3 || win.end - win.start + 1 <= 3} aria-label={a.zoomIn}>
            +
          </button>
          <button type="button" className="btn-ghost btn-small" onClick={() => zoomBy(false)} disabled={!zoomed} aria-label={a.zoomOut}>
            −
          </button>
          {zoomed && (
            <button type="button" className="btn-ghost btn-small" onClick={() => setZoom(null)}>
              {a.resetZoom}
            </button>
          )}
        </div>
      </div>
      <div
        ref={plotRef}
        className="mc-plot"
        role="img"
        aria-label={first && last ? format(a.chartLabel, { from: dayHeading(first), to: dayHeading(last) }) : a.chartTitle}
      >
        <ResponsiveContainer width="100%" height={CHART_HEIGHT}>
          <LineChart
            data={visible}
            margin={{ top: 8, right: 12, bottom: 0, left: 0 }}
            onMouseMove={(state) => {
              const i = state?.activeTooltipIndex;
              pivotRef.current = i === undefined || i === null ? null : win.start + Number(i);
            }}
            onMouseLeave={() => {
              pivotRef.current = null;
            }}
          >
            <CartesianGrid stroke={GRID_INK} vertical={false} />
            <XAxis dataKey="date" tickFormatter={formatDayShort} tick={{ fontSize: 12, fill: AXIS_INK }} tickLine={false} axisLine={false} minTickGap={28} />
            <YAxis
              allowDecimals={false}
              domain={[0, (max: number) => Math.max(4, max)]}
              tick={{ fontSize: 12, fill: AXIS_INK }}
              tickLine={false}
              axisLine={false}
              width={44}
            />
            <Tooltip
              cursor={{ stroke: AXIS_INK, strokeWidth: 1 }}
              content={(p) => <ActivityTip active={p.active} payload={p.payload} label={p.label} shown={shown} />}
            />
            {shown.map((s) => (
              <Line
                key={s.key}
                type="monotone"
                dataKey={s.key}
                name={s.label()}
                stroke={s.color}
                strokeWidth={2}
                strokeDasharray={s.dashed ? DASH : undefined}
                strokeLinecap="round"
                strokeLinejoin="round"
                dot={false}
                activeDot={{ r: 4, stroke: "#fff", strokeWidth: 2 }}
                isAnimationActive={false}
              />
            ))}
          </LineChart>
        </ResponsiveContainer>
      </div>
      <p className="hint mc-chart-hint">{nothing ? a.nothingInRange : a.zoomHint}</p>
      <details className="mc-chart-table">
        <summary>{a.dailyFigures}</summary>
        <div className="table-wrap">
          <table className="store-table">
            <thead>
              <tr>
                <th>{a.date}</th>
                {SERIES.map((s) => (
                  <th key={s.key} className="mc-num">
                    {s.label()}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {data.map((d) => (
                <tr key={d.date}>
                  <td className="mc-nowrap">{dayHeading(d.date)}</td>
                  {SERIES.map((s) => (
                    <td key={s.key} className="mc-num">
                      {d[s.key].toLocaleString("en-IN")}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </div>
  );
}
