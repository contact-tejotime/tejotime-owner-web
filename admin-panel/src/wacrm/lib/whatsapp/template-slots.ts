/**
 * Every variable of a template, wherever it sits — the text header's, the body's and each URL
 * button's — as the Personalize step lists them and the send fills them (client, 2026-12-24: the
 * step read the body alone, so a template whose "Visit website" button carried {{1}} could never be
 * sent from a campaign or broadcast).
 *
 * The hand copy of the backend's templateVariableSlots (backend/src/lib/wacrm-templates.ts), kept
 * equal by `npm run test:wacrm-campaigns`; import-free so that script can run it.
 */

export type SlotWhere = "header" | "body" | "button";

export interface TemplateSlot {
  /**
   * The key the wizard stores the mapping under: a body placeholder's own key ("1", "name"), as
   * every draft and campaign saved before 2026-12-24 has it; `header` for the text header's one
   * variable; `button_<i>` for the URL button at index i.
   */
  key: string;
  where: SlotWhere;
  /** The variable as the template text has it ("1", "name"). */
  variable: string;
  /** A button slot: the button's index among the template's, its label, and its URL with the {{1}}. */
  buttonIndex?: number;
  buttonText?: string;
  url?: string;
}

/** The part of a template this reads (types/index.ts MessageTemplate has more). */
export interface SlotTemplate {
  body_text: string;
  header_type?: string | null;
  header_content?: string | null;
  buttons?: readonly { type: string; text: string; url?: string }[] | null;
}

/** The positional `{{n}}` indices in a text, sorted and de-duplicated (template-validators.ts). */
function variableIndices(text: string): number[] {
  const set = new Set<number>();
  for (const m of text.matchAll(/\{\{(\d+)\}\}/g)) {
    const n = Number(m[1]);
    if (Number.isFinite(n) && n >= 1) set.add(n);
  }
  return [...set].sort((a, b) => a - b);
}

/** Every variable key in a text, in send order: `1, 2, …`, or the named ones sorted by name. */
function templateVariables(text: string): string[] {
  const keys = new Set<string>();
  for (const m of text.matchAll(/\{\{([A-Za-z0-9_]+)\}\}/g)) keys.add(m[1]);
  const all = [...keys];
  if (all.length > 0 && all.every((k) => /^\d+$/.test(k))) return variableIndices(text).map(String);
  return all.filter((k) => !/^\d+$/.test(k)).sort((a, b) => a.localeCompare(b));
}

/** The slots in send order: the header's, the body's, then each URL button's by index. */
export function templateVariableSlots(t: SlotTemplate): TemplateSlot[] {
  const out: TemplateSlot[] = [];
  if (t.header_type === "text") {
    const [variable] = templateVariables(t.header_content ?? "");
    if (variable) out.push({ key: "header", where: "header", variable });
  }
  for (const variable of templateVariables(t.body_text)) out.push({ key: variable, where: "body", variable });
  (t.buttons ?? []).forEach((b, i) => {
    if (b.type !== "URL") return;
    const [n] = variableIndices(b.url ?? "");
    if (n === undefined) return;
    out.push({ key: `button_${i}`, where: "button", variable: String(n), buttonIndex: i, buttonText: b.text, url: b.url });
  });
  return out;
}

/** `{{1}}` → the value, for the slots of one part of the template; a slot with no value keeps its placeholder. */
export function fillSlots(text: string, slots: readonly TemplateSlot[], valueOf: (slot: TemplateSlot) => string | null): string {
  let out = text;
  for (const s of slots) {
    const v = valueOf(s);
    if (v !== null) out = out.replaceAll(`{{${s.variable}}}`, v);
  }
  return out;
}
