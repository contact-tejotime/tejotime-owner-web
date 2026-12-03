/**
 * WACRM's interactive messages: reply buttons and lists (docs/wacrm.md). Ported from the CRM's
 * lib/whatsapp/interactive.ts and the sending half of its meta-api.ts (MIT). Pure: no imports.
 *
 * The payload is what the inbox composer and quick replies store (`interactive_payload`); Meta's
 * `interactive` object is built from it only at send time.
 */

/** Meta's limits for interactive messages. */
export const INTERACTIVE_LIMITS = {
  maxButtons: 3,
  buttonTitleMaxLength: 20,
  maxListSections: 10,
  maxListRowsTotal: 10,
  listRowTitleMaxLength: 24,
  listRowDescriptionMaxLength: 72,
  bodyMaxLength: 1024,
  footerMaxLength: 60,
  headerTextMaxLength: 60,
} as const;

export interface InteractiveButton {
  id: string;
  title: string;
}

export interface InteractiveButtonsPayload {
  kind: 'buttons';
  body: string;
  header?: string;
  footer?: string;
  buttons: InteractiveButton[];
}

export interface InteractiveListRow {
  id: string;
  title: string;
  description?: string;
}

export interface InteractiveListSection {
  title?: string;
  rows: InteractiveListRow[];
}

export interface InteractiveListPayload {
  kind: 'list';
  body: string;
  header?: string;
  footer?: string;
  button_label: string;
  sections: InteractiveListSection[];
}

export type InteractiveMessagePayload = InteractiveButtonsPayload | InteractiveListPayload;

export type InteractiveValidation = { ok: true } | { ok: false; error: string };

const ok = (): InteractiveValidation => ({ ok: true });
const fail = (error: string): InteractiveValidation => ({ ok: false, error });

function validateHeaderFooter(header: unknown, footer: unknown): InteractiveValidation {
  if (header !== undefined && header !== null && typeof header !== 'string') return fail('Header must be text.');
  if (footer !== undefined && footer !== null && typeof footer !== 'string') return fail('Footer must be text.');
  if (typeof header === 'string' && header.length > INTERACTIVE_LIMITS.headerTextMaxLength) {
    return fail(`Header exceeds the ${INTERACTIVE_LIMITS.headerTextMaxLength}-character limit.`);
  }
  if (typeof footer === 'string' && footer.length > INTERACTIVE_LIMITS.footerMaxLength) {
    return fail(`Footer exceeds the ${INTERACTIVE_LIMITS.footerMaxLength}-character limit.`);
  }
  return ok();
}

