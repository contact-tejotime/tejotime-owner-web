import { isIP } from "node:net";

/**
 * The browser's address, passed to MailCRM's backend so its known IPs (docs/mailcrm.md §5D) name
 * the owner's machine and not this server. Opens and clicks from a known IP are not counted.
 *
 * The backend only reads this header on owner-authenticated calls. A forged value can therefore
 * only mislabel the owner's own entry, the same as adding a permanent IP by hand.
 */
export const MAILCRM_CLIENT_IP_HEADER = "x-mailcrm-client-ip";

/** `1.2.3.4:5678` or `[2001:db8::1]:443`, as some proxies write a forwarded address. */
const WITH_PORT = /^(?:\[([^\]]+)\]|(\d{1,3}(?:\.\d{1,3}){3})):\d+$/;

function clean(raw: string | null | undefined): string | null {
  let value = raw?.trim();
  if (!value) return null;
  const port = WITH_PORT.exec(value);
  if (port) value = port[1] ?? port[2];
  else if (value.startsWith("[") && value.endsWith("]")) value = value.slice(1, -1);
  return isIP(value) ? value : null;
}

/**
 * The client address the hosting proxy reports.
 *
 * - A CDN in front (Cloudflare, Akamai) writes its own header, which is read first.
 * - Railway's edge writes `x-forwarded-for` and `x-real-ip`. The leftmost forwarded entry is the
 *   address the first proxy saw.
 *
 * Null when no header holds a valid address. The backend then uses the address it sees itself.
 */
export function forwardedClientIp(headers: Headers): string | null {
  return (
    clean(headers.get("cf-connecting-ip")) ??
    clean(headers.get("true-client-ip")) ??
    clean(headers.get("x-forwarded-for")?.split(",")[0]) ??
    clean(headers.get("x-real-ip"))
  );
}
