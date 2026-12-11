// Guard for WACRM's code in the admin panel (docs/wacrm.md): `npm run check:wacrm`.
//
// WACRM's screens were moved from a Supabase app, and three habits of that app break silently here:
//
//   1. an `@supabase/*` import (or the old `lib/supabase` client) — there is no Supabase any more;
//   2. a `fetch("/api/...")` that is not `/api/wacrm/...` — it would hit another admin endpoint
//      (or WhatsApp Messaging's proxy) instead of WACRM's, and get a 404 or the wrong data;
//   3. an in-app link to a CRM screen without the `/wacrm` prefix (`href="/inbox"`) — it would leave
//      WACRM for an admin page that does not exist.
//
// And one check of its look (client, 2026-12-04: WACRM wears the admin panel's colours):
//
//   4. WACRM's light colours (`app/(wacrm)/wacrm.css`, `html[data-mode="light"]`) are a hand-copy of
//      the admin panel's (`app/(admin)/globals.css`, `:root`). The two root layouts never share a
//      stylesheet, so nothing else notices when one side changes; this lists every pair that differs.
//
// Plain Node, no dependencies. Exits 1 and lists every offending line.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const DIRS = ["admin-panel/src/wacrm", "admin-panel/src/app/(wacrm)"];
const SCREENS = "dashboard|inbox|notifications|contacts|pipelines|broadcasts|campaigns|settings|automations|flows|agents";

const RULES = [
  { name: "Supabase import", re: /from\s+["'](?:@supabase\/[^"']+|@wacrm\/lib\/supabase[^"']*)["']/ },
  // The one exception: signing out goes through the panel's own logout.
  { name: "fetch outside /api/wacrm", re: /fetch\(\s*[`"']\/api\/(?!wacrm\/|admin-auth\/logout["'`])/ },
  { name: "link to a CRM screen without /wacrm", re: new RegExp(`(?:href|push|replace|redirect)\\s*[=(]\\s*\\{?\\s*[\`"']\\/(?:${SCREENS})(?=[/?#"'\`])`) },
];

function* files(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) {
      if (name === "node_modules" || name === "__tests__") continue;
      yield* files(p);
    } else if (/\.(ts|tsx|mjs|js)$/.test(name)) yield p;
  }
}

let problems = 0;
let checked = 0;
for (const d of DIRS) {
  for (const file of files(join(root, d))) {
    checked++;
    const lines = readFileSync(file, "utf8").split(/\r?\n/);
    lines.forEach((line, i) => {
      if (/^\s*(\/\/|\*)/.test(line)) return;
      for (const rule of RULES) {
        if (rule.re.test(line)) {
          problems++;
          console.error(`${relative(root, file)}:${i + 1}  ${rule.name}\n    ${line.trim()}`);
        }
      }
    });
  }
}

// ---- 4. The palette: WACRM's light block against the admin panel's :root ----

// WACRM token ← the admin token it copies. The admin side may be a var() chain
// (`--surface-page: var(--gray-50)`), which is followed to its value.
const PALETTE = [
  ["--background", "--surface-page"],
  ["--card", "--surface-card"],
  ["--popover", "--surface-card"],
  ["--sidebar", "--surface-card"],
  ["--foreground", "--text-strong"],
  ["--card-foreground", "--text-strong"],
  ["--secondary-foreground", "--text-body"],
  ["--sidebar-foreground", "--text-body"],
  ["--muted-foreground", "--text-muted"],
  ["--muted", "--surface-hover"],
  ["--border", "--border-subtle"],
  ["--sidebar-border", "--border-subtle"],
  ["--input", "--border-default"],
  ["--primary", "--primary"],
  ["--primary-hover", "--primary-hover"],
  ["--primary-soft", "--primary-soft"],
  // The admin's active nav item (`.nav-link.active`: --primary-soft on --primary-active).
  ["--sidebar-accent", "--primary-soft"],
  ["--sidebar-accent-foreground", "--primary-active"],
  ["--chart-1", "--primary"],
  // The admin charts' second series (components/charts/chart-theme.ts SERIES_2).
  ["--chart-2", "--teal-600"],
  ["--status-good", "--success"],
  ["--status-warning", "--warning"],
  ["--status-critical", "--error"],
];

const ADMIN_CSS = "admin-panel/src/app/(admin)/globals.css";
const WACRM_CSS = "admin-panel/src/app/(wacrm)/wacrm.css";

/** The `--name: value` declarations of the first top-level rule whose selector line is `selector {`. */
function declarations(path, selector) {
  const css = readFileSync(join(root, path), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const at = css.search(new RegExp(`^${selector.replace(/[[\]"().*+?^$|\\]/g, "\\$&")}\\s*\\{`, "m"));
  if (at === -1) return null;
  const body = css.slice(css.indexOf("{", at) + 1, css.indexOf("}", at));
  const out = new Map();
  for (const m of body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) out.set(m[1], m[2].trim());
  return out;
}

/** Lower-case, `#fff` → `#ffffff`, whitespace collapsed: the same colour written two ways matches. */
function norm(v) {
  const s = v.trim().toLowerCase().replace(/\s+/g, " ");
  const short = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/.exec(s);
  return short ? `#${short[1]}${short[1]}${short[2]}${short[2]}${short[3]}${short[3]}` : s;
}

function resolve(vars, name, seen = new Set()) {
  if (seen.has(name)) return null;
  seen.add(name);
  const v = vars.get(name);
  if (v === undefined) return null;
  const ref = /^var\(\s*(--[\w-]+)\s*\)$/.exec(v.trim());
  return ref ? resolve(vars, ref[1], seen) : v;
}

const admin = declarations(ADMIN_CSS, ":root");
const wacrm = declarations(WACRM_CSS, 'html[data-mode="light"]');
let paletteProblems = 0;
if (!admin || !wacrm) {
  paletteProblems++;
  console.error(`palette: could not find ${!admin ? `:root in ${ADMIN_CSS}` : `html[data-mode="light"] in ${WACRM_CSS}`}`);
} else {
  for (const [ours, theirs] of PALETTE) {
    const want = resolve(admin, theirs);
    const have = wacrm.get(ours);
    if (want == null || have == null) {
      paletteProblems++;
      console.error(`palette: ${want == null ? `${theirs} missing from ${ADMIN_CSS}` : `${ours} missing from ${WACRM_CSS}`}`);
    } else if (norm(want) !== norm(have)) {
      paletteProblems++;
      console.error(`palette: ${WACRM_CSS} ${ours} is ${have}, but ${ADMIN_CSS} ${theirs} is ${want}`);
    }
  }
}
problems += paletteProblems;

if (problems) {
  console.error(`\ncheck:wacrm — ${problems} problem(s) in ${checked} files and the palette.`);
  process.exit(1);
}
console.log(`check:wacrm — ${checked} files clean; the palette matches the admin panel (${PALETTE.length} colours).`);
