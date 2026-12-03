// Self-check for lib/date-only.ts (npm run test:wacrm-dates from the repo root): no runner, no
// imports beyond the file under test, exits 1 on any failure.
//
// It runs in New York on purpose. West of UTC, `new Date("2026-12-20")` is the evening of the 19th,
// which is the day the deal card used to print for a deal closing on the 20th.
process.env.TZ = "America/New_York";

import { monthGrid, parseDateOnly, toDateOnly } from "../date-only";

let failed = 0;
let passed = 0;
function eq(actual: unknown, expected: unknown, what: string) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) passed++;
  else {
    failed++;
    console.error(`FAIL ${what}\n  expected ${e}\n  actual   ${a}`);
  }
}

eq(new Date("2026-12-20").getDate(), 19, "the trap is real here: a UTC parse lands on the 19th");
const d = parseDateOnly("2026-12-20");
eq(d && [d.getFullYear(), d.getMonth() + 1, d.getDate()], [2026, 12, 20], "parseDateOnly keeps the 20th");
eq(d && d.toLocaleDateString("en", { month: "short", day: "numeric", year: "numeric" }), "Dec 20, 2026", "and prints the 20th");
eq(toDateOnly(new Date(2026, 11, 20, 23, 59)), "2026-12-20", "toDateOnly reads the local day, late evening included");
eq(toDateOnly(new Date(2026, 0, 5)), "2026-01-05", "months and days are zero-padded");
eq(toDateOnly(parseDateOnly("2028-02-29")!), "2028-02-29", "a leap day round-trips");

for (const bad of ["2026-02-30", "2027-02-29", "2026-13-01", "2026-00-10", "20-02-2026", "2026-1-5", "", null, undefined]) {
  eq(parseDateOnly(bad), null, `not a date: ${JSON.stringify(bad)}`);
}

// December 2026 starts on a Tuesday: the grid opens on Sunday 29 November and runs 42 days.
const grid = monthGrid(new Date(2026, 11, 15)).map(toDateOnly);
eq(grid.length, 42, "six weeks");
eq(grid[0], "2026-11-29", "starts on the Sunday before the 1st");
eq(grid[2], "2026-12-01", "the 1st is a Tuesday");
eq(grid[41], "2027-01-09", "and ends 41 days later");
eq(new Set(grid).size, 42, "no day twice, even across a daylight-saving change");
// March 2026 holds New York's spring-forward (8 March): every day still once, in order.
const march = monthGrid(new Date(2026, 2, 1)).map(toDateOnly);
eq(march.indexOf("2026-03-08") - march.indexOf("2026-03-07"), 1, "the daylight-saving day follows the day before it");
// A month that starts on Sunday opens on its own 1st.
eq(monthGrid(new Date(2026, 1, 10)).map(toDateOnly)[0], "2026-02-01", "February 2026 opens on Sunday the 1st");

console.log(`date-only: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
