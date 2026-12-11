import { NextRequest, NextResponse } from "next/server";
import { SESSION_COOKIE } from "@/lib/session-cookie";

/**
 * The user-facing strings in this file are deliberately inline.
 *
 * Importing `@/i18n` here pulls the whole en.json (~30KB) into the proxy bundle, which is
 * evaluated on every gated request — an entire dictionary shipped to reject one unauthenticated
 * API call. NOT_AUTHENTICATED is kept byte-identical to `t.api.notAuthenticated`; if that key ever
 * changes, change it here too. `npm run check:axes` does not cover this, so the comment is the guard.
 */
const NOT_AUTHENTICATED = "Not authenticated";

const BACKEND = process.env.BACKEND_API_BASE_URL ?? "http://localhost:8080/api/v1";

/**
 * Platform-owner-only PAGES answered with a real 403 for anyone else: WhatsApp Messaging
 * (docs/whatsapp-marketing.md, which asks for exactly that), WACRM (docs/wacrm.md, whose root
 * layout repeats the check) and MailCRM (docs/mailcrm.md, whose layout repeats it too).
 *
 * The pages also call notFound() for a non-owner, but `(protected)/loading.tsx` streams the shell
 * first, so by then the status is already sent: that arrives as a 200 "not found" page (as
 * Team/Billing still do). Only the proxy runs before anything streams. The data was never at risk
 * either way — every /admin/whatsapp endpoint 403s an employee — this is the page's status code.
 */
const OWNER_ONLY_PAGES = ["/whatsapp", "/wacrm", "/mailcrm"];

const FORBIDDEN_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>No access</title></head><body style="font-family:system-ui,sans-serif;max-width:480px;margin:80px auto;padding:0 20px;color:#0f172a"><h1 style="font-size:22px">You don't have access to this page</h1><p style="color:#64748b">Only the platform owner can use this page.</p><p><a href="/dashboard" style="color:#2563eb">Go to the dashboard</a></p></body></html>`;

function isOwnerOnlyPage(pathname: string): boolean {
  return OWNER_ONLY_PAGES.some((p) => pathname === p || pathname.startsWith(`${p}/`));
}

/**
 * Whether this session belongs to an admin who is NOT the platform owner. The role lives in the
 * `admins` row, not the JWT (a 12h token must not keep a demoted owner in), so it is read from
 * /admin/me. Anything but a clear "employee" answer lets the request through: an expired token is
 * the layout's to send to /login, and with the backend down the page's own notFound() still holds.
 */
async function isEmployee(token: string): Promise<boolean> {
  const cached = roleCache.get(token);
  if (cached && cached.until > Date.now()) return cached.employee;
  try {
    const res = await fetch(`${BACKEND}/admin/me`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) return false;
    const me = (await res.json()) as { role?: string };
    const employee = me.role !== "owner";
    remember(token, employee);
    return employee;
  } catch {
    return false;
  }
}

/**
 * A clear answer from /admin/me, kept for a few seconds per session token. WACRM's sidebar links
 * prefetch its screens, and each prefetch is a page request through here: without this, one page
 * view would ask the backend for the role several times over. 30 s is short enough that a demotion
 * still bites almost at once (and every API call re-checks the role regardless). Only clear answers
 * are kept: a failure is asked again next time.
 */
const ROLE_TTL_MS = 30_000;
const ROLE_CACHE_MAX = 200;
const roleCache = new Map<string, { employee: boolean; until: number }>();

function remember(token: string, employee: boolean) {
  if (roleCache.size >= ROLE_CACHE_MAX) {
    const now = Date.now();
    for (const [key, entry] of roleCache) if (entry.until <= now) roleCache.delete(key);
    // Still full of live entries: drop the oldest (a Map iterates in insertion order).
    const oldest = roleCache.keys().next();
    if (roleCache.size >= ROLE_CACHE_MAX && !oldest.done) roleCache.delete(oldest.value);
  }
  roleCache.set(token, { employee, until: Date.now() + ROLE_TTL_MS });
}

/**
 * Fast auth gate (Next 16 "proxy", formerly middleware): if there's no session
 * cookie, redirect page requests to /login (and reject API requests with 401)
 * before any protected content renders. This is only a presence check for snappy
 * UX — the (protected) layout does the authoritative signature verification in
 * the Node runtime. The matcher excludes /login, the admin-auth endpoints, and
 * static assets. The one exception that asks the backend is the owner-only pages above.
 */
export async function proxy(req: NextRequest) {
  const token = req.cookies.get(SESSION_COOKIE)?.value;
  if (token) {
    if (isOwnerOnlyPage(req.nextUrl.pathname) && (await isEmployee(token))) {
      return new NextResponse(FORBIDDEN_HTML, {
        status: 403,
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
      });
    }
    // WACRM opens on its Dashboard, as the CRM did. Here, after the role check, rather than only in
    // app/(wacrm)/wacrm/page.tsx: WACRM's layout streams first, so a page's redirect() arrives as a
    // 200 that the client router follows only once the shell has rendered and made its first calls.
    if (req.nextUrl.pathname === "/wacrm") {
      const url = req.nextUrl.clone();
      url.pathname = "/wacrm/dashboard";
      return NextResponse.redirect(url);
    }
    return NextResponse.next();
  }

  if (req.nextUrl.pathname.startsWith("/api/")) {
    return NextResponse.json({ error: { message: NOT_AUTHENTICATED } }, { status: 401 });
  }

  const url = req.nextUrl.clone();
  url.pathname = "/login";
  return NextResponse.redirect(url);
}

export const config = {
  // Skip auth gate for login, OTP auth APIs, Next internals, and public static files
  // (e.g. /logo.png). Without this, unauthenticated login-page <img> requests get
  // redirected to HTML and show as a broken image. `wacrm-static` is WACRM's voice-note
  // recorder worker (public/wacrm-static), a static script like the images.
  matcher: [
    "/((?!login|api/admin-auth|_next/static|_next/image|wacrm-static|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico)$).*)",
  ],
};
