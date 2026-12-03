// Tailwind v4 for WACRM only (docs/wacrm.md). The panel's own app/(admin)/globals.css is plain CSS
// with no Tailwind at-rules, so the plugin leaves it alone; app/(wacrm)/wacrm.css is the one file
// that imports Tailwind, and it scans only WACRM's folders (`source(none)` + `@source`).
const config = {
  plugins: {
    "@tailwindcss/postcss": {},
  },
};

export default config;
