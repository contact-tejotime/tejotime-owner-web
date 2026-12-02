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
// Plain Node, no dependencies. Exits 1 and lists every offending line.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const DIRS = ["admin-panel/src/wacrm", "admin-panel/src/app/(wacrm)"];
const SCREENS = "dashboard|inbox|notifications|contacts|pipelines|broadcasts|settings|automations|flows|agents";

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

if (problems) {
  console.error(`\ncheck:wacrm — ${problems} problem(s) in ${checked} files.`);
  process.exit(1);
}
console.log(`check:wacrm — ${checked} files clean.`);
