// Self-check for realtime/dedupe.ts (npm run test:wacrm-events from the repo root): no runner, no
// imports beyond the file under test, exits 1 on the first failure.
import { ChangeTracker, nextPollDelay } from "../dedupe";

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

const t0 = Date.parse("2026-12-02T10:00:00.000Z");
const iso = (ms: number) => new Date(t0 + ms).toISOString();
const types = (cs: { eventType: string }[]) => cs.map((c) => c.eventType);

{
  const tr = new ChangeTracker();
  const msg = { id: "m1", created_at: iso(1000), updated_at: iso(1000) };
  eq(types(tr.changes("message", [msg], t0)), ["INSERT"], "a new row inside the window is an INSERT");
  eq(types(tr.changes("message", [msg], t0)), [], "the same version again (the overlap) is dropped");
  const delivered = { ...msg, updated_at: iso(3000) };
  eq(types(tr.changes("message", [delivered], t0 + 2000)), ["UPDATE"], "a newer version of a known row is an UPDATE");
  eq(types(tr.changes("message", [msg], t0 + 2000)), [], "an older version after a newer one is ignored");
}
{
  const tr = new ChangeTracker();
  const old = { id: "c1", created_at: iso(-86_400_000), updated_at: iso(5000) };
  eq(types(tr.changes("conversation", [old], t0)), ["UPDATE"], "a row created before the window is an UPDATE even the first time");
}
{
  const tr = new ChangeTracker();
  const r = { id: "r1", created_at: iso(0), updated_at: iso(0), deleted_at: null as string | null };
  eq(types(tr.changes("reaction", [r], t0)), ["INSERT"], "a reaction added");
  eq(types(tr.changes("reaction", [{ ...r, updated_at: iso(4000), deleted_at: iso(4000) }], t0 + 2000)), ["DELETE"], "a reaction taken back is a DELETE");
}
{
  const tr = new ChangeTracker();
  const a = { id: "x", created_at: iso(0), updated_at: iso(0) };
  eq(types(tr.changes("message", [a], t0)), ["INSERT"], "kinds are kept apart (1)");
  eq(types(tr.changes("conversation", [a], t0)), ["INSERT"], "kinds are kept apart (2): same id, other table");
}
{
  const tr = new ChangeTracker(3);
  for (const id of ["a", "b", "c", "d"]) tr.changes("m", [{ id, created_at: iso(0), updated_at: iso(0) }], t0);
  eq(tr.size, 3, "the memory is bounded");
  eq(types(tr.changes("m", [{ id: "a", created_at: iso(0), updated_at: iso(0) }], t0)), ["INSERT"], "the oldest is forgotten first");
  eq(types(tr.changes("m", [{ id: "d", created_at: iso(0), updated_at: iso(0) }], t0)), [], "the newest is still remembered");
}
{
  const tr = new ChangeTracker();
  tr.remember("message:m9", iso(1000));
  eq(types(tr.changes("message", [{ id: "m9", created_at: iso(1000), updated_at: iso(1000) }], t0)), [], "a row the screen already has is not delivered again");
}
eq(nextPollDelay(true, 0), 2000, "visible: every 2 s");
eq(nextPollDelay(false, 0), 15000, "hidden: every 15 s");
eq(nextPollDelay(true, 2), 8000, "errors back off");
eq(nextPollDelay(true, 50), 60000, "the back-off is capped at a minute");

console.log(`${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
