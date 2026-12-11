import { NextRequest, NextResponse } from "next/server";
import { getAdminToken } from "@/lib/session";
import { assertSameOrigin } from "@/lib/same-origin";
import { TAGS, revalidateTags } from "@/lib/server-api";
import { t, format } from "@/i18n";

/**
 * WACRM's browser calls (docs/wacrm.md): one same-origin proxy for `/admin/wacrm/*`, attaching the
 * admin token server-side like every other route here. Every route behind it is owner-only on the
 * backend (`requireOwner`), and that 403 is passed straight through.
 *
 * - Paths: each segment must be a plain word, id or file name, and never `.` or `..`, so nothing
 *   can walk it onto another admin endpoint. (A media key such as `wacrm/inbound/2026/12/<uuid>.jpg`
 *   is several segments, which is why dots are allowed inside one.)
 * - Writes must come from this site (`assertSameOrigin`): they send WhatsApp messages.
 * - Media: `/media/<key>` answers a 302 to a short-lived signed bucket link, handed to the browser
 *   as it is (the bytes then come from the bucket, not through here); `/media/meta/<id>` streams the
 *   bytes from Meta, which are passed through as they arrive.
 * - Errors are answered in the CRM's shape, `{ error: "<message>", code }`, not the backend's
 *   `{ error: { code, message } }`: the CRM's screens read `data.error` as text in dozens of places,
 *   and this keeps them unchanged. (src/wacrm/data/client.ts reads the same shape.)
 */
const BACKEND = process.env.BACKEND_API_BASE_URL ?? "http://localhost:8080/api/v1";
const SEGMENT = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,200}$/;
/** JSON calls; a Meta media download is given longer, since a video can be 16 MB. */
const TIMEOUT_MS = 30_000;
const MEDIA_TIMEOUT_MS = 120_000;
/** Headers worth keeping on a streamed file. */
const FILE_HEADERS = ["content-type", "content-length", "content-disposition", "cache-control"];

type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/** An error in the CRM's shape. */
function fail(message: string, status: number, extra: Record<string, unknown> = {}): NextResponse {
  return NextResponse.json({ error: message, ...extra }, { status, headers: { "cache-control": "no-store" } });
}
type Ctx = { params: Promise<{ path: string[] }> };

async function proxy(req: NextRequest, ctx: Ctx, method: Method): Promise<NextResponse> {
  const { path } = await ctx.params;
  if (!path.length || !path.every((s) => SEGMENT.test(s))) {
    return fail(t.notFound.title, 404);
  }
  if (method !== "GET" && assertSameOrigin(req)) return fail(t.api.csrf, 403, { code: "CROSS_SITE" });

  const token = await getAdminToken();
  if (!token) return fail(t.api.notAuthenticated, 401, { code: "UNAUTHENTICATED" });

  // A write may have no body at all ("mark read", "send this draft"); one it has must be JSON.
  let body: string | undefined;
  if (method !== "GET") {
    const text = await req.text();
    if (text.trim()) {
      try {
        body = JSON.stringify(JSON.parse(text));
      } catch {
        return fail(t.api.invalidJson, 400, { code: "VALIDATION" });
      }
    }
  }

  const isMedia = path[0] === "media";
  let res: Response;
  try {
    res = await fetch(`${BACKEND}/admin/wacrm/${path.map(encodeURIComponent).join("/")}${req.nextUrl.search}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) },
      body,
      cache: "no-store",
      redirect: "manual",
      signal: AbortSignal.timeout(isMedia ? MEDIA_TIMEOUT_MS : TIMEOUT_MS),
    });
  } catch (e) {
    const message = e instanceof Error ? e.message : t.api.failedToReach;
    return fail(format(t.api.backendUnreachable, { backend: BACKEND, message }), 502, { code: "BACKEND_UNREACHABLE" });
  }

  // The signed bucket link for a stored file.
  if (res.status >= 300 && res.status < 400) {
    const location = res.headers.get("location");
    if (!location) return fail(t.api.failedToReach, 502);
    return new NextResponse(null, {
      status: 302,
      headers: { location, "cache-control": res.headers.get("cache-control") ?? "private, no-store" },
    });
  }

  const type = res.headers.get("content-type") ?? "";
  if (!type.includes("application/json")) {
    // A file (Meta media), streamed through as it arrives.
    const headers = new Headers();
    for (const h of FILE_HEADERS) {
      const v = res.headers.get(h);
      if (v) headers.set(h, v);
    }
    return new NextResponse(res.body, { status: res.status, headers });
  }

  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    const err = (json.error ?? {}) as { code?: string; message?: string; details?: unknown; requestId?: string };
    return fail(err.message || `Request failed (${res.status})`, res.status, {
      code: err.code ?? null,
      ...(err.details !== undefined ? { details: err.details } : {}),
      ...(err.requestId ? { requestId: err.requestId } : {}),
    });
  }
  // A broadcast or a campaign's batch sent, retried or cancelled shows in WhatsApp Messaging's History.
  if (method !== "GET" && (path[0] === "broadcasts" || path[0] === "campaigns")) revalidateTags(TAGS.whatsapp);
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
