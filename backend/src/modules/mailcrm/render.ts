import { randomInt } from 'node:crypto';

/**
 * Turning a step into the email a lead receives (docs/mailcrm.md §Rendering): template variables,
 * `{{random: a | b}}` text, the quoted earlier email on a follow-up, and the HTML clean-up that
 * makes a message look the same in every mail client. The rules are Quickly's (sender.py,
 * email_html.py), so copy written for Quickly renders the same here.
 */

export type LeadData = Record<string, unknown>;

const RANDOM_PREFIX_RE = /^\s*random\s*:\s*([\s\S]*)$/i;
const FIELD_NAME_RE = /^\s*(\w+)\s*$/;
const MAX_RENDER_DEPTH = 10;

/**
 * One email's render state. Every string of one email (subject, body, preview text, sender name)
 * shares a context, so the same `{{random: …}}` picks the same option everywhere in it.
 */
export class RenderContext {
  private readonly choices = new Map<string, string>();
  constructor(private readonly pick: (n: number) => number = (n) => randomInt(n)) {}

  choose(options: string[]): string {
    const key = options.join('\u0000');
    let chosen = this.choices.get(key);
    if (chosen === undefined) {
      chosen = options[this.pick(options.length)];
      this.choices.set(key, chosen);
    }
    return chosen;
  }
}

/** Split a random body on top-level `|`. Pipes inside nested `{{…}}` stay; `\|` is a literal pipe. */
export function splitRandomOptions(raw: string): string[] {
  const options: string[] = [];
  let current = '';
  let depth = 0;
  let i = 0;
  while (i < raw.length) {
    if (raw.startsWith('{{', i)) {
      depth += 1;
      current += '{{';
      i += 2;
      continue;
    }
    if (raw.startsWith('}}', i) && depth > 0) {
      depth -= 1;
      current += '}}';
      i += 2;
      continue;
    }
    const ch = raw[i];
    if (ch === '\\' && raw[i + 1] === '|') {
      current += '|';
      i += 2;
      continue;
    }
    if (ch === '|' && depth === 0) {
      options.push(current.trim());
      current = '';
      i += 1;
      continue;
    }
    current += ch;
    i += 1;
  }
  options.push(current.trim());
  return options.filter((o) => o !== '');
}

/** Index of the `}}` that closes the `{{` at `start`, or -1 when it never closes. */
function findClosingBraces(text: string, start: number): number {
  let depth = 0;
  let i = start + 2;
  while (i < text.length) {
    if (text.startsWith('{{', i)) {
      depth += 1;
      i += 2;
    } else if (text.startsWith('}}', i)) {
      if (depth === 0) return i;
      depth -= 1;
      i += 2;
    } else {
      i += 1;
    }
  }
  return -1;
}

function resolveToken(inner: string, data: LeadData, ctx: RenderContext, depth: number): string {
  const raw = inner.trim();
  const random = RANDOM_PREFIX_RE.exec(raw);
  if (random) {
    const options = splitRandomOptions(random[1]);
    if (options.length === 0) return `{{${inner}}}`;
    // Pick on the raw options so the choice is the same across one email, then fill in the
    // variables (and nested random text) inside the chosen one.
    const chosen = ctx.choose(options);
    if (depth >= MAX_RENDER_DEPTH) return chosen;
    return renderText(chosen, data, ctx, depth + 1);
  }
  const field = FIELD_NAME_RE.exec(raw);
  if (field && Object.prototype.hasOwnProperty.call(data, field[1])) {
    const v = data[field[1]];
    return v === null || v === undefined ? '' : String(v);
  }
  // Unknown token: still fill in what is nested inside it, so "{{ note {{name}} }}" keeps the
  // name. A variable's own value is never rendered again.
  if (depth >= MAX_RENDER_DEPTH) return `{{${inner}}}`;
  const rendered = renderText(inner, data, ctx, depth + 1);
  return `{{${rendered}}}`;
}

function renderText(text: string, data: LeadData, ctx: RenderContext, depth: number): string {
  if (depth > MAX_RENDER_DEPTH) return text;
  let out = '';
  let i = 0;
  while (i < text.length) {
    if (text.startsWith('{{', i)) {
      const end = findClosingBraces(text, i);
      if (end === -1) {
        // An opener that never closes is copied as-is; a later valid token still renders.
        out += '{{';
        i += 2;
        continue;
      }
      out += resolveToken(text.slice(i + 2, end), data, ctx, depth);
      i = end + 2;
    } else {
      out += text[i];
      i += 1;
    }
  }
  return out;
}

/**
 * Fill in `{{name}}`, `{{email}}`, any custom field, and `{{random: a | b | c}}` (whose options may
 * hold variables or more random text). Unknown tokens keep their braces.
 */
export function renderTemplate(text: string | null | undefined, data: LeadData, ctx: RenderContext = new RenderContext()): string {
  return renderText(text ?? '', data, ctx, 0);
}

