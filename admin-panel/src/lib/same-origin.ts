import { NextRequest, NextResponse } from "next/server";
import { t } from "@/i18n";

/**
 * Reject cross-site requests to a mutation endpoint (ported from owner-web/src/lib/http.ts, which
 * explains it). The admin cookie is `sameSite: lax`, which still lets a sibling subdomain post
 * here; WACRM's proxy sends WhatsApp messages and broadcasts, so it checks.
 * `Sec-Fetch-Site` is sent by every browser we support; `Origin` is the fallback.
 *
 * Returns null when the request is fine, or the 403 to return.
 */
export function assertSameOrigin(req: NextRequest): NextResponse | null {
  const site = req.headers.get("sec-fetch-site");
  if (site === "same-origin" || site === "none") return null;

  if (!site) {
    const origin = req.headers.get("origin");
    // No Origin at all on a same-origin request is normal for some older clients.
    if (!origin) return null;
    try {
      if (new URL(origin).host === req.nextUrl.host) return null;
    } catch {
      /* fall through to the rejection below */
    }
  }

  return NextResponse.json({ error: { message: t.api.csrf } }, { status: 403 });
}
