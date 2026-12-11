/**
 * Shared chart constants. The two series hues are the brand pair from
 * globals.css (--blue-600, teal) — validated for CVD separation and ≥3:1
 * contrast on the white card surface. Text always wears ink tokens, never
 * the series color.
 */
export const SERIES_1 = "#2563eb"; // blue-600 — primary series
export const SERIES_2 = "#0d9488"; // teal — second slice only
/**
 * MailCRM's activity chart (docs/mailcrm.md §Analytics): four hue families in this fixed order:
 * sent, opens, clicks, replies. Unique opens and clicks share their family's hue with a dashed
 * stroke. Checked with the dataviz validator (light, on #ffffff): worst adjacent CVD ΔE 11.0, worst
 * normal-vision ΔE 26.4. The orange is 2.88:1 on white, below 3:1, so the legend names every line
 * and the "Daily figures" table carries every value.
 */
export const MC_SERIES = { sent: SERIES_1, opens: "#f47230", clicks: SERIES_2, replies: "#6a4ce2" } as const;
export const GRID_INK = "#e2e8f0"; // gray-200
export const AXIS_INK = "#64748b"; // gray-500
export const CHART_HEIGHT = 260;

/** One style object so every Recharts tooltip looks like the panel's cards. */
export const TOOLTIP_STYLE = {
  fontSize: 12,
  borderRadius: 10,
  border: "1px solid #e2e8f0",
  boxShadow: "0 4px 12px rgba(15, 23, 42, 0.08)",
  padding: "8px 10px",
} as const;