/** The variables a lead offers: name and email, then its custom fields (which win a clash). */
export function leadData(lead: { name: string | null; email: string; customData?: Record<string, unknown> | null }): LeadData {
  const data: LeadData = { name: lead.name ?? '', email: lead.email ?? '' };
  if (lead.customData && typeof lead.customData === 'object' && !Array.isArray(lead.customData)) {
    Object.assign(data, lead.customData);
  }
  return data;
}

/** Stand-in values for a preview with no lead picked, so the variables show where they go. */
export const PLACEHOLDER_LEAD: LeadData = { name: '{{name}}', email: '{{email}}' };

// ---- HTML or plain text ----

const HTML_TAG_PROBE_RE = /<[a-zA-Z][^<>]*>/;

/** Quickly's guess for a step saved before "Send as HTML" existed. */
export const looksLikeHtml = (body: string | null | undefined): boolean => /<[a-zA-Z][^>]*>/.test(body ?? '');

export type FormatOverride =
  | 'text_forced_tracking_disabled'
  | 'first_text_tracking_disabled'
  | 'tracking_upgraded_to_html';

/**
 * HTML or plain text for one send, highest rule first: the campaign's text-only settings, then
 * tracking (which needs HTML for the pixel and links), then the step's own choice, then a guess.
 * `formatOverride` records why the step's choice was not followed.
 */
export function decideFormat(
  campaign: { sendAllAsText: boolean; sendFirstAsText: boolean; trackOpens: boolean; trackClicks: boolean },
  stepPosition: number,
  stepIsHtml: boolean | null,
  body: string,
): { isHtml: boolean; formatOverride: FormatOverride | null } {
  const wantsTracking = campaign.trackOpens || campaign.trackClicks;
  if (campaign.sendAllAsText) {
    return { isHtml: false, formatOverride: wantsTracking ? 'text_forced_tracking_disabled' : null };
  }
  if (campaign.sendFirstAsText && stepPosition === 0) {
    return { isHtml: false, formatOverride: wantsTracking ? 'first_text_tracking_disabled' : null };
  }
  const isHtml = stepIsHtml ?? looksLikeHtml(body);
  if (!isHtml && wantsTracking) return { isHtml: true, formatOverride: 'tracking_upgraded_to_html' };
  return { isHtml, formatOverride: null };
}

/** The hidden block that mail clients show as the inbox preview line, in Quickly's exact style. */
export const preheaderHtml = (text: string): string =>
  '<div style="display:none !important; visibility:hidden; ' +
  'font-size:1px; overflow:hidden; max-height:0; mso-hide:all;">' +
  `${text}</div>`;

// ---- HTML normalisation (email_html.py) ----

export const NORMALIZED_MARKER = 'data-email-normalized="1"';

const TYPOGRAPHY = 'font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;color:#222222;';

/** Inline spacing that matches the editor, so one Enter is one line in every mail client too. */
const BLOCK_STYLES: Record<string, string> = {
  p: 'margin:0;padding:0;',
  h1: 'font-size:2em;font-weight:bold;line-height:1.25;margin:0;padding:0;',
  h2: 'font-size:1.5em;font-weight:bold;line-height:1.25;margin:0;padding:0;',
  h3: 'font-size:1.17em;font-weight:bold;line-height:1.25;margin:0;padding:0;',
  h4: 'font-weight:bold;margin:0;padding:0;',
  h5: 'font-weight:bold;margin:0;padding:0;',
  h6: 'font-weight:bold;margin:0;padding:0;',
  ul: 'margin:0;padding-left:24px;list-style-type:disc;',
  ol: 'margin:0;padding-left:24px;list-style-type:decimal;',
  li: 'margin:0;padding:0;',
  blockquote: 'border-left:4px solid #cccccc;margin:5px 0;padding-left:16px;',
  pre: 'background-color:#f0f0f0;border-radius:3px;white-space:pre-wrap;margin:5px 0;padding:5px 10px;font-family:monospace;',
  code: 'font-family:monospace;font-size:85%;',
  a: 'color:#1155cc;text-decoration:underline;',
  strong: 'font-weight:bold;',
  b: 'font-weight:bold;',
  em: 'font-style:italic;',
  i: 'font-style:italic;',
  u: 'text-decoration:underline;',
  s: 'text-decoration:line-through;',
  strike: 'text-decoration:line-through;',
  del: 'text-decoration:line-through;',
};

