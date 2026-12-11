import { NextRequest, NextResponse } from "next/server";
import { getAdminToken } from "@/lib/session";
import { assertSameOrigin } from "@/lib/same-origin";
import { forwardedClientIp, MAILCRM_CLIENT_IP_HEADER } from "@/lib/client-ip";
import { t, format } from "@/i18n";

/**
 * MailCRM's browser calls (docs/mailcrm.md): one same-origin proxy for `/admin/mailcrm/*`, which
 * attaches the admin token server-side like every other route here. Every route behind it is
 * owner-only on the backend (`requireOwner`), and that 403 is passed straight through.
 *
 * - Paths: each segment must be a plain word or id, and never `.` or `..`, so nothing can walk
 *   it onto another admin endpoint.
 * - Writes must come from this site (`assertSameOrigin`): they send email from the owner's
 *   mailboxes.
 * - Bodies:
 *   - JSON is re-serialised, so only well-formed JSON reaches the backend.
 *   - A file upload (CSV import, backup restore) is streamed through as it arrives, with its own
 *     content type.
 * - Answers:
 *   - JSON comes back as the backend sent it, errors included (`{ error: { code, message,
 *     details } }`), unlike WACRM's flattened shape: MailCRM's screens read `code` and `details`,
 *     for example the SMTP cooldown's `retryAfter`.
 *   - A file (CSV export, backup download) is streamed with its download headers.
 *   - An event stream (`unibox/events`) is streamed open-ended. It closes when the browser goes
 *     away, because the browser's abort signal is passed on to the backend call.
 * - The browser's address goes along as `x-mailcrm-client-ip` (src/lib/client-ip.ts), for the
 *   known-IP list.
 */
const BACKEND = process.env.BACKEND_API_BASE_URL ?? "http://localhost:8080/api/v1";
const SEGMENT = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,200}$/;
const TIMEOUT_MS = 30_000;
/**
 * Calls that wait on another server:
 * - a mail server: a diagnose (45 s on the backend), a connection test or a test send (60 s);
 * - an AI provider (`verify`), a verification API (`test`, `test-custom`) or a webhook receiver
 *   (`test`, `test-event`);
 * - imports or backups that read a whole file.
 */
const SLOW_TIMEOUT_MS = 120_000;
const SLOW = new Set([
  "diagnose",
  "test",
  "test-custom",
  "test-event",
  "send-test",
  "import",
  "restore",
  "backup",
  "run",
  "verify",
]);
/** Headers worth keeping on a streamed file. */
const FILE_HEADERS = ["content-type", "content-length", "content-disposition", "cache-control"];
/** Upload types streamed through instead of parsed as JSON. */
const STREAMED_UPLOAD = /^(multipart\/form-data|text\/csv|application\/octet-stream)/i;

type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
type Ctx = { params: Promise<{ path: string[] }> };

/** An error in the backend's own envelope, so the screens read one shape whoever answered. */
function fail(message: string, status: number, code: string): NextResponse {
  return NextResponse.json({ error: { code, message } }, { status, headers: { "cache-control": "no-store" } });
}

async function proxy(req: NextRequest, ctx: Ctx, method: Method): Promise<NextResponse> {
  const { path } = await ctx.params;
  if (!path.length || !path.every((s) => SEGMENT.test(s))) return fail(t.notFound.title, 404, "NOT_FOUND");
  if (method !== "GET" && assertSameOrigin(req)) return fail(t.api.csrf, 403, "CROSS_SITE");

  const token = await getAdminToken();
  if (!token) return fail(t.api.notAuthenticated, 401, "UNAUTHENTICATED");

  const headers: Record<string, string> = { authorization: `Bearer ${token}` };
  const ip = forwardedClientIp(req.headers);
  if (ip) headers[MAILCRM_CLIENT_IP_HEADER] = ip;
  let body: BodyInit | undefined;
  let streamedBody = false;
  if (method !== "GET") {
    const type = req.headers.get("content-type") ?? "";
    if (STREAMED_UPLOAD.test(type) && req.body) {
      headers["content-type"] = type;
      const length = req.headers.get("content-length");
      if (length) headers["content-length"] = length;
      body = req.body;
      streamedBody = true;
    } else {
      // A write may have no body at all ("unpause", "mark read"); one it has must be JSON.
      const text = await req.text();
      if (text.trim()) {
        try {
          body = JSON.stringify(JSON.parse(text));
        } catch {
          return fail(t.api.invalidJson, 400, "VALIDATION");
        }
        headers["content-type"] = "application/json";
      }
    }
  }

  const isEventStream = (req.headers.get("accept") ?? "").includes("text/event-stream");
  if (isEventStream) headers.accept = "text/event-stream";
  const slow = path.some((s) => SLOW.has(s));
  const signal = isEventStream
    ? req.signal
    : AbortSignal.any([req.signal, AbortSignal.timeout(slow ? SLOW_TIMEOUT_MS : TIMEOUT_MS)]);

  let res: Response;
  try {
    res = await fetch(`${BACKEND}/admin/mailcrm/${path.map(encodeURIComponent).join("/")}${req.nextUrl.search}`, {
      method,
      headers,
      body,
      cache: "no-store",
      redirect: "manual",
      signal,
      // Required by Node's fetch to send a streamed request body.
      ...(streamedBody ? { duplex: "half" } : {}),
    } as RequestInit);
  } catch (e) {
    const message = e instanceof Error ? e.message : t.api.failedToReach;
    return fail(format(t.api.backendUnreachable, { backend: BACKEND, message }), 502, "BACKEND_UNREACHABLE");
  }

  const type = res.headers.get("content-type") ?? "";
  if (type.includes("text/event-stream")) {
    return new NextResponse(res.body, {
      status: res.status,
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-store, no-transform",
        connection: "keep-alive",
        // Stops a buffering reverse proxy from holding the events back.
        "x-accel-buffering": "no",
      },
    });
  }
  if (!type.includes("application/json")) {
    const out = new Headers();
    for (const h of FILE_HEADERS) {
      const v = res.headers.get(h);
      if (v) out.set(h, v);
    }
    if (!out.has("cache-control")) out.set("cache-control", "no-store");
    return new NextResponse(res.body, { status: res.status, headers: out });
  }

  const json = await res.json().catch(() => ({}));
  return NextResponse.json(json, { status: res.status, headers: { "cache-control": "no-store" } });
}

export async function GET(req: NextRequest, ctx: Ctx) {
  return proxy(req, ctx, "GET");
}
export async function POST(req: NextRequest, ctx: Ctx) {
  return proxy(req, ctx, "POST");
}
export async function PUT(req: NextRequest, ctx: Ctx) {
  return proxy(req, ctx, "PUT");
}
export async function PATCH(req: NextRequest, ctx: Ctx) {
  return proxy(req, ctx, "PATCH");
}
export async function DELETE(req: NextRequest, ctx: Ctx) {
  return proxy(req, ctx, "DELETE");
}
