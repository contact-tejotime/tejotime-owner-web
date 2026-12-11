/**
 * Reading synced mail (docs/mailcrm.md §Unibox): addresses, snippets and bounce reports. Port of
 * the helpers at the top of Quickly's unibox.py, kept pure so they are unit-tested on their own.
 */

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

/** The bare, lower-cased address in "Name <a@b>" or "a@b"; '' when there is none. */
export function extractEmail(header: string | null | undefined): string {
  const v = header ?? '';
  const angle = /<([^>]+)>/.exec(v);
  if (angle) return angle[1]!.trim().toLowerCase();
  const bare = v.match(EMAIL_RE);
  return bare ? bare[0]!.trim().toLowerCase() : '';
}

/** Every address in a header value, lower-cased. */
export function emailsIn(value: string | null | undefined): string[] {
  return [...new Set((value ?? '').match(EMAIL_RE)?.map((e) => e.toLowerCase()) ?? [])];
}

/** A Message-ID as stored: trimmed, with its angle brackets. */
export function normaliseMessageId(raw: string | null | undefined): string {
  const v = (raw ?? '').trim();
  if (!v) return '';
  return v.startsWith('<') ? v : `<${v.replace(/>$/, '')}>`;
}

/** The Message-IDs in a References header, in order. */
export function referenceIds(raw: string | string[] | null | undefined): string[] {
  const text = Array.isArray(raw) ? raw.join(' ') : (raw ?? '');
  return (text.match(/<[^<>\s]+>/g) ?? []).map((id) => id.trim());
}

// ---- Snippets ----

// "> …" lines, a "---" separator, or Gmail's "On <date> <person> wrote:" header, which starts a line
// and may wrap onto one more. Fix: Quickly matched "on" anywhere, case-insensitively and across
// lines, so "Let's talk on Tuesday.\n\nOn Wed … wrote:" lost everything after "talk".
const QUOTE_START_RE = /(^|\n)[ \t]*>|(^|\n)-{3,}|(^|\n)[ \t]*On [^\n]{4,200}(?:\n[^\n]{0,200})?wrote:/;
const HTML_TAG_RE = /<[^>]+>/g;
// Hidden preheader divs aren't part of what the reader sees.
const PREHEADER_RE = /<div[^>]*style=[^>]*display\s*:\s*none[^>]*>.*?<\/div>/gis;
const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };

function unescapeHtml(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+\d*);/gi, (m, code: string) => {
    if (code[0] === '#') {
      const n = code[1] === 'x' || code[1] === 'X' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m;
    }
    return ENTITIES[code.toLowerCase()] ?? m;
  });
}

/** Text of an HTML body, without tags, styles, scripts or the hidden preheader. */
export function stripHtmlTags(html: string): string {
  const noBlocks = html.replace(/<(style|script|head)\b[^>]*>.*?<\/\1>/gis, ' ');
  return unescapeHtml(noBlocks.replace(PREHEADER_RE, '').replace(HTML_TAG_RE, ' '));
}

/** The text before the quoted reply ("> …", "---", "On … wrote:"). */
export function stripQuoted(text: string): string {
  const m = QUOTE_START_RE.exec(text);
  return m ? text.slice(0, m.index).trimEnd() : text;
}

/** Quickly's 180-character list snippet: the new text of a message, on one line. */
export function bodySnippet(plain: string | null | undefined, html: string | null | undefined, fallback = ''): string {
  let base: string;
  if (plain) base = plain;
  else if (html) base = stripHtmlTags(html);
  else base = fallback.includes('<') ? stripHtmlTags(fallback) : fallback;
  return stripQuoted(base).split(/\s+/).filter(Boolean).join(' ').slice(0, 180);
}

// ---- Bounce reports (NDRs) ----

export const MAILER_DAEMON_RE = /^(mailer-daemon|postmaster)@/i;
const BOUNCE_SUBJECT_RE =
  /(delivery.*(failed|failure|status|notification|problem)|undeliver(ed|able)|mail.*not.*deliver|returned.*mail|returned.to.sender|failure.*notice)/i;
const FINAL_RECIPIENT_RE = /(?:Final-Recipient|Original-Recipient)\s*:\s*(?:rfc822\s*;\s*)?([^\s;,\r\n]+)/i;
const X_FAILED_RE = /X-Failed-Recipients\s*:\s*([^\r\n,]+)/i;
const SMTP_5XX_RE = /\b5[0-9]{2}\b|\b5\.[0-9]\.[0-9]\b/;

/** From mailer-daemon/postmaster with no subject or a bounce-like one. */
export function looksLikeBounce(fromAddress: string, subject: string): boolean {
  return MAILER_DAEMON_RE.test(fromAddress) && (!subject || BOUNCE_SUBJECT_RE.test(subject));
}

/**
 * Who the bounce is about: the DSN's Final-/Original-Recipient, else X-Failed-Recipients, else an
 * address within two lines of a 5xx code. Lower-cased; null when nothing is found.
 */
export function extractBouncedRecipient(plain: string, html: string, snippet = ''): string | null {
  const text = plain || stripHtmlTags(html || '') || snippet;
  const final = FINAL_RECIPIENT_RE.exec(text);
  if (final) {
    const a = final[1]!.trim().toLowerCase().replace(/^<|>$/g, '');
    if (a.includes('@')) return a;
  }
  const failed = X_FAILED_RE.exec(text);
  if (failed) {
    const a = failed[1]!.trim().toLowerCase();
    if (a.includes('@')) return a;
  }
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (!SMTP_5XX_RE.test(lines[i]!)) continue;
    const window = lines.slice(Math.max(0, i - 2), i + 3).join('\n');
    for (const candidate of window.match(EMAIL_RE) ?? []) {
      const c = candidate.toLowerCase();
      if (!MAILER_DAEMON_RE.test(c)) return c;
    }
  }
  return null;
}
