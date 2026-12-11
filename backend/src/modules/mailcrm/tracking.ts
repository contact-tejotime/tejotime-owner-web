import { randomBytes } from 'node:crypto';

/**
 * Open and click tracking in an outgoing HTML body (docs/mailcrm.md §Tracking), Quickly's
 * tracking.py: every absolute http(s) link becomes a redirect through `/c/<token>`, and a 1×1
 * pixel at `/o/<token>` goes before `</body>`. Pure functions: the sender stores the link tokens
 * this returns before it sends.
 */

/** The standard transparent 1×1 GIF. */
export const PIXEL_GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');

/** 22 URL-safe characters (16 random bytes), one per tracked link. */
export const makeTrackingToken = (): string => randomBytes(16).toString('base64url');

// Only quoted absolute http(s) hrefs: mailto:, tel:, #anchors and relative links stay as they are.
const HREF_RE = /(<a\b[^>]*?\s)href=(["'])(https?:\/\/[^"'>\s]+)\2/gi;
const HTML_TOKEN_RE = /(<[^>]+>)/;
const BARE_URL_RE = /(https?:\/\/[^\s<>"']+)/gi;

export interface TrackedLinkPair {
  token: string;
  url: string;
}

/**
 * Link bare URLs in text (mail clients make them clickable, which would skip tracking). Only text
 * outside an `<a>` is touched; trailing punctuation stays outside the link.
 */
function trackBareUrls(html: string, base: string, pairs: TrackedLinkPair[]): string {
  const parts = html.split(HTML_TOKEN_RE);
  let inAnchor = false;
  let out = '';
  for (const part of parts) {
    if (part.startsWith('<') && part.endsWith('>') && HTML_TOKEN_RE.test(part)) {
      const inner = part.slice(1, -1).trim();
      const name = inner ? inner.split(/\s+/)[0].toLowerCase() : '';
      if (name === 'a') inAnchor = true;
      else if (name === '/a') inAnchor = false;
      out += part;
    } else if (inAnchor) {
      out += part;
    } else {
      out += part.replace(BARE_URL_RE, (url: string) => {
        const stripped = url.replace(/[.,;:!?)]+$/, '');
        const trailing = url.slice(stripped.length);
        if (stripped.startsWith(base)) return url;
        const token = makeTrackingToken();
        pairs.push({ token, url: stripped });
        return `<a href="${base}/c/${token}">${stripped}</a>${trailing}`;
      });
    }
  }
  return out;
}

/**
 * Rewrite links and add the pixel. Links already on the tracking base (the unsubscribe link) are
 * left alone. Returns the new body and the (token, original URL) pairs to store.
 */
export function injectTracking(
  html: string,
  trackingBase: string,
  opts: { trackOpens: boolean; trackClicks: boolean; openToken: string },
): { html: string; links: TrackedLinkPair[] } {
  const base = trackingBase.replace(/\/+$/, '');
  const links: TrackedLinkPair[] = [];
  let out = html;
  if (opts.trackClicks) {
    out = out.replace(HREF_RE, (whole: string, prefix: string, quote: string, url: string) => {
      if (url.startsWith(base)) return whole;
      const token = makeTrackingToken();
      links.push({ token, url });
      return `${prefix}href=${quote}${base}/c/${token}${quote}`;
    });
    out = trackBareUrls(out, base, links);
  }
  if (opts.trackOpens) {
    const pixel = `<img src="${base}/o/${opts.openToken}" width="1" height="1" alt="" />`;
    const idx = out.toLowerCase().lastIndexOf('</body>');
    out = idx !== -1 ? `${out.slice(0, idx)}${pixel}\n${out.slice(idx)}` : `${out}\n${pixel}`;
  }
  return { html: out, links };
}