// Longest names first so `p` never matches the start of `pre`. Quoted attribute values may hold
// `>`; their branches consume the whole value before the closing `>` is looked for.
const TAG_RE =
  /<(blockquote|strong|strike|code|del|pre|h[1-6]|ul|ol|li|p|a|b|em|i|u|s)((?:\s+(?:[^\s"'<>/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'<>`=]+))?))*)\s*(\/?)>/gi;
// A real `style` attribute only, not `data-style`.
const STYLE_ATTR_RE = /((?<![\w-])style\s*=\s*)(["'])([\s\S]*?)\2/i;
const FULL_DOCUMENT_RE = /<html\b/i;

function mergeStyle(attrs: string, declarations: string): string {
  const m = STYLE_ATTR_RE.exec(attrs);
  if (!m) return `${attrs} style="${declarations}"`;
  const existing = m[3].trim().replace(/;+$/, '');
  const merged = existing ? `${existing};${declarations}` : declarations;
  return attrs.slice(0, m.index) + `${m[1]}${m[2]}${merged}${m[2]}` + attrs.slice(m.index + m[0].length);
}

/**
 * Inline the block styles inside one typography wrapper. Plain text, a full HTML document (it is
 * unwrapped later) and already-normalised HTML are returned unchanged, so running it twice is safe.
 */
export function normalizeEmailHtml(html: string | null | undefined): string {
  if (!html) return html ?? '';
  if (!HTML_TAG_PROBE_RE.test(html)) return html;
  if (html.includes(NORMALIZED_MARKER)) return html;
  if (FULL_DOCUMENT_RE.test(html)) return html;
  const body = html.replace(TAG_RE, (whole, tag: string, attrs: string, self: string) => {
    const declarations = BLOCK_STYLES[tag.toLowerCase()];
    if (!declarations) return whole;
    return `<${tag}${mergeStyle(attrs ?? '', declarations)}${self}>`;
  });
  return `<div ${NORMALIZED_MARKER} style="${TYPOGRAPHY}">${body}</div>`;
}

// ---- Plain text from HTML, and document unwrapping ----

/** HTML to plain text: block tags become line breaks, tags go, the common entities are decoded. */
export function stripHtmlTags(html: string): string {
  let s = html.replace(/<\/?(p|div|br|tr)[^>]*>/gi, '\n');
  s = s.replace(/<[^>]+>/g, '');
  s = s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
  s = s.replace(/\n{3,}/g, '\n\n');
  return s.trim();
}

/**
 * The body of a full HTML document, keeping anything placed before `<html>` (the preview text).
 * A fragment is returned as it is.
 */
export function stripHtmlDocumentWrapper(html: string): string {
  const htmlMatch = /<html\b/i.exec(html);
  if (!htmlMatch) return html.trim();
  const before = html.slice(0, htmlMatch.index).trim();
  const doc = html.slice(htmlMatch.index);
  const bodyMatch = /<body[^>]*>([\s\S]*?)(?:<\/body>[\s\S]*)?$/i.exec(doc);
  let content: string;
  if (bodyMatch) {
    content = bodyMatch[1].trim();
  } else {
    content = doc.replace(/<head\b[^>]*>[\s\S]*?<\/head>/gi, '').replace(/<\/?(?:html|body)[^>]*>/gi, '').trim();
  }
  return before ? `${before}\n${content}`.trim() : content.trim();
}

// ---- Quoting the earlier email on a follow-up (Gmail's format) ----

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "Wed, Mar 4, 2026 at 1:18 PM" with a narrow no-break space before AM/PM, in UTC like Quickly. */
export function formatAttributionDate(d: Date): string {
  const hour = d.getUTCHours();
  const hour12 = hour % 12 || 12;
  const ampm = hour < 12 ? 'AM' : 'PM';
  const minute = String(d.getUTCMinutes()).padStart(2, '0');
  return `${DAYS[d.getUTCDay()]}, ${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()} at ${hour12}:${minute}\u202f${ampm}`;
}

export function escapeHtmlText(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#x27;');
}

function splitLines(text: string): string[] {
  const lines = text.split(/\r\n|\r|\n/);
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

export function buildQuotePlain(prevPlain: string, fromName: string, fromEmail: string, sentAt: Date): string {
  const attribution = `On ${formatAttributionDate(sentAt)} ${fromName} <${fromEmail}> wrote:`;
  const quoted = splitLines(prevPlain)
    .map((line) => (line ? `> ${line}` : '>'))
    .join('\n');
  return `\n\n${attribution}\n${quoted}\n`;
}

/** Gmail's blockquote structure, which mail clients recognise and fold away. */
export function buildQuoteHtml(prevHtml: string, fromName: string, fromEmail: string, sentAt: Date): string {
  const addr = escapeHtmlText(fromEmail);
  const attribution =
    `<div dir="ltr" class="gmail_attr">On ${escapeHtmlText(formatAttributionDate(sentAt))} ` +
    `${escapeHtmlText(fromName)} &lt;<a href="mailto:${addr}">${addr}</a>&gt; wrote:<br></div>`;
  return (
    '<br><div class="gmail_quote gmail_quote_container">' +
    attribution +
    '<blockquote class="gmail_quote" style="margin:0px 0px 0px 0.8ex;' +
    'border-left:1px solid rgb(204,204,204);padding-left:1ex">' +
    prevHtml +
    '\n</blockquote></div>'
  );
}

export const plainToQuotedHtml = (plain: string): string => `<div>${escapeHtmlText(plain).replace(/\n/g, '<br>')}</div>`;
