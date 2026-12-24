// Self-check for the panel's Campaigns code against the backend (npm run test:wacrm-campaigns from
// the repo root): no runner, exits 1 on any failure.
//   1. lib/campaign-batches.ts, the panel's hand copy of splitBatches / estimatedDays, against the
//      backend's own (backend/src/lib/wacrm-campaign.ts) over one case table: the wizard's preview
//      must say exactly what the server will do.
//   2. lib/campaign-schedule.ts, the panel's hand copy of the batch-time rules (Batch 1 today at
//      10:00 or tomorrow once 10:00 has passed, a day apart; "Reschedule the rest"; fitting a
//      schedule to a new batch count), against the backend's over zones, daylight saving and the
//      instants either side of 10:00 and of midnight: the wizard shows what the server will store.
//   3. Every request body the panel builds (lib/campaign-requests.ts) through the route's own
//      definition (backend/src/modules/wacrm/campaigns.schemas.ts), which is `.strict()`. The
//      Contacts step once sent `templateId` for `template_id`, and both of its calls were a 400
//      ("Could not load the stores"): nothing else compiles the two sides together.
//   4. lib/whatsapp/template-slots.ts, the panel's hand copy of templateVariableSlots (the text
//      header's, the body's and each URL button's variable, and the keys they are stored under),
//      against the backend's (backend/src/lib/wacrm-templates.ts): the Personalize step must list
//      exactly the slots the server will insist on (client, 2026-12-24).
//
// The backend's files are loaded at run time, by paths TypeScript does not follow: this file is
// type-checked by the admin panel's build, which runs from admin-panel/ alone (CLAUDE.md §1) and
// has no backend/ next to it. The root script runs it from backend/, which is those paths' base
// (and where zod resolves from).

import { batchSizesLabel, estimatedDays, splitBatches } from "../campaign-batches";
import {
  addDays,
  defaultSchedule,
  extendSchedule,
  firstBatchDate,
  fitSchedule,
  isCalendarDate,
  localNow,
  rescheduleFrom,
  scheduleNotes,
  type BatchSlot,
  type ScheduleEntry,
} from "../campaign-schedule";
import { templateVariableSlots, type SlotTemplate } from "../whatsapp/template-slots";
import {
  audienceBody,
  createCampaignBody,
  editNumberBody,
  retryBody,
  scheduleBody,
  sendBatchBody,
  updateCampaignBody,
  type NewCampaign,
} from "../campaign-requests";

interface ServerCopy {
  splitBatches(total: number, size: number): number[];
  estimatedDays(batches: readonly number[], dailyCap: number): number;
  addDays(date: string, n: number): string;
  isCalendarDate(value: string): boolean;
  firstBatchDate(tz: string, now: Date, time?: string): string;
  defaultSchedule(count: number, tz: string, now: Date, time?: string): BatchSlot[];
  rescheduleFrom(list: readonly ScheduleEntry[], i: number): ScheduleEntry[];
  extendSchedule(list: readonly ScheduleEntry[], count: number): ScheduleEntry[];
  instantToLocal(at: Date, tz: string): BatchSlot;
}

/** The part of a zod schema this needs, so the panel's build needs no zod types. */
interface Schema {
  safeParse(v: unknown): { success: boolean; error?: { issues: { path: (string | number)[]; message: string }[] } };
}
type ServerSchemas = Record<
  "audienceBody" | "createBody" | "updateBody" | "scheduleBody" | "sendBody" | "retryBody" | "editNumberBody",
  Schema
>;

let failed = 0;
let passed = 0;
/** The route takes this body: what the panel sends is what the server reads. */
function accepts(schema: Schema, body: unknown, what: string) {
  const r = schema.safeParse(body);
  if (r.success) passed++;
  else {
    failed++;
    const issues = (r.error?.issues ?? []).map((i) => `${i.path.join(".") || "(body)"}: ${i.message}`).join("; ");
    console.error(`FAIL ${what}\n  body   ${JSON.stringify(body)}\n  server ${issues}`);
  }
}

function eq(actual: unknown, expected: unknown, what: string) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) passed++;
  else {
    failed++;
    console.error(`FAIL ${what}\n  expected ${e}\n  actual   ${a}`);
  }
}