/** Meta's rules, checked before anything is saved or sent. The messages are the CRM's. */
export function validateInteractivePayload(payload: unknown): InteractiveValidation {
  if (!payload || typeof payload !== 'object') return fail('Interactive message payload is required.');
  // Not Partial<Buttons & List>: their `kind` literals clash, so that intersection is `never`.
  const p = payload as Partial<Omit<InteractiveButtonsPayload, 'kind'> & Omit<InteractiveListPayload, 'kind'>> & {
    kind?: unknown;
  };

  if (typeof p.body !== 'string' || p.body.trim() === '') return fail('Interactive message body text is required.');
  if (p.body.length > INTERACTIVE_LIMITS.bodyMaxLength) {
    return fail(`Body text exceeds the ${INTERACTIVE_LIMITS.bodyMaxLength}-character limit.`);
  }
  const hf = validateHeaderFooter(p.header, p.footer);
  if (!hf.ok) return hf;

  if (p.kind === 'buttons') {
    const buttons = p.buttons;
    if (!Array.isArray(buttons) || buttons.length < 1) return fail('Add at least one reply button.');
    if (buttons.length > INTERACTIVE_LIMITS.maxButtons) {
      return fail(`A reply-button message allows at most ${INTERACTIVE_LIMITS.maxButtons} buttons.`);
    }
    const seen = new Set<string>();
    for (const b of buttons) {
      if (!b || typeof b.id !== 'string' || b.id.trim() === '') return fail('Every button needs an id.');
      if (seen.has(b.id)) return fail(`Duplicate button id "${b.id}".`);
      seen.add(b.id);
      if (typeof b.title !== 'string' || b.title.trim() === '') return fail('Every button needs a label.');
      if (b.title.length > INTERACTIVE_LIMITS.buttonTitleMaxLength) {
        return fail(`Button label "${b.title}" exceeds the ${INTERACTIVE_LIMITS.buttonTitleMaxLength}-character limit.`);
      }
    }
    return ok();
  }

  if (p.kind === 'list') {
    if (typeof p.button_label !== 'string' || p.button_label.trim() === '') return fail('The list needs a button label.');
    if (p.button_label.length > INTERACTIVE_LIMITS.buttonTitleMaxLength) {
      return fail(`List button label exceeds the ${INTERACTIVE_LIMITS.buttonTitleMaxLength}-character limit.`);
    }
    if (!Array.isArray(p.sections) || p.sections.length < 1) return fail('Add at least one list section.');
    if (p.sections.length > INTERACTIVE_LIMITS.maxListSections) {
      return fail(`A list allows at most ${INTERACTIVE_LIMITS.maxListSections} sections.`);
    }
    const seen = new Set<string>();
    let total = 0;
    for (const section of p.sections) {
      if (!section || !Array.isArray(section.rows)) return fail('Every list section needs rows.');
      for (const row of section.rows) {
        total++;
        if (!row || typeof row.id !== 'string' || row.id.trim() === '') return fail('Every list row needs an id.');
        if (seen.has(row.id)) return fail(`Duplicate list row id "${row.id}".`);
        seen.add(row.id);
        if (typeof row.title !== 'string' || row.title.trim() === '') return fail('Every list row needs a title.');
        if (row.title.length > INTERACTIVE_LIMITS.listRowTitleMaxLength) {
          return fail(`List row title "${row.title}" exceeds the ${INTERACTIVE_LIMITS.listRowTitleMaxLength}-character limit.`);
        }
        if (row.description && row.description.length > INTERACTIVE_LIMITS.listRowDescriptionMaxLength) {
          return fail(`List row description exceeds the ${INTERACTIVE_LIMITS.listRowDescriptionMaxLength}-character limit.`);
        }
      }
    }
    if (total < 1) return fail('Add at least one list row.');
    if (total > INTERACTIVE_LIMITS.maxListRowsTotal) {
      return fail(`A list allows at most ${INTERACTIVE_LIMITS.maxListRowsTotal} rows in total.`);
    }
    return ok();
  }

  return fail('Interactive message must be reply buttons or a list.');
}

/** Meta's `interactive` object for a (validated) payload, as the CRM's sendInteractive* built it. */
export function toMetaInteractive(payload: InteractiveMessagePayload): Record<string, unknown> {
  const interactive: Record<string, unknown> =
    payload.kind === 'buttons'
      ? {
          type: 'button',
          body: { text: payload.body },
          action: { buttons: payload.buttons.map((b) => ({ type: 'reply', reply: { id: b.id, title: b.title } })) },
        }
      : {
          type: 'list',
          body: { text: payload.body },
          action: {
            button: payload.button_label,
            sections: payload.sections.map((s) => ({
              ...(s.title ? { title: s.title } : {}),
              rows: s.rows.map((r) => ({ id: r.id, title: r.title, ...(r.description ? { description: r.description } : {}) })),
            })),
          },
        };
  if (payload.header) interactive.header = { type: 'text', text: payload.header };
  if (payload.footer) interactive.footer = { text: payload.footer };
  return interactive;
}

/** The conversation list's preview for an interactive message. */
export function interactivePayloadPreviewText(payload: InteractiveMessagePayload): string {
  const body = payload.body?.trim();
  if (body) return body;
  return payload.kind === 'buttons' ? '[buttons]' : '[list]';
}
