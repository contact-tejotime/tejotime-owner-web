/**
 * The accent catalog: ONE entry since 2026-12-04, when WACRM took the admin panel's colours (client;
 * docs/wacrm.md §11.1). The CRM had five accents (violet, emerald, cobalt, amber, rose) behind a
 * picker that is gone, so it was always violet.
 *
 * The colours live in `src/app/(wacrm)/wacrm.css`, in the light and dark MODE blocks, copied from
 * `src/app/(admin)/globals.css`. No CSS keys off `data-theme` any more; the boot script still writes
 * it, and a browser that saved "violet" falls back to this default because the id is unknown.
 */

export const THEME_IDS = ["tejotime"] as const;

export type ThemeId = (typeof THEME_IDS)[number];

export const DEFAULT_THEME: ThemeId = "tejotime";

export const STORAGE_KEY = "wacrm.theme";

/**
 * MODE — the light/dark dimension, orthogonal to the accent theme.
 *
 * The CSS variables live in `src/app/(wacrm)/wacrm.css` under
 * `html[data-mode="..."]` blocks (neutral surfaces only). Applied
 * at runtime via `document.documentElement.dataset.mode`.
 *
 * WACRM opens in LIGHT mode (client, 2026-12-03); the CRM opened in
 * dark. The header's moon/sun button still switches, and the choice
 * is kept per device.
 *
 * Persisted under its own localStorage key. Both modes use the admin
 * panel's slate and blue (wacrm.css).
 */
export const MODES = ["light", "dark"] as const;

export type Mode = (typeof MODES)[number];

export const DEFAULT_MODE: Mode = "light";

/**
 * Was "wacrm.mode" while dark was the default. Renamed with the switch to light so a choice saved
 * then (often just a click on the toggle while trying it out) doesn't keep a browser in dark: every
 * browser starts in light once, and a choice made from now on is kept as before.
 */
export const MODE_STORAGE_KEY = "wacrm.mode.v2";

export function isMode(value: unknown): value is Mode {
  return (
    typeof value === "string" && (MODES as ReadonlyArray<string>).includes(value)
  );
}

export interface ThemeMeta {
  id: ThemeId;
  name: string;
  tagline: string;
  /**
   * Static swatch color for the picker chip. Hard-coded so the boot
   * script / picker cards don't need a getComputedStyle round trip
   * before the page settles. Must mirror light mode's `--primary`
   * in wacrm.css.
   */
  swatch: string;
}

export const THEMES: ReadonlyArray<ThemeMeta> = [
  {
    id: "tejotime",
    name: "TejoTime",
    tagline: "The admin panel's blue.",
    swatch: "#2563eb",
  },
];

export function isThemeId(value: unknown): value is ThemeId {
  return (
    typeof value === "string" &&
    (THEME_IDS as ReadonlyArray<string>).includes(value)
  );
}