async function main() {
  const serverPath = `${process.cwd()}/src/lib/wacrm-campaign.ts`;
  let server: ServerCopy;
  try {
    server = (await import(serverPath)) as ServerCopy;
  } catch (err) {
    console.error(`Could not load the backend's copy at ${serverPath}: run this with npm run test:wacrm-campaigns.`, err);
    process.exit(1);
  }

  eq(splitBatches(1100, 200), [200, 200, 200, 200, 200, 100], "1,100 at 200: Batches 1–6, the last 100");
  eq(splitBatches(1000, 200), [200, 200, 200, 200, 200], "an exact multiple has no short batch");
  eq(splitBatches(50, 200), [50], "fewer stores than a batch: one batch");
  eq(splitBatches(0, 200), [], "no stores, no batches");
  eq(splitBatches(3, 1), [1, 1, 1], "a batch of 1");
  eq(splitBatches(10, 0), [], "the panel shows nothing for a size the server refuses");
  eq(splitBatches(10, 2.5), [], "…or a fraction");

  const cases: [number, number][] = [
    [1100, 200], [1000, 200], [50, 200], [0, 200], [3, 1], [5000, 5000], [4999, 7], [201, 200], [1, 1],
  ];
  for (const [total, size] of cases) {
    eq(splitBatches(total, size), server.splitBatches(total, size), `same split as the server: ${total} at ${size}`);
    for (const cap of [1, 50, 200, 250, 1000]) {
      const b = splitBatches(total, size);
      eq(estimatedDays(b, cap), server.estimatedDays(b, cap), `same days as the server: ${total} at ${size}, cap ${cap}`);
    }
  }

  eq(estimatedDays([200, 200, 200, 200, 200, 100], 200), 6, "one batch a day at a cap of 200");
  eq(estimatedDays([200, 200, 100], 100), 5, "a 200 batch over a cap of 100 takes two days");
  eq(batchSizesLabel([200, 200, 200, 200, 200, 100]), "200, 200, 200, 200, 200, 100", "the preview lists every size");
  eq(batchSizesLabel(splitBatches(1100, 1000)), "1,000, 100", "with thousands separators");
  eq(
    batchSizesLabel(splitBatches(1500, 100)),
    "100, 100, 100, 100, 100, 100, 100, 100, 100, 100, 100, …, 100",
    "a long list is cut",
  );

  // ── Batch times ─────────────────────────────────────────────────────────────────────────────
  const zones = ["Asia/Kolkata", "America/New_York", "Europe/London", "UTC", "Pacific/Auckland"];
  const instants = [
    "2026-12-11T04:29:00Z", // 09:59 in Kolkata
    "2026-12-11T04:30:00Z", // 10:00 in Kolkata
    "2026-12-11T09:30:00Z", // 15:00 in Kolkata
    "2026-12-11T18:29:00Z", // 23:59 in Kolkata
    "2026-12-11T18:30:00Z", // 00:00 on the 12th in Kolkata
    "2026-12-11T14:59:00Z", // 09:59 in New York
    "2026-12-11T15:00:00Z", // 10:00 in New York
    "2027-03-14T06:59:00Z", // New York, just before spring forward
    "2027-03-14T13:59:00Z", // 09:59 EDT
    "2027-03-14T14:00:00Z", // 10:00 EDT
    "2027-11-07T14:59:00Z", // 09:59 EST, the day clocks go back
    "2026-12-31T22:00:00Z", // New Year's Day already in Auckland
  ];
  for (const tz of zones) {
    for (const at of instants) {
      const now = new Date(at);
      eq(localNow(tz, now), server.instantToLocal(now, tz), `the same local clock: ${tz} at ${at}`);
      for (const time of ["10:00", "07:30", "23:59"]) {
        eq(firstBatchDate(tz, now, time), server.firstBatchDate(tz, now, time), `same Batch 1 day: ${tz} at ${at}, ${time}`);
      }
      eq(defaultSchedule(4, tz, now), server.defaultSchedule(4, tz, now), `same default schedule: ${tz} at ${at}`);
    }
  }
  eq(firstBatchDate("Asia/Kolkata", new Date("2026-12-11T04:29:00Z")), "2026-12-11", "09:59: Batch 1 is today");
  eq(firstBatchDate("Asia/Kolkata", new Date("2026-12-11T04:30:00Z")), "2026-12-12", "10:00 has come: Batch 1 is tomorrow");
  eq(
    defaultSchedule(3, "Asia/Kolkata", new Date("2026-12-11T02:30:00Z")),
    [
      { date: "2026-12-11", time: "10:00" },
      { date: "2026-12-12", time: "10:00" },
      { date: "2026-12-13", time: "10:00" },
    ],
    "10:00, a day apart",
  );
  for (const [date, n] of [["2026-12-30", 3], ["2028-02-28", 1], ["2026-03-01", -1], ["2026-12-11", 0]] as const) {
    eq(addDays(date, n), server.addDays(date, n), `same day arithmetic: ${date} + ${n}`);
  }
  for (const date of ["2026-12-11", "2028-02-29", "2026-02-30", "2026-13-01", "11-12-2026", ""]) {
    eq(isCalendarDate(date), server.isCalendarDate(date), `same calendar check: "${date}"`);
  }
  const lists: ScheduleEntry[][] = [
    [{ date: "2026-12-11", time: "10:00" }, { date: "2026-12-20", time: "11:30" }, null, { date: "2026-12-12", time: "10:00" }],
    [null, { date: "2026-12-11", time: "09:00" }],
    [{ date: "2026-12-11", time: "10:00" }, null],
    [],
    [null, null],
  ];
  for (const list of lists) {
    for (let i = 0; i < list.length; i++) {
      eq(rescheduleFrom(list, i), server.rescheduleFrom(list, i), `same "Reschedule the rest": from ${i} of ${JSON.stringify(list)}`);
    }
    for (const count of [0, 1, 2, 5]) {
      eq(extendSchedule(list, count), server.extendSchedule(list, count), `same fit to ${count}: ${JSON.stringify(list)}`);
    }
  }
  const opened = new Date("2026-12-11T02:30:00Z");
  eq(fitSchedule([], 2, "Asia/Kolkata", opened), defaultSchedule(2, "Asia/Kolkata", opened), "no edits: the defaults");
  eq(fitSchedule([null], 2, "Asia/Kolkata", opened), [null, null], "edited to by hand: a new batch is by hand too");

  // Why a batch may not go at its time. Batches don't wait for each other (client 2026-12-14): the
  // only note is a time that has passed, for every batch it applies to.
  const nowLocal = { date: "2026-12-12", time: "12:00" };
  eq(
    scheduleNotes(
      [
        { entry: { date: "2026-12-11", time: "10:00" }, gone: false },
        { entry: { date: "2026-12-12", time: "10:00" }, gone: false },
        { entry: { date: "2026-12-14", time: "10:00" }, gone: false },
      ],
      nowLocal,
    ),
    [{ kind: "passed" }, { kind: "passed" }, null],
    "two passed times: both go at once",
  );
  eq(
    scheduleNotes(
      [
        { entry: { date: "2026-12-11", time: "10:00" }, gone: true },
        { entry: null, gone: false },
        { entry: { date: "2026-12-20", time: "10:00" }, gone: false },
      ],
      nowLocal,
    ),
    [null, null, null],
    "a batch after a by-hand one does not wait for it; a sent batch has no note",
  );
  eq(
    scheduleNotes(
      [
        { entry: { date: "2026-12-20", time: "10:00" }, gone: false },
        { entry: { date: "2026-12-18", time: "10:00" }, gone: false },
        { entry: { date: "2026-12-11", time: "09:00" }, gone: false },
      ],
      nowLocal,
    ),
    [null, null, { kind: "passed" }],
    "set earlier than the batch before: it goes at its own time; a passed time after a later one goes at once",
  );

  const schemasPath = `${process.cwd()}/src/modules/wacrm/campaigns.schemas.ts`;
  let routes: ServerSchemas;
  try {
    routes = (await import(schemasPath)) as ServerSchemas;
  } catch (err) {
    console.error(`Could not load the backend's route definitions at ${schemasPath}.`, err);
    process.exit(1);
  }
  const id = "6579f582-65fb-474c-939c-794bb29a77f2";
  const id2 = "f08fbd9e-eeae-4ad0-b318-e44c4a313833";

  // The Contacts step: the tick list (every store, judged) and the debounced count of the ticked ones.
  accepts(routes.audienceBody, audienceBody({ templateId: id, skipAlreadyReceived: true, withStores: true }), "Contacts: the store list");
  accepts(routes.audienceBody, audienceBody({ contactIds: [id, id2], templateId: id, skipAlreadyReceived: false }), "Contacts: the count");
  accepts(
    routes.audienceBody,
    audienceBody({ contactIds: [id, id2], templateId: id, skipAlreadyReceived: true, withOrder: true }),
    "Batches: which store is in which batch",
  );
  eq((audienceBody({ templateId: id, skipAlreadyReceived: true }) as Record<string, unknown>).template_id, id, "Contacts: the template reaches the server");

  const campaign: NewCampaign = {
    name: "Intro, December",
    template_id: id,
    contactIds: [id2],
    variables: { "1": { type: "field", value: "company" }, "2": { type: "static", value: "TejoTime" } },
    headerMediaUrl: "/api/wacrm/media/wacrm/template/2026/12/x.jpg",
    skipAlreadyReceived: true,
    batchSize: 200,
    timezone: "Asia/Kolkata",
    schedule: fitSchedule([], 6, "Asia/Kolkata", opened),
    requestId: id2,
  };
  accepts(routes.createBody, createCampaignBody(campaign), "Create campaign: the default times");
  accepts(
    routes.createBody,
    createCampaignBody({
      ...campaign,
      variables: {
        header: { type: "field", value: "company" },
        "1": { type: "field", value: "company" },
        button_0: { type: "field", value: "store_number" },
      },
    }),
    "Create campaign: the header's and a URL button's variables under their keys",
  );
  accepts(
    routes.createBody,
    createCampaignBody({
      ...campaign,
      contactIds: undefined,
      headerMediaUrl: null,
      schedule: [{ date: "2026-12-11", time: "10:00" }, null, { date: "2026-12-20", time: "23:59" }],
    }),
    "Create campaign: every store, one batch by hand",
  );
  eq(
    routes.createBody.safeParse({ ...createCampaignBody(campaign), autoSend: true, sendTime: "10:00" }).success,
    false,
    "0058's autoSend / sendTime are refused (0059)",
  );
  accepts(routes.updateBody, updateCampaignBody({ name: "Intro, January" }), "Rename");
  accepts(routes.scheduleBody, scheduleBody({ timezone: "America/New_York" }), "Schedule card: a new time zone");
  accepts(
    routes.scheduleBody,
    scheduleBody({ batches: [{ id, date: "2026-12-20", time: "11:30" }, { id: id2, date: "2026-12-21", time: "11:30" }] }),
    "Change time, and reschedule the rest",
  );
  accepts(routes.scheduleBody, scheduleBody({ batches: [{ id, date: null, time: null }] }), "Change time: by hand");
  accepts(routes.sendBody, sendBatchBody(), "Send now");
  accepts(routes.sendBody, sendBatchBody(50), "Send only 50 now");
  accepts(routes.retryBody, retryBody({ recipientIds: [id], mode: "now" }), "Retry selected, now");
  accepts(routes.retryBody, retryBody({ all: true, mode: "new_batch" }), "Retry all retryable, as a retry batch");
  accepts(routes.retryBody, retryBody({ recipientIds: [id, id2], mode: "now", limit: 1 }), "Retry now, only 1 (the daily limit)");
  accepts(routes.editNumberBody, editNumberBody("+919876543210"), "Edit contact: a number");
  accepts(routes.editNumberBody, editNumberBody(null), "Edit contact: clear it");

  // ── Every variable of a template: the same slots as the server ──────────────────────────────
  const slotsPath = `${process.cwd()}/src/lib/wacrm-templates.ts`;
  let serverSlots: { templateVariableSlots(t: SlotTemplate): unknown };
  try {
    serverSlots = (await import(slotsPath)) as typeof serverSlots;
  } catch (err) {
    console.error(`Could not load the backend's copy at ${slotsPath}: run this with npm run test:wacrm-campaigns.`, err);
    process.exit(1);
  }
  const templates: [string, SlotTemplate][] = [
    ["body only", { body_text: "Hello {{1}}, a Diwali offer for {{2}}" }],
    ["named", { body_text: "Hi {{customer_name}} from {{city}}" }],
    [
      "the client's page template",
      {
        header_type: "text",
        header_content: "TejoTime for {{1}}",
        body_text: "नमस्ते {{1}} 🙏 आपका TejoTime पेज तैयार है! {{2}}",
        buttons: [
          { type: "QUICK_REPLY", text: "Call me" },
          { type: "URL", text: "Visit website", url: "https://www.tejotime.com/{{1}}" },
          { type: "URL", text: "About", url: "https://www.tejotime.com/about" },
        ],
      },
    ],
    [
      "nothing to fill",
      {
        header_type: "image",
        body_text: "No variables.",
        buttons: [
          { type: "URL", text: "Open", url: "https://www.tejotime.com/" },
          { type: "PHONE_NUMBER", text: "Call" },
        ],
      },
    ],
    ["a header without a variable", { header_type: "text", header_content: "Plain", body_text: "Hi {{1}}" }],
    ["two URL buttons with variables", { body_text: "x", buttons: [{ type: "URL", text: "A", url: "https://a.example/{{1}}" }, { type: "URL", text: "B", url: "https://b.example/p/{{1}}" }] }],
  ];
  for (const [what, t] of templates) {
    eq(templateVariableSlots(t), serverSlots.templateVariableSlots(t), `same slots as the server: ${what}`);
  }
  eq(
    templateVariableSlots(templates[2][1]).map((s) => s.key),
    ["header", "1", "2", "button_1"],
    "the keys the wizard stores: header, the body's own, button_<index>",
  );

  console.log(`${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

void main();
