import { escapeHtml } from "./campaign-utils";
import type { UniboxMessage } from "./types";

/**
 * Helpers for the Unibox (docs/mailcrm.md §Unibox): replying with Gmail's quote, and showing
 * received mail safely. Port of Quickly's utils/emailQuote.js and EmailContent.jsx.
 */

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** Gmail's attribution date, "Wed, Mar 4, 2026 at 1:18 PM", with a narrow no-break space before AM/PM. */
export function attributionDate(d: Date): string {
  const h = d.getHours();
  const mins = String(d.getMinutes()).padStart(2, "0");
  return `${DAYS[d.getDay()]}, ${MONTHS[d.getMonth()]} ${d.getDate()}, ${d.getFullYear()} at ${h % 12 || 12}:${mins} ${h < 12 ? "AM" : "PM"}`;
}

export interface QuotedEmail {
  fromName: string;
  fromAddress: string;
  date: Date;
  html: string;
}

/** What a reply quotes: the newest message from the other side, else the newest message. */
export function quotedFrom(messages: UniboxMessage[]): QuotedEmail | null {
  const m = [...messages].reverse().find((x) => x.direction === "inbound") ?? messages[messages.length - 1];
  if (!m) return null;
  const text = m.bodyText || m.snippet || "";
  return {
    fromName: m.fromName || m.from.split("@")[0] || m.from,
    fromAddress: m.from,
    date: new Date(m.timestamp),
    html: m.bodyHtml || `<div dir="ltr">${escapeHtml(text).replace(/\n/g, "<br>")}</div>`,
  };
}

/** The address a reply goes to: whoever wrote last from the other side. */
export function replyTarget(messages: UniboxMessage[], mailboxEmail: string): string {
  const inbound = [...messages].reverse().find((x) => x.direction === "inbound");
  if (inbound) return inbound.from;
  const last = messages[messages.length - 1];
  return last?.to.find((a) => a.toLowerCase() !== mailboxEmail.toLowerCase()) ?? "";
}

export function replySubject(subject: string): string {
  const s = subject.trim();
  if (!s) return "";
  return /^re:/i.test(s) ? s : `Re: ${s}`;
}

/** The reply as HTML with Gmail's quote block under it (Quickly's buildHtmlReply). */
export function htmlReply(replyText: string, q: QuotedEmail): string {
  const reply = `<div dir="ltr">${escapeHtml(replyText).replace(/\n/g, "<br>")}</div>`;
  const attribution =
    `<div dir="ltr" class="gmail_attr">On ${escapeHtml(attributionDate(q.date))} ${escapeHtml(q.fromName)} ` +
    `&lt;<a href="mailto:${escapeHtml(q.fromAddress)}">${escapeHtml(q.fromAddress)}</a>&gt; wrote:<br></div>`;
  return (
    `${reply}<br><div class="gmail_quote gmail_quote_container">${attribution}` +
    `<blockquote class="gmail_quote" style="margin:0px 0px 0px 0.8ex;border-left:1px solid rgb(204,204,204);padding-left:1ex">` +
    `${q.html}\n</blockquote></div>\n`
  );
}

// ---- Showing mail ----

// MailCRM's own open pixel (/o/<16-char token>) and click redirects (/c/<22-char token>): shown here,
// they would count the owner reading the thread as an open or a click.
const PIXEL_RE = /<img\b[^>]*\bsrc\s*=\s*["'][^"']*\/o\/[A-Za-z0-9_-]{16,32}["'][^>]*>/gi;
const CLICK_RE = /(<a\b[^>]*?)\bhref\s*=\s*["'][^"']*\/c\/[A-Za-z0-9_-]{22}["']/gi;

export function stripTracking(html: string): string {
  return html.replace(PIXEL_RE, "").replace(CLICK_RE, '$1href="#"');
}

const FORBIDDEN = "script, iframe, object, embed, form, input, button, textarea, select, link, meta, base, frame, frameset";
// Images from the web and inline styles show; nothing else loads, and no script runs.
const CSP = "default-src 'none'; img-src data: cid: https:; style-src 'unsafe-inline'; font-src data: https:";
const FRAME_STYLE =
  "body{margin:0;padding:4px 2px;font:14px/1.55 -apple-system,Segoe UI,Roboto,sans-serif;color:#0f172a;word-wrap:break-word;overflow-wrap:anywhere}" +
  "img{max-width:100%;height:auto}pre{margin:0;white-space:pre-wrap;font:inherit}" +
  "details.mc-quote>summary{display:inline-block;cursor:pointer;list-style:none;padding:0 8px;margin:6px 0;border-radius:6px;background:#e2e8f0;color:#334155;font-weight:700;letter-spacing:1px}" +
  "details.mc-quote>summary::-webkit-details-marker{display:none}";

/**
 * A received or sent email as a stand-alone document for a sandboxed iframe: dangerous elements
 * removed, our tracking taken out, and Gmail-style quotes folded behind "⋯" (no script needed).
 * Browser-only (DOMParser).
 */
export function emailDocument(html: string, isHtml: boolean): string {
  const doc = new DOMParser().parseFromString(
    isHtml ? stripTracking(html) : `<pre>${escapeHtml(html)}</pre>`,
    "text/html",
  );
  doc.querySelectorAll(FORBIDDEN).forEach((el) => el.remove());
  // Inline event handlers can't run in the sandbox; drop them anyway, with javascript: links.
  doc.querySelectorAll("*").forEach((el) => {
    for (const a of [...el.attributes]) {
      if (/^on/i.test(a.name) || (/^(href|src|action|formaction)$/i.test(a.name) && /^\s*javascript:/i.test(a.value))) el.removeAttribute(a.name);
    }
  });
  const fold = (el: Element) => {
    if (el.closest("details.mc-quote")) return;
    const details = doc.createElement("details");
    details.className = "mc-quote";
    const summary = doc.createElement("summary");
    summary.textContent = "⋯";
    summary.title = "Show quoted text";
    details.appendChild(summary);
    el.parentNode?.insertBefore(details, el);
    details.appendChild(el);
  };
  doc.querySelectorAll(".gmail_quote_container, div.gmail_quote:not(blockquote)").forEach(fold);
  doc.querySelectorAll("blockquote.gmail_quote, blockquote[type=cite]").forEach(fold);
  const head = doc.head;
  const meta = doc.createElement("meta");
  meta.httpEquiv = "Content-Security-Policy";
  meta.content = CSP;
  const charset = doc.createElement("meta");
  charset.setAttribute("charset", "utf-8");
  const base = doc.createElement("base");
  base.target = "_blank";
  const style = doc.createElement("style");
  style.textContent = FRAME_STYLE;
  head.prepend(charset, meta, base, style);
  return `<!doctype html>${doc.documentElement.outerHTML}`;
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}
