/**
 * WACRM's message templates: the rules, Meta's create payload and the send-time components
 * (docs/wacrm.md). Ported from the CRM's lib/whatsapp/template-validators.ts,
 * template-components.ts, template-send-builder.ts, template-body.ts (its pure half),
 * media-header-types.ts and template-category-edit.ts (MIT). Pure: no imports.
 *
 * The CRM read its error wording through next-intl (`Validation.templates`); the same English
 * strings live here, filled by `t()`, so the admin panel shows the CRM's exact messages.
 */

// ---- types (the CRM's types/index.ts) ----

export type TemplateCategory = 'Marketing' | 'Utility' | 'Authentication';
export type TemplateHeaderType = 'text' | 'image' | 'video' | 'document';

export type TemplateButton =
  | { type: 'QUICK_REPLY'; text: string }
  | { type: 'URL'; text: string; url: string; example?: string }
  | { type: 'PHONE_NUMBER'; text: string; phone_number: string }
  | { type: 'COPY_CODE'; text: string; example: string };

export interface TemplateSampleValues {
  body?: string[];
  header?: string[];
}

/** What a send needs to know about a stored template. */
export interface TemplateForSend {
  body_text: string;
  header_type?: TemplateHeaderType | null;
  header_content?: string | null;
  header_media_url?: string | null;
  buttons?: TemplateButton[] | null;
}

/** What the template form posts (create and edit). */
export interface TemplatePayload {
  name: string;
  category: TemplateCategory;
  language: string;
  header_type?: TemplateHeaderType;
  header_content?: string;
  header_media_url?: string;
  header_handle?: string;
  body_text: string;
  footer_text?: string;
  buttons?: TemplateButton[];
  sample_values?: TemplateSampleValues;
}

// ---- the CRM's wording ----

const MESSAGES = {
  nameRequired: 'Template name is required.',
  nameInvalid: 'Template name must use only lowercase letters, digits, and underscores (1-512 chars).',
  bodyNotContiguous: 'Body variables must be contiguous starting at {first} — found {found}.',
  bodyRequired: 'Body text is required.',
  bodyTooLong: 'Body text exceeds {max} chars (got {got}).',
  footerTooLong: 'Footer text exceeds {max} chars (got {got}).',
  footerNoVariables: 'Footer text cannot contain {placeholder} variables (Meta rule).',
  headerTextRequired: 'Text header requires header_content.',
  headerTextTooLong: 'Header text exceeds {max} chars (got {got}).',
  headerTooManyVariables: 'Text header supports at most one variable — found {count} (Meta rule).',
  headerVariableMustBeFirst: 'Text header variable must be {var} (Meta rule).',
  mediaHeaderRequiresSource: '{type} header requires a sample file: upload one, or paste a public link.',
  headerMediaUrlScheme: 'header_media_url must use http(s) scheme.',
  headerMediaUrlInvalid: 'header_media_url must be a valid URL.',
  tooManyButtons: 'Templates can have at most {max} buttons (got {got}).',
  tooManyUrlButtons: 'At most {max} URL buttons allowed (got {got}).',
  tooManyPhoneButtons: 'At most {max} PHONE_NUMBER button allowed (got {got}).',
  tooManyCopyCodeButtons: 'At most {max} COPY_CODE button allowed (got {got}).',
  quickReplyInterleaved:
    'QUICK_REPLY buttons cannot be interleaved with URL / PHONE_NUMBER / COPY_CODE buttons — group them at the start.',
  buttonMissingText: 'Button #{n} ({type}) is missing text.',
  buttonTextTooLong: 'Button #{n} text exceeds {max} chars.',
  urlButtonMissingUrl: 'URL button #{n} is missing url.',
  urlButtonInvalidUrl: 'URL button #{n} has an invalid url.',
  urlButtonTooManyVariables: 'URL button #{n} can have at most one variable (Meta rule).',
  urlButtonVariableMustBeFirst: 'URL button #{n} variable must be {var} (Meta rule).',
  urlButtonNeedsExample: 'URL button #{n} uses {var} — Meta requires an example value.',
  phoneButtonMissingNumber: 'PHONE_NUMBER button #{n} is missing phone_number.',
  copyCodeButtonMissingExample: 'COPY_CODE button #{n} is missing example value.',
  bodySampleCountMismatch: 'Body has {count} variable(s) — supply exactly {count} sample value(s) (got {got}).',
  headerSampleCountMismatch: 'Header has {count} variable(s) — supply exactly {count} sample value(s) (got {got}).',
  bodySampleEmpty: 'Body sample value #{n} is empty.',
  headerSampleEmpty: 'Header sample value #{n} is empty.',
  languageRequired: 'Language is required.',
  headerTextValueRequired: 'Header text variable {var} requires a value — pass headerText.',
  mediaHeaderSendSource:
    '{type} header requires a media link or id at send time — set a sample file on the template or pass headerMediaUrl/headerMediaId.',
  bodyValuesMissing: 'Body has {count} variable(s) but only {got} value(s) were supplied.',
  urlButtonParamRequired: 'URL button #{n} uses {var} — requires a buttonParams[{index}] value.',
} as const;

/** The CRM's `getT('Validation.templates')`, for its simple `{name}` placeholders. */
export function t(key: keyof typeof MESSAGES, values: Record<string, string | number> = {}): string {
  return MESSAGES[key].replace(/\{(\w+)\}/g, (match, name: string) => (name in values ? String(values[name]) : match));
}

// ---- limits and validation ----

export const TEMPLATE_LIMITS = {
  bodyMaxLength: 1024,
  footerMaxLength: 60,
  headerTextMaxLength: 60,
  buttonTextMaxLength: 25,
  maxButtonsTotal: 10,
  maxUrlButtons: 2,
  maxPhoneButtons: 1,
  maxCopyCodeButtons: 1,
  nameRegex: /^[a-z0-9_]{1,512}$/,
} as const;

export function validateTemplateName(name: string): void {
  if (!name) throw new Error(t('nameRequired'));
  if (!TEMPLATE_LIMITS.nameRegex.test(name)) throw new Error(t('nameInvalid'));
}

/** The positional `{{n}}` indices in a text, sorted and de-duplicated. */
export function extractVariableIndices(text: string): number[] {
  const set = new Set<number>();
  for (const m of text.matchAll(/\{\{(\d+)\}\}/g)) {
    const n = Number(m[1]);
    if (Number.isFinite(n) && n >= 1) set.add(n);
  }
  return [...set].sort((a, b) => a - b);
}

/**
 * Every variable key in a text, in the order send-time values are given: `1, 2, …` for positional
 * templates, otherwise the named variables (`{{customer_name}}`) sorted by name.
 */
export function extractTemplateVariables(text: string): string[] {
  const keys = new Set<string>();
  for (const m of text.matchAll(/\{\{([A-Za-z0-9_]+)\}\}/g)) keys.add(m[1]);
  const all = [...keys];
  if (all.length > 0 && all.every((k) => /^\d+$/.test(k))) return extractVariableIndices(text).map(String);
  return all.filter((k) => isNamedVariable(k)).sort((a, b) => a.localeCompare(b));
}

export function isNamedVariable(key: string): boolean {
  return !/^\d+$/.test(key);
}

function assertBodyContiguous(indices: number[]): void {
  for (let i = 0; i < indices.length; i++) {
    if (indices[i] !== i + 1) {
      throw new Error(t('bodyNotContiguous', { first: '{{1}}', found: indices.map((n) => `{{${n}}}`).join(', ') }));
    }
  }
}

export function validateBody(bodyText: string): number[] {
  if (!bodyText.trim()) throw new Error(t('bodyRequired'));
  if (bodyText.length > TEMPLATE_LIMITS.bodyMaxLength) {
    throw new Error(t('bodyTooLong', { max: TEMPLATE_LIMITS.bodyMaxLength, got: bodyText.length }));
  }
  const indices = extractVariableIndices(bodyText);
  assertBodyContiguous(indices);
  return indices;
}

export function validateFooter(footerText: string | undefined): void {
  if (!footerText) return;
  if (footerText.length > TEMPLATE_LIMITS.footerMaxLength) {
    throw new Error(t('footerTooLong', { max: TEMPLATE_LIMITS.footerMaxLength, got: footerText.length }));
  }
  if (extractVariableIndices(footerText).length > 0) throw new Error(t('footerNoVariables', { placeholder: '{{N}}' }));
}

export function validateHeader(
  payload: Pick<TemplatePayload, 'header_type' | 'header_content' | 'header_media_url' | 'header_handle'>,
): { variableCount: number } {
  const { header_type, header_content, header_media_url, header_handle } = payload;
  if (!header_type) return { variableCount: 0 };

  if (header_type === 'text') {
    if (!header_content || !header_content.trim()) throw new Error(t('headerTextRequired'));
    if (header_content.length > TEMPLATE_LIMITS.headerTextMaxLength) {
      throw new Error(t('headerTextTooLong', { max: TEMPLATE_LIMITS.headerTextMaxLength, got: header_content.length }));
    }
    const indices = extractVariableIndices(header_content);
    if (indices.length > 1) throw new Error(t('headerTooManyVariables', { count: indices.length }));
    if (indices.length === 1 && indices[0] !== 1) throw new Error(t('headerVariableMustBeFirst', { var: '{{1}}' }));
    return { variableCount: indices.length };
  }

  if (!header_media_url && !header_handle) throw new Error(t('mediaHeaderRequiresSource', { type: header_type }));
  // The form's own uploads come back as an admin-panel path (/api/wacrm/media/…); anything else
  // must be a whole http(s) link.
  if (header_media_url && !header_media_url.startsWith('/api/wacrm/media/')) {
    let url: URL;
    try {
      url = new URL(header_media_url);
    } catch {
      throw new Error(t('headerMediaUrlInvalid'));
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error(t('headerMediaUrlScheme'));
  }
  return { variableCount: 0 };
}

export function validateButtons(buttons: TemplateButton[] | undefined): void {
  if (!buttons || buttons.length === 0) return;
  if (buttons.length > TEMPLATE_LIMITS.maxButtonsTotal) {
    throw new Error(t('tooManyButtons', { max: TEMPLATE_LIMITS.maxButtonsTotal, got: buttons.length }));
  }
  const counts = { QUICK_REPLY: 0, URL: 0, PHONE_NUMBER: 0, COPY_CODE: 0 };
  for (const b of buttons) counts[b.type]++;
  if (counts.URL > TEMPLATE_LIMITS.maxUrlButtons) {
    throw new Error(t('tooManyUrlButtons', { max: TEMPLATE_LIMITS.maxUrlButtons, got: counts.URL }));
  }
  if (counts.PHONE_NUMBER > TEMPLATE_LIMITS.maxPhoneButtons) {
    throw new Error(t('tooManyPhoneButtons', { max: TEMPLATE_LIMITS.maxPhoneButtons, got: counts.PHONE_NUMBER }));
  }
  if (counts.COPY_CODE > TEMPLATE_LIMITS.maxCopyCodeButtons) {
    throw new Error(t('tooManyCopyCodeButtons', { max: TEMPLATE_LIMITS.maxCopyCodeButtons, got: counts.COPY_CODE }));
  }

  // Meta wants every quick reply ahead of the call-to-action buttons.
  let sawNonQuickReply = false;
  for (const b of buttons) {
    if (b.type === 'QUICK_REPLY') {
      if (sawNonQuickReply) throw new Error(t('quickReplyInterleaved'));
    } else {
      sawNonQuickReply = true;
    }
  }

  for (let i = 0; i < buttons.length; i++) {
    const b = buttons[i];
    const n = i + 1;
    if (!b.text?.trim()) throw new Error(t('buttonMissingText', { n, type: b.type }));
    if (b.text.length > TEMPLATE_LIMITS.buttonTextMaxLength) {
      throw new Error(t('buttonTextTooLong', { n, max: TEMPLATE_LIMITS.buttonTextMaxLength }));
    }
    switch (b.type) {
      case 'URL': {
        if (!b.url?.trim()) throw new Error(t('urlButtonMissingUrl', { n }));
        try {
          new URL(b.url);
        } catch {
          throw new Error(t('urlButtonInvalidUrl', { n }));
        }
        const urlVars = extractVariableIndices(b.url);
        if (urlVars.length > 1) throw new Error(t('urlButtonTooManyVariables', { n }));
        if (urlVars.length === 1) {
          if (urlVars[0] !== 1) throw new Error(t('urlButtonVariableMustBeFirst', { n, var: '{{1}}' }));
          if (!b.example?.trim()) throw new Error(t('urlButtonNeedsExample', { n, var: '{{1}}' }));
        }
        break;
      }
      case 'PHONE_NUMBER':
        if (!b.phone_number?.trim()) throw new Error(t('phoneButtonMissingNumber', { n }));
        break;
      case 'COPY_CODE':
        if (!b.example?.trim()) throw new Error(t('copyCodeButtonMissingExample', { n }));
        break;
    }
  }
}

export function validateSampleValues(payload: TemplatePayload, bodyVarCount: number, headerVarCount: number): void {
  const body = payload.sample_values?.body ?? [];
  const header = payload.sample_values?.header ?? [];
  if (body.length !== bodyVarCount) throw new Error(t('bodySampleCountMismatch', { count: bodyVarCount, got: body.length }));
  if (header.length !== headerVarCount) {
    throw new Error(t('headerSampleCountMismatch', { count: headerVarCount, got: header.length }));
  }
  body.forEach((v, i) => {
    if (!v || !v.trim()) throw new Error(t('bodySampleEmpty', { n: i + 1 }));
  });
  header.forEach((v, i) => {
    if (!v || !v.trim()) throw new Error(t('headerSampleEmpty', { n: i + 1 }));
  });
}

/** Meta's rules, checked before anything reaches Meta. Throws an Error with the CRM's message. */
export function validateTemplatePayload(payload: TemplatePayload): { bodyVarCount: number; headerVarCount: number } {
  validateTemplateName(payload.name);
  if (!payload.language?.trim()) throw new Error(t('languageRequired'));
  const bodyVars = validateBody(payload.body_text);
  validateFooter(payload.footer_text);
  const header = validateHeader(payload);
  validateButtons(payload.buttons);
  validateSampleValues(payload, bodyVars.length, header.variableCount);
  return { bodyVarCount: bodyVars.length, headerVarCount: header.variableCount };
}

/** Meta refuses a category change on an approved template. */
export function canEditTemplateCategory(status: string | null | undefined): boolean {
  return status !== 'APPROVED';
}

// ---- media headers (Meta's "Supported Media Types") ----

export type MediaHeaderKind = 'image' | 'video' | 'document';

export interface MediaHeaderSpec {
  /** The first entry is the fallback when a sample carries no Content-Type. */
  mimeTypes: readonly string[];
  extensions: Readonly<Record<string, string>>;
  maxBytes: number;
  formats: string;
}

const MB = 1024 * 1024;

export const MEDIA_HEADER_SPECS: Readonly<Record<MediaHeaderKind, MediaHeaderSpec>> = {
  image: {
    mimeTypes: ['image/jpeg', 'image/png'],
    extensions: { 'image/jpeg': 'jpg', 'image/png': 'png' },
    maxBytes: 5 * MB,
    formats: 'JPEG or PNG',
  },
  video: {
    mimeTypes: ['video/mp4', 'video/3gpp'],
    extensions: { 'video/mp4': 'mp4', 'video/3gpp': '3gp' },
    maxBytes: 16 * MB,
    formats: 'MP4 or 3GPP',
  },
  document: {
    mimeTypes: [
      'application/pdf',
      'application/msword',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'application/vnd.ms-powerpoint',
      'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      'application/vnd.ms-excel',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'text/plain',
    ],
    extensions: {
      'application/pdf': 'pdf',
      'application/msword': 'doc',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
      'application/vnd.ms-powerpoint': 'ppt',
      'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
      'application/vnd.ms-excel': 'xls',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
      'text/plain': 'txt',
    },
    // Meta allows 100 MB; WACRM's own upload limit for documents is lower, and that is what bites.
    maxBytes: 100 * MB,
    formats: 'PDF, Word, PowerPoint, Excel or plain text',
  },
};

export function isMediaHeaderKind(value: unknown): value is MediaHeaderKind {
  return value === 'image' || value === 'video' || value === 'document';
}

// ---- Meta's create / edit payload ----

export interface MetaComponent {
  type: 'HEADER' | 'BODY' | 'FOOTER' | 'BUTTONS';
  format?: 'TEXT' | 'IMAGE' | 'VIDEO' | 'DOCUMENT';
  text?: string;
  buttons?: Array<{
    type: 'QUICK_REPLY' | 'URL' | 'PHONE_NUMBER' | 'COPY_CODE';
    text: string;
    url?: string;
    phone_number?: string;
    example?: string[];
  }>;
  example?: { header_text?: string[]; header_handle?: string[]; body_text?: string[][] };
}

export interface MetaTemplateSubmitPayload {
  name: string;
  category: 'MARKETING' | 'UTILITY' | 'AUTHENTICATION';
  language: string;
  components: MetaComponent[];
}

const CATEGORY_TO_META: Record<TemplateCategory, MetaTemplateSubmitPayload['category']> = {
  Marketing: 'MARKETING',
  Utility: 'UTILITY',
  Authentication: 'AUTHENTICATION',
};

/**
 * HEADER → BODY → FOOTER → BUTTONS, as Meta wants them. A media header carries only the resumable
 * upload handle: Meta refuses a plain sample URL at creation (#230 / #562), which is why the
 * service always turns the sample into a handle first.
 */
export function buildMetaTemplatePayload(payload: TemplatePayload): MetaTemplateSubmitPayload {
  const components: MetaComponent[] = [];
  if (payload.header_type === 'text') {
    const header: MetaComponent = { type: 'HEADER', format: 'TEXT', text: payload.header_content };
    if (payload.sample_values?.header?.length) header.example = { header_text: payload.sample_values.header };
    components.push(header);
  } else if (payload.header_type) {
    const format = payload.header_type === 'image' ? 'IMAGE' : payload.header_type === 'video' ? 'VIDEO' : 'DOCUMENT';
    const header: MetaComponent = { type: 'HEADER', format };
    if (payload.header_handle) header.example = { header_handle: [payload.header_handle] };
    components.push(header);
  }

  const body: MetaComponent = { type: 'BODY', text: payload.body_text };
  if (payload.sample_values?.body?.length) body.example = { body_text: [payload.sample_values.body] };
  components.push(body);

  if (payload.footer_text?.trim()) components.push({ type: 'FOOTER', text: payload.footer_text });

  if (payload.buttons?.length) {
    components.push({
      type: 'BUTTONS',
      buttons: payload.buttons.map((b) => {
        switch (b.type) {
          case 'QUICK_REPLY':
            return { type: 'QUICK_REPLY' as const, text: b.text };
          case 'URL':
            return { type: 'URL' as const, text: b.text, url: b.url, ...(b.example ? { example: [b.example] } : {}) };
          case 'PHONE_NUMBER':
            return { type: 'PHONE_NUMBER' as const, text: b.text, phone_number: b.phone_number };
          case 'COPY_CODE':
            return { type: 'COPY_CODE' as const, text: b.text, example: [b.example] };
        }
      }),
    });
  }

  return {
    name: payload.name,
    category: CATEGORY_TO_META[payload.category],
    language: payload.language,
    components,
  };
}

// ---- reading Meta's templates back (sync) ----

interface MetaButtonRead {
  type?: string;
  text?: string;
  url?: string;
  phone_number?: string;
  example?: string[] | string;
}

interface MetaComponentRead {
  type?: string;
  text?: string;
  format?: string;
  buttons?: MetaButtonRead[];
  example?: { header_text?: string[]; header_handle?: string[]; body_text?: string[][] };
}

export function normalizeCategory(meta: string | null | undefined): TemplateCategory {
  const upper = String(meta ?? '').toUpperCase();
  if (upper === 'UTILITY') return 'Utility';
  if (upper === 'AUTHENTICATION') return 'Authentication';
  return 'Marketing';
}

function parseButtons(metaButtons: MetaButtonRead[] | undefined): TemplateButton[] {
  const out: TemplateButton[] = [];
  for (const b of metaButtons ?? []) {
    const text = b.text ?? '';
    const example = Array.isArray(b.example) ? b.example[0] : b.example;
    switch (String(b.type ?? '').toUpperCase()) {
      case 'QUICK_REPLY':
        out.push({ type: 'QUICK_REPLY', text });
        break;
      case 'URL':
        out.push({ type: 'URL', text, url: b.url ?? '', ...(example ? { example } : {}) });
        break;
      case 'PHONE_NUMBER':
        out.push({ type: 'PHONE_NUMBER', text, phone_number: b.phone_number ?? '' });
        break;
      case 'COPY_CODE':
        out.push({ type: 'COPY_CODE', text, example: example ?? '' });
        break;
    }
  }
  return out;
}

/** The columns a synced Meta template fills, as the CRM's sync read them. */
export function templateFieldsFromMeta(components: unknown[] | undefined): {
  header_type: TemplateHeaderType | null;
  header_content: string | null;
  header_handle: string | null;
  body_text: string;
  footer_text: string | null;
  buttons: TemplateButton[] | null;
  sample_values: TemplateSampleValues | null;
} {
  const list = (Array.isArray(components) ? components : []) as MetaComponentRead[];
  const find = (type: string) => list.find((c) => String(c?.type ?? '').toUpperCase() === type);
  const header = find('HEADER');
  const body = find('BODY');
  const footer = find('FOOTER');
  const buttons = parseButtons(find('BUTTONS')?.buttons);

  const format = String(header?.format ?? '').toUpperCase();
  const headerType =
    format === 'TEXT' || format === 'IMAGE' || format === 'VIDEO' || format === 'DOCUMENT'
      ? (format.toLowerCase() as TemplateHeaderType)
      : null;

  const bodySample = body?.example?.body_text?.[0];
  const headerSample = header?.example?.header_text;
  let sampleValues: TemplateSampleValues | null = null;
  if (bodySample?.length || headerSample?.length) {
    sampleValues = {};
    if (bodySample?.length) sampleValues.body = bodySample;
    if (headerSample?.length) sampleValues.header = headerSample;
  }

  return {
    header_type: headerType,
    header_content: header?.text ?? null,
    header_handle: header?.example?.header_handle?.[0] ?? null,
    body_text: body?.text ?? '',
    footer_text: footer?.text ?? null,
    buttons: buttons.length ? buttons : null,
    sample_values: sampleValues,
  };
}

// ---- sending a template ----

export interface SendTimeParams {
  /** Body values, in `extractTemplateVariables` order. */
  body?: string[];
  /** The value for a text header's {{1}}. */
  headerText?: string;
  /** Overrides the template's own sample for this send. */
  headerMediaUrl?: string;
  /** Or a Meta media id from an earlier upload. */
  headerMediaId?: string;
  /** Per-button values, keyed by the button's index: a URL suffix, or a coupon code. */
  buttonParams?: Record<number, string>;
}

type MetaSendParameter =
  | { type: 'text'; text: string; parameter_name?: string }
  | { type: 'image'; image: { link?: string; id?: string } }
  | { type: 'video'; video: { link?: string; id?: string } }
  | { type: 'document'; document: { link?: string; id?: string } }
  | { type: 'coupon_code'; coupon_code: string }
  | { type: 'payload'; payload: string };

export type MetaSendComponent =
  | { type: 'header'; parameters: MetaSendParameter[] }
  | { type: 'body'; parameters: MetaSendParameter[] }
  | { type: 'button'; sub_type: 'url' | 'quick_reply' | 'copy_code'; index: string; parameters: MetaSendParameter[] };

function textParameter(key: string, text: string): MetaSendParameter {
  return isNamedVariable(key) ? { type: 'text', parameter_name: key, text } : { type: 'text', text };
}

/** Payloads the webhook reads as Yes / No (modules/whatsapp-marketing/marketing-webhook.ts). */
export const YES_PAYLOAD = 'INTERESTED';
export const NO_PAYLOAD = 'NOT_INTERESTED';

/**
 * The payload of the quick reply at `index`: INTERESTED for the first, NOT_INTERESTED for the second,
 * and only when the template has exactly two quick replies. Undefined otherwise.
 */
export function yesNoPayload(buttons: TemplateButton[], index: number): string | undefined {
  const quick = buttons.map((b, i) => (b.type === 'QUICK_REPLY' ? i : -1)).filter((i) => i >= 0);
  if (quick.length !== 2) return undefined;
  return index === quick[0] ? YES_PAYLOAD : index === quick[1] ? NO_PAYLOAD : undefined;
}

// ---- every variable a send fills: the header's, the body's and each URL button's ----

export type SlotWhere = 'header' | 'body' | 'button';

/**
 * One variable of a template, wherever it sits. The Personalize step of the broadcast and campaign
 * wizards lists one row per slot, and the send fills each from the same `variables` record (client,
 * 2026-12-24: until then the step read the body only, so a template whose URL button carried {{1}}
 * could never be sent from either wizard — the send threw "requires a buttonParams[0] value" while
 * the inbox's template picker, which asks for every slot, sent it fine).
 */
export interface TemplateSlot {
  /**
   * The key the wizard stores the mapping under: a body placeholder's own key ("1", "name"), as
   * every draft and campaign saved before 2026-12-24 has it; `header` for the text header's one
   * variable; `button_<i>` for the URL button at index i. All match the routes' key rule.
   */
  key: string;
  where: SlotWhere;
  /** The variable as the template text has it ("1", "name"): what the send pairs the value with. */
  variable: string;
  /** A button slot: the button's index among the template's, its label, and its URL with the {{1}}. */
  buttonIndex?: number;
  buttonText?: string;
  url?: string;
}

/** The slots in send order: the header's, the body's in `extractTemplateVariables` order, then each URL button's by index. */
export function templateVariableSlots(
  t: Pick<TemplateForSend, 'body_text' | 'header_type' | 'header_content' | 'buttons'>,
): TemplateSlot[] {
  const out: TemplateSlot[] = [];
  if (t.header_type === 'text') {
    const [variable] = extractTemplateVariables(t.header_content ?? '');
    if (variable) out.push({ key: 'header', where: 'header', variable });
  }
  for (const variable of extractTemplateVariables(t.body_text)) out.push({ key: variable, where: 'body', variable });
  (t.buttons ?? []).forEach((b, i) => {
    if (b.type !== 'URL') return;
    const [n] = extractVariableIndices(b.url);
    if (n === undefined) return;
    out.push({ key: `button_${i}`, where: 'button', variable: String(n), buttonIndex: i, buttonText: b.text, url: b.url });
  });
  return out;
}

/** How a message names a slot: "{{1}}", "{{1}} in the header", "{{1}} in the \"Visit website\" button". */
export function slotLabel(s: TemplateSlot): string {
  const v = `{{${s.variable}}}`;
  if (s.where === 'header') return `${v} in the header`;
  if (s.where === 'button') return `${v} in the "${s.buttonText ?? ''}" button`;
  return v;
}

/**
 * One recipient's send-time values, `values` being one per slot in `slots` order: the body's in
 * order, the header's, and each URL button's under its index. Pair this with the media header and
 * hand it to buildSendComponents.
 */
export function sendParamsFor(
  slots: readonly TemplateSlot[],
  values: readonly string[],
): Pick<SendTimeParams, 'body' | 'headerText' | 'buttonParams'> {
  const out: Pick<SendTimeParams, 'body' | 'headerText' | 'buttonParams'> = { body: [] };
  slots.forEach((s, i) => {
    const value = values[i] ?? '';
    if (s.where === 'body') out.body!.push(value);
    else if (s.where === 'header') out.headerText = value;
    else if (s.buttonIndex !== undefined) (out.buttonParams ??= {})[s.buttonIndex] = value;
  });
  return out;
}

/**
 * The `components` of a template send. Empty for a fully static template, which Meta accepts.
 * Throws with the CRM's wording when a needed value is missing.
 */
export function buildSendComponents(template: TemplateForSend, params: SendTimeParams = {}): MetaSendComponent[] {
  const out: MetaSendComponent[] = [];

  if (template.header_type === 'text') {
    const [key] = extractTemplateVariables(template.header_content ?? '');
    if (key) {
      const value = params.headerText;
      if (!value || !value.trim()) throw new Error(t('headerTextValueRequired', { var: `{{${key}}}` }));
      out.push({ type: 'header', parameters: [textParameter(key, value)] });
    }
  } else if (template.header_type) {
    const link = params.headerMediaUrl ?? template.header_media_url ?? undefined;
    const id = params.headerMediaId;
    if (!link && !id) throw new Error(t('mediaHeaderSendSource', { type: template.header_type }));
    const media = id ? { id } : { link };
    out.push({
      type: 'header',
      parameters: [
        template.header_type === 'image'
          ? { type: 'image', image: media }
          : template.header_type === 'video'
            ? { type: 'video', video: media }
            : { type: 'document', document: media },
      ],
    });
  }

  const keys = extractTemplateVariables(template.body_text);
  const body = params.body ?? [];
  if (keys.length > 0 || body.length > 0) {
    if (body.length < keys.length) throw new Error(t('bodyValuesMissing', { count: keys.length, got: body.length }));
    out.push({ type: 'body', parameters: body.slice(0, keys.length).map((text, i) => textParameter(keys[i], String(text))) });
  }

  (template.buttons ?? []).forEach((button, index) => {
    const override = params.buttonParams?.[index];
    switch (button.type) {
      case 'URL':
        if (extractVariableIndices(button.url).length === 0) return;
        if (!override || !override.trim()) {
          throw new Error(t('urlButtonParamRequired', { n: index + 1, var: '{{1}}', index }));
        }
        out.push({ type: 'button', sub_type: 'url', index: String(index), parameters: [{ type: 'text', text: override }] });
        return;
      case 'COPY_CODE':
        out.push({
          type: 'button',
          sub_type: 'copy_code',
          index: String(index),
          parameters: [{ type: 'coupon_code', coupon_code: override?.trim() || button.example }],
        });
        return;
      case 'QUICK_REPLY': {
        // An explicit value wins; else a template of exactly two quick replies is a Yes / No question
        // (client 2026-12-16), so its taps come back as INTERESTED / NOT_INTERESTED and the webhook
        // does not have to guess from the label's wording. Any other count is left unmarked.
        const payload = override ?? yesNoPayload(template.buttons ?? [], index);
        if (payload === undefined) return;
        out.push({ type: 'button', sub_type: 'quick_reply', index: String(index), parameters: [{ type: 'payload', payload }] });
        return;
      }
      case 'PHONE_NUMBER':
        return;
    }
  });

  return out;
}

/**
 * Fills `{{1}}` / `{{name}}` in a body with values in `extractTemplateVariables` order. A missing
 * value leaves the placeholder showing rather than silently shortening the sentence.
 */
export function renderTemplateBody(body: string, params: string[]): string {
  const keys = extractTemplateVariables(body);
  return body.replace(/\{\{([A-Za-z0-9_]+)\}\}/g, (match, key: string) => {
    const idx = keys.indexOf(key);
    return (idx >= 0 ? params[idx] : undefined) ?? match;
  });
}

/** `en_US` → `en`, to match a send's language against a synced template. */
export function baseLanguage(language: string): string {
  return language.toLowerCase().split(/[_-]/)[0];
}

/**
 * Which stored language of a template a send means: an exact match, then the same base language;
 * with none asked for, en_US, then en, then the first.
 */
export function pickTemplateLanguage<T extends { language: string }>(rows: T[], requested?: string | null): T | null {
  if (rows.length === 0) return null;
  const sorted = rows.slice().sort((a, b) => a.language.localeCompare(b.language));
  if (requested) {
    const wanted = requested.toLowerCase();
    return (
      sorted.find((r) => r.language.toLowerCase() === wanted) ??
      sorted.find((r) => baseLanguage(r.language) === baseLanguage(requested)) ??
      null
    );
  }
  return sorted.find((r) => r.language === 'en_US') ?? sorted.find((r) => r.language === 'en') ?? sorted[0];
}
